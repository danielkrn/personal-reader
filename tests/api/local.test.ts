import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import productionApp, { createApp } from '../../src/api/index.ts';
import localApp from '../../src/api/local.ts';
import { createCaptureHandler } from '../../src/processor/capture.ts';
import { createHttpProcessorClient } from '../../src/processor/main.ts';
import { baseEnv } from './sqlite-d1.ts';

const localOrigin = 'http://127.0.0.1:8787';
const host = '127.0.0.1:8787';

function localRequest(path: string, init: RequestInit = {}, options: { url?: string; host?: string; origin?: string | null } = {}): Request {
  const headers = new Headers(init.headers);
  headers.set('host', options.host ?? host);
  if (options.origin !== null) headers.set('origin', options.origin ?? localOrigin);
  else headers.delete('origin');
  return new Request(options.url ?? `${localOrigin}${path}`, { ...init, headers });
}

describe('local app boundary and integration', () => {
  let env: ReturnType<typeof baseEnv>;
  beforeEach(() => { env = baseEnv(); });
  afterEach(() => { env.DB.close(); vi.unstubAllEnvs(); });

  it('keeps the production app behind Access on localhost, even in development with local machine secrets', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const request = localRequest('/api/articles');

    // The local launcher credentials are not a browser authorization bypass.
    expect((await productionApp.fetch(request, env)).status).toBe(503);
    const configured = { ...env, ACCESS_TEAM_DOMAIN: 'reader.cloudflareaccess.com', ACCESS_AUD: 'local-audience', ACCESS_ALLOWED_EMAIL: 'owner@example.test' };
    expect((await createApp().fetch(request, configured)).status).toBe(401);
  });

  it('rejects hostile URL, Host, and Origin values before every route family', async () => {
    const paths = [
      ['/api/articles', 'GET'],
      ['/api/telegram', 'POST'],
      ['/api/processor/claim', 'POST'],
      ['/assets/app.js', 'GET'],
    ] as const;
    const assetFetch = vi.spyOn(env.ASSETS, 'fetch');
    for (const [path, method] of paths) {
      const init: RequestInit = method === 'POST' ? { method, headers: { 'content-type': 'application/json' }, body: '{}' } : { method };
      for (const origin of ['https://attacker.test', 'null', 'http://127.0.0.1:8787.attacker.test']) {
        const response = await localApp.fetch(localRequest(path, init, { origin }), env);
        expect(response.status, `${method} ${path} with Origin ${origin}`).toBe(403);
      }
      for (const badHost of ['attacker.test', '127.0.0.1:8787.attacker.test']) {
        const response = await localApp.fetch(localRequest(path, init, { host: badHost, origin: null }), env);
        expect(response.status, `${method} ${path} with Host ${badHost}`).toBe(403);
      }
    }
    expect((await localApp.fetch(localRequest('/api/articles', {}, { url: 'http://localhost:8787/api/articles' }), env)).status).toBe(403);
    expect((await localApp.fetch(localRequest('/api/articles', {}, { url: 'https://127.0.0.1:8787/api/articles' }), env)).status).toBe(403);
    expect(assetFetch).not.toHaveBeenCalled();
  });

  it('processes a supplied Telegram post through the local HTTP surface and preserves its URL, text, and preferences', async () => {
    const submittedUrl = 'https://example.test/essay?ref=personal-reader';
    const exactText = `Cafe\u0301 😀\n\nKeep this exact passage, including punctuation.\n${submittedUrl}`;
    const update = {
      update_id: 731900101,
      message: { message_id: 731900101, from: { id: 42 }, chat: { id: 42, type: 'private' }, text: `/post ${exactText}` },
    };
    const intake = () => localApp.fetch(localRequest('/api/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
      body: JSON.stringify(update),
    }), env);

    const first = await intake();
    const second = await intake();
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, duplicate: false });
    expect(await second.json()).toMatchObject({ ok: true, duplicate: true });
    expect((await env.DB.prepare('SELECT count(*) AS n FROM captures').first<{ n: number }>())?.n).toBe(1);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM jobs WHERE stage = 'capture'").first<{ n: number }>())?.n).toBe(1);

    const fetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set('host', host);
      return localApp.fetch(new Request(request, { headers }), env);
    };
    const client = createHttpProcessorClient(localOrigin, 'processor-secret', fetcher);
    const signal = new AbortController().signal;
    const lease = await client.claim(signal, ['capture']);
    expect(lease).toMatchObject({ stage: 'capture', captureId: expect.any(String) });
    await createCaptureHandler(client, {
      fetchSource: async () => { throw new Error('a supplied /post must not fetch its onward URL'); },
    })(lease!, signal);

    const articleRows = await env.DB.prepare('SELECT a.id, v.original_url, v.document_json FROM articles a JOIN article_versions v ON v.id = a.current_version_id').all<{ id: string; original_url: string; document_json: string }>();
    expect(articleRows.results).toHaveLength(1);
    expect(articleRows.results[0].original_url).toBe(submittedUrl);
    const document = JSON.parse(articleRows.results[0].document_json) as { blocks: { text?: string }[] };
    expect(document.blocks.map((block) => block.text).filter(Boolean).join('\n\n')).toBe(exactText);

    const articleId = articleRows.results[0].id;
    const patch = await localApp.fetch(localRequest(`/api/articles/${articleId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', origin: localOrigin },
      body: JSON.stringify({ archived: true, bookmarked: true, assessmentsVisible: false }),
    }), env);
    expect(patch.status).toBe(200);
    expect(await patch.json()).toMatchObject({ archived: true, bookmarked: true, assessmentsVisible: false });

    const defaultList = await localApp.fetch(localRequest('/api/articles'), env);
    expect(await defaultList.json()).toEqual([]);
    const reloadedAppList = await localApp.fetch(localRequest('/api/articles?includeArchived=true'), env);
    expect(await reloadedAppList.json()).toMatchObject([{ id: articleId, archived: true, bookmarked: true, assessmentsVisible: false }]);
    const reloadedDetail = await localApp.fetch(localRequest(`/api/articles/${articleId}`), env);
    expect(await reloadedDetail.json()).toMatchObject({ id: articleId, originalUrl: submittedUrl, archived: true, bookmarked: true, assessmentsVisible: false });
  });

  it('allows the exact local origin while keeping processor and Telegram credentials mandatory', async () => {
    const asset = await localApp.fetch(localRequest('/assets/app.js', {}, { origin: null }), env);
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe('asset');

    const noProcessorToken = await localApp.fetch(localRequest('/api/processor/claim', { method: 'POST', body: '{}' }), env);
    expect(noProcessorToken.status).toBe(401);
    const processor = await localApp.fetch(localRequest('/api/processor/claim', {
      method: 'POST', headers: { authorization: 'Bearer processor-secret', 'content-type': 'application/json' }, body: JSON.stringify({ stages: [] }),
    }), env);
    expect(processor.status).toBe(200);
    expect(await processor.json()).toBeNull();

    const noTelegramToken = await localApp.fetch(localRequest('/api/telegram', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }), env);
    expect(noTelegramToken.status).toBe(401);
  });
});
