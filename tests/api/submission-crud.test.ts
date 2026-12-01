import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import productionApp from '../../src/api/index.ts';
import localApp from '../../src/api/local.ts';
import { patchArticle } from '../../src/api/articles.ts';
import { createCaptureHandler } from '../../src/processor/capture.ts';
import { createHttpProcessorClient } from '../../src/processor/main.ts';
import { authorizedRequest } from './helpers.ts';
import { baseEnv } from './sqlite-d1.ts';

const origin = 'http://127.0.0.1:8787';
function request(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`${origin}${path}`, { method,
    headers: { host: '127.0.0.1:8787', origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

describe('direct submission and CRUD API', () => {
  let env: ReturnType<typeof baseEnv>;
  beforeEach(() => { env = baseEnv(); });
  afterEach(() => { env.DB.close(); vi.unstubAllGlobals(); });
  const url = 'https://example.test/essay?edition=1&ref=reader#section';
  const submit = (body: unknown = { url }, headers: Record<string, string> = {}, path = '/api/articles') =>
    localApp.fetch(request(path, 'POST', body, headers), env);

  it('durably queues a URL without Telegram IDs and exposes its status', async () => {
    const response = await submit();
    expect(response.status).toBe(202);
    const receipt = await response.json() as any;
    expect(receipt).toMatchObject({ ok: true, duplicate: false, status: 'queued', captureId: expect.any(String), jobId: expect.any(String), articleId: null });
    expect(response.headers.get('location')).toBe(`/api/captures/${receipt.captureId}`);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const capture = await env.DB.prepare('SELECT * FROM captures').first<any>();
    expect(capture).toMatchObject({ id: receipt.captureId, submitted_url: url, telegram_update_id: null, telegram_message_id: null, forwarded_text: null, media_json: '[]' });
    expect(JSON.parse(capture.raw_update_json)).toEqual({ url });
    expect(await env.DB.prepare('SELECT capture_id, stage, status FROM jobs').first()).toEqual({ capture_id: receipt.captureId, stage: 'capture', status: 'queued' });
    const status = await localApp.fetch(request(`/api/captures/${receipt.captureId}`), env);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ captureId: receipt.captureId, submittedUrl: url, status: 'queued', articleId: null });
    expect(await (await localApp.fetch(request('/api/articles'), env)).json()).toEqual([]);
    expect(await (await localApp.fetch(request('/api/captures/status'), env)).json()).toMatchObject([{ id: receipt.captureId, status: 'queued' }]);
    expect((await localApp.fetch(request('/api/captures/missing'), env)).status).toBe(404);
  });

  it('deduplicates concurrent retries by key and rejects changed URL under that key', async () => {
    const headers = { 'idempotency-key': 'import-batch-42-item-1' };
    const responses = await Promise.all([submit({ url }, headers), submit({ url }, headers)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 202]);
    const receipts = await Promise.all(responses.map(r => r.json())) as any[];
    expect(receipts[0].captureId).toBe(receipts[1].captureId);
    expect(receipts[0].jobId).toBe(receipts[1].jobId);
    expect(receipts.map(r => r.duplicate).sort()).toEqual([false, true]);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM captures').first()).toEqual({ n: 1 });
    expect(await env.DB.prepare('SELECT count(*) AS n FROM jobs').first()).toEqual({ n: 1 });
    expect((await submit({ url: `${url}-different` }, headers)).status).toBe(409);
  });

  it('supports the capture alias and preserves repeat capture history without a key', async () => {
    expect((await submit({ url }, {}, '/api/captures')).status).toBe(202);
    expect((await submit()).status).toBe(202);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM captures WHERE submitted_url = ?').bind(url).first()).toEqual({ n: 2 });
  });

  it('rejects invalid URLs, unknown fields, malformed JSON and oversized bodies before writes', async () => {
    for (const body of [null, [], {}, { url: 3 }, { url: '' }, { url: 'javascript:alert(1)' }, { url: 'https://user:pass@example.test' }, { url: ' https://example.test' }, { url: 'https://example.test/a b' }, { url: 'https://example.test/\npath' }, { url, title: 'do not change source' }, { url: `https://example.test/${'a'.repeat(8192)}` }]) {
      expect((await submit(body)).status, JSON.stringify(body).slice(0, 100)).toBe(400);
    }
    expect((await submit({ url }, { 'idempotency-key': 'x'.repeat(129) })).status).toBe(400);
    expect((await submit({ url }, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await submit({ url }, { 'content-type': 'application/json-invalid' })).status).toBe(415);
    const malformed = new Request(`${origin}/api/articles`, { method: 'POST', headers: { host: '127.0.0.1:8787', origin, 'content-type': 'application/json' }, body: '{' });
    expect((await localApp.fetch(malformed, env)).status).toBe(400);
    expect((await submit({ url, padding: 'x'.repeat(17000) })).status).toBe(413);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM captures').first()).toEqual({ n: 0 });
    expect(await env.DB.prepare('SELECT count(*) AS n FROM jobs').first()).toEqual({ n: 0 });
  });

  it('rolls back the capture when queue persistence fails', async () => {
    env.DB.exec("CREATE TRIGGER reject_test_job BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'synthetic disk failure'); END");
    const response = await submit();
    expect(response.status).toBe(503);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM captures').first()).toEqual({ n: 0 });
    expect(await env.DB.prepare('SELECT count(*) AS n FROM jobs').first()).toEqual({ n: 0 });
  });

  it('processes direct intake through normal publication/cleanup and existing article CRUD', async () => {
    const received = await submit({ url }, { 'idempotency-key': 'lifecycle' });
    expect(received.status).toBe(202);
    const receipt = await received.json() as any;
    const fetcher: typeof fetch = async (input, init) => {
      const req = new Request(input, init); const headers = new Headers(req.headers);
      headers.set('host', '127.0.0.1:8787');
      return localApp.fetch(new Request(req, { headers }), env);
    };
    const client = createHttpProcessorClient(origin, 'processor-secret', fetcher);
    const signal = new AbortController().signal;
    const lease = await client.claim(signal, ['capture']);
    expect(lease?.captureId).toBe(receipt.captureId);
    expect(await (await localApp.fetch(request(`/api/captures/${receipt.captureId}`), env)).json()).toMatchObject({ status: 'processing' });
    const exact = 'Café 😀. Keep original wording, punctuation and every source link.';
    const html = `<article><h1>Reading fixture</h1><p>${exact}</p></article>`;
    await createCaptureHandler(client, { fetchSource: async (submittedUrl) => ({
      submittedUrl, finalUrl: submittedUrl, status: 200, contentType: 'text/html', rawBytes: new TextEncoder().encode(html), rawHtml: html,
      text: null, media: [], capturedAt: new Date().toISOString(),
      document: { blocks: [{ id: 'p-1', type: 'paragraph', text: exact }], completeness: 'complete', sourceMetadata: { title: 'Reading fixture', author: null, siteName: 'Example', publishedAt: null } },
    }) })(lease!, signal);
    const finished = await (await localApp.fetch(request(`/api/captures/${receipt.captureId}`), env)).json() as any;
    expect(finished).toMatchObject({ status: 'ready', submittedUrl: url, articleId: expect.any(String), articleUrl: expect.stringMatching(/^\/articles\//) });
    const articlePath = `/api/articles/${finished.articleId}`;
    expect(await (await localApp.fetch(request(articlePath), env)).json()).toMatchObject({ originalUrl: url, document: { blocks: [{ text: exact }] } });
    expect(await env.DB.prepare("SELECT status FROM jobs WHERE article_id = ? AND stage = 'cleanup'").bind(finished.articleId).first()).toEqual({ status: 'queued' });
    const cat = await (await localApp.fetch(request('/api/categories', 'POST', { name: 'Research' }), env)).json() as any;
    const updated = await localApp.fetch(request(articlePath, 'PATCH', { categoryId: cat.id, bookmarked: true, topics: ['notes'] }), env);
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ categoryId: cat.id, bookmarked: true, topics: ['notes'], document: { blocks: [{ text: exact }] } });
    expect((await localApp.fetch(request(articlePath, 'PATCH', { categoryId: 'missing-category', bookmarked: false }), env)).status).toBe(400);
    expect((await localApp.fetch(request(articlePath, 'PATCH', { document: { blocks: [] } }), env)).status).toBe(400);
    expect((await localApp.fetch(request(`/api/categories/${cat.id}`, 'DELETE'), env)).status).toBe(204);
    expect(await (await localApp.fetch(request(articlePath), env)).json()).toMatchObject({ categoryId: null, bookmarked: true, topics: ['notes'], document: { blocks: [{ text: exact }] } });
    const removed = await localApp.fetch(request(articlePath, 'DELETE'), env);
    expect(removed.status).toBe(200);
    expect((await localApp.fetch(request(articlePath), env)).status).toBe(404);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM article_versions').first()).toEqual({ n: 0 });
    expect(env.files.size).toBe(0);
    expect((await submit({ url }, { 'idempotency-key': 'lifecycle' })).status).toBe(409);
  });

  it('exposes failed submission status without losing the source URL', async () => {
    const received = await submit(); expect(received.status).toBe(202);
    const receipt = await received.json() as any;
    await env.DB.prepare("UPDATE jobs SET status = 'failed', error_code = 'source_unavailable' WHERE id = ?").bind(receipt.jobId).run();
    expect(await (await localApp.fetch(request(`/api/captures/${receipt.captureId}`), env)).json()).toMatchObject({ status: 'failed', errorCode: 'source_unavailable', submittedUrl: url, articleId: null });
  });

  it('supports category read/rename/delete and handles conflicts and missing IDs', async () => {
    const create = (name: string) => localApp.fetch(request('/api/categories', 'POST', { name }), env);
    const first = await (await create('Research')).json() as any;
    const second = await (await create('Work')).json() as any;
    expect((await (await create('Research')).json() as any).id).toBe(first.id);
    const path = `/api/categories/${first.id}`;
    expect(await (await localApp.fetch(request(path), env)).json()).toEqual(first);
    expect(await (await localApp.fetch(request(path, 'PATCH', { name: '  Learning  ' }), env)).json()).toEqual({ id: first.id, name: 'Learning' });
    expect((await localApp.fetch(request(path, 'PATCH', { name: 'Work' }), env)).status).toBe(409);
    expect((await localApp.fetch(request(path, 'PATCH', { name: 'Learning' }), env)).status).toBe(200);
    for (const body of [{}, [], null, { name: '' }, { name: 'x'.repeat(81) }, { name: 'bad\nname' }, { name: 'Fine', id: 'replace-id' }]) {
      expect((await localApp.fetch(request(path, 'PATCH', body), env)).status).toBe(400);
    }
    expect((await create('bad\nname')).status).toBe(400);
    expect((await localApp.fetch(request(path, 'DELETE'), env)).status).toBe(204);
    expect(await (await localApp.fetch(request('/api/categories'), env)).json()).toEqual([second]);
    for (const method of ['GET', 'PATCH', 'DELETE']) {
      expect((await localApp.fetch(request(path, method, method === 'PATCH' ? { name: 'New' } : undefined), env)).status).toBe(404);
    }
  });

  it('rejects a category deleted during an article update without partially applying other preferences', async () => {
    await env.DB.prepare("INSERT INTO categories (id, name) VALUES ('race-category', 'Temporary')").run();
    await env.DB.prepare("INSERT INTO articles (id, captured_at, bookmarked) VALUES ('race-article', '2026-12-01T00:00:00Z', 1)").run();
    const update = patchArticle(env.DB, 'race-article', { categoryId: 'race-category', bookmarked: false });
    // Both statements use the real database. Delete after validation reads the category,
    // while the awaited preference update has not yet written.
    await env.DB.prepare("DELETE FROM categories WHERE id = 'race-category'").run();
    await expect(update).resolves.toBe('invalid');
    expect(await env.DB.prepare("SELECT bookmarked, category_id FROM articles WHERE id = 'race-article'").first()).toEqual({ bookmarked: 1, category_id: null });
  });

  it('protects new endpoints with existing owner authentication and mutation origin rules', async () => {
    const paths = [['/api/articles', 'POST'], ['/api/captures', 'POST'], ['/api/captures/missing', 'GET'], ['/api/categories/missing', 'GET'], ['/api/categories/missing', 'PATCH'], ['/api/categories/missing', 'DELETE']];
    for (const [path, method] of paths) {
      expect((await productionApp.fetch(new Request(`https://reader.test${path}`, { method }), env)).status).toBe(503);
    }
    const configured = { ...env, ACCESS_TEAM_DOMAIN: 'reader.cloudflareaccess.com', ACCESS_AUD: 'test-audience', ACCESS_ALLOWED_EMAIL: 'owner@example.test' };
    for (const [path, method] of paths) {
      expect((await productionApp.fetch(new Request(`https://reader.test${path}`, { method }), configured)).status).toBe(401);
      if (method === 'GET') continue;
      for (const badOrigin of ['', 'https://attacker.test']) {
        const headers = { 'content-type': 'application/json', ...(badOrigin ? { origin: badOrigin } : {}) };
        const req = authorizedRequest(`https://reader.test${path}`, { method, headers, ...(method === 'DELETE' ? {} : { body: JSON.stringify({ url, name: 'Private' }) }) });
        expect((await productionApp.fetch(req, configured)).status).toBe(403);
      }
    }
    const good = authorizedRequest('https://reader.test/api/articles', { method: 'POST', headers: { origin: 'https://reader.test', 'content-type': 'application/json' }, body: JSON.stringify({ url }) });
    expect((await productionApp.fetch(good, configured)).status).toBe(202);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM captures').first()).toEqual({ n: 1 });
  });
});
