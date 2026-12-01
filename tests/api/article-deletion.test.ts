import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/api/index.ts';
import { deleteArticle } from '../../src/api/article-deletion.ts';
import { publishSource } from '../../src/api/source.ts';
import { authorizedRequest } from './helpers.ts';
import { baseEnv } from './sqlite-d1.ts';

const now = '2026-12-01T10:00:00.000Z';

function authorize(env: ReturnType<typeof baseEnv>) {
  Object.assign(env, { ACCESS_TEAM_DOMAIN: 'reader.cloudflareaccess.com', ACCESS_AUD: 'test-audience', ACCESS_ALLOWED_EMAIL: 'owner@example.test' });
}

async function seedArticle(env: ReturnType<typeof baseEnv>, articleId: string, versionId: string, captureId: string, document: unknown, documentKey: string) {
  await env.DB.prepare('INSERT INTO captures (id, captured_at, submitted_url, raw_object_key, raw_update_json, source_archive_object_key) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(captureId, now, `https://example.test/${captureId}`, `captures/${captureId}/telegram.json`, '{"update_id":1}', null).run();
  await env.DB.prepare('INSERT INTO articles (id, captured_at) VALUES (?, ?)').bind(articleId, now).run();
  await env.DB.prepare(`INSERT INTO article_versions
    (id, article_id, capture_id, revision, title, source_name, source_url, original_url, document_json, document_object_key, metadata_json, raw_html_object_key, input_hash)
    VALUES (?, ?, ?, 1, 'Synthetic title', 'Synthetic source', ?, ?, ?, ?, '{}', ?, 'synthetic-hash')`)
    .bind(versionId, articleId, captureId, `https://example.test/${captureId}`, `https://example.test/${captureId}`, JSON.stringify(document), documentKey, `captures/${captureId}/raw.bin`).run();
  await env.DB.prepare('UPDATE articles SET current_version_id = ? WHERE id = ?').bind(versionId, articleId).run();
  await env.DB.prepare("INSERT INTO jobs (id, article_id, capture_id, revision_id, stage, status) VALUES (?, ?, ?, ?, 'cleanup', 'queued')")
    .bind(`job-${articleId}`, articleId, captureId, versionId).run();
  await env.DB.prepare("INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json, assessments_json) VALUES (?, ?, 'cleanup', 'accepted', 'hash', '{}', '{}', '[]')")
    .bind(`run-${articleId}`, versionId).run();
  await env.ARTICLE_FILES.put(`captures/${captureId}/telegram.json`, '{"update_id":1}');
  await env.ARTICLE_FILES.put(`captures/${captureId}/raw.bin`, 'synthetic raw');
  await env.ARTICLE_FILES.put(documentKey, JSON.stringify(document));
}

describe('permanent article deletion', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('requires owner authorization and same origin', async () => {
    const env = baseEnv();
    try {
      authorize(env);
      await seedArticle(env, 'delete-auth', 'version-auth', 'capture-auth', { blocks: [] }, 'articles/delete-auth/document.json');
      const noOwner = await app.fetch(new Request('https://reader.test/api/articles/delete-auth', { method: 'DELETE', headers: { origin: 'https://reader.test' } }), env);
      expect(noOwner.status).toBe(401);
      const crossOrigin = await app.fetch(authorizedRequest('https://reader.test/api/articles/delete-auth', { method: 'DELETE', headers: { origin: 'https://attacker.test' } }), env);
      expect(crossOrigin.status).toBe(403);
      expect(await env.DB.prepare('SELECT id FROM articles WHERE id = ?').bind('delete-auth').first()).not.toBeNull();
    } finally { env.DB.close(); }
  });

  it('removes only the selected article history and exclusive source files', async () => {
    const env = baseEnv();
    try {
      authorize(env);
      const sharedImage = 'articles/delete-a/revisions/version-a/images/shared-image';
      const docA = { blocks: [{ id: 'image-a', type: 'image', objectKey: sharedImage, alt: 'Synthetic image', caption: null, sourceUrl: null }] };
      const docB = { blocks: [{ id: 'image-b', type: 'image', objectKey: sharedImage, alt: 'Shared synthetic image', caption: null, sourceUrl: null }] };
      await seedArticle(env, 'delete-a', 'version-a', 'capture-a', docA, 'articles/delete-a/revisions/version-a/document.json');
      await seedArticle(env, 'keep-b', 'version-b', 'capture-b', docB, 'articles/keep-b/revisions/version-b/document.json');
      await env.DB.prepare("UPDATE captures SET telegram_update_id = 777, telegram_message_id = 888 WHERE id = 'capture-a'").run();
      await env.DB.prepare("UPDATE captures SET submitted_url = 'https://example.test/capture-a' WHERE id = 'capture-b'").run();
      await env.DB.prepare("INSERT INTO article_versions (id, article_id, capture_id, revision, title, source_name, source_url, original_url, document_json, document_object_key, metadata_json, input_hash) VALUES ('version-a-old','delete-a','capture-a',2,'Older','Synthetic source','https://example.test/older','https://example.test/older','{\"blocks\":[]}','articles/delete-a/revisions/version-a-old/document.json','{}','old-hash')").run();
      await env.DB.prepare("INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json, assessments_json) VALUES ('run-a-old','version-a-old','fact_check','accepted','old-hash','{}','{}','[]')").run();
      await env.ARTICLE_FILES.put('articles/delete-a/revisions/version-a/images/shared-image', 'synthetic shared image');
      await env.ARTICLE_FILES.put('articles/delete-a/revisions/version-a-old/document.json', '{"blocks":[]}');

      const response = await app.fetch(authorizedRequest('https://reader.test/api/articles/delete-a', { method: 'DELETE', headers: { origin: 'https://reader.test' } }), env);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
      expect(await env.DB.prepare('SELECT id FROM articles WHERE id = ?').bind('delete-a').first()).toBeNull();
      expect(await env.DB.prepare('SELECT count(*) AS n FROM article_versions WHERE article_id = ?').bind('delete-a').first()).toMatchObject({ n: 0 });
      expect(await env.DB.prepare('SELECT count(*) AS n FROM analysis_runs WHERE revision_id IN (\'version-a\',\'version-a-old\')').first()).toMatchObject({ n: 0 });
      expect(await env.DB.prepare('SELECT id, telegram_update_id, telegram_message_id, submitted_url, raw_update_json, media_json FROM captures WHERE id = ?').bind('capture-a').first()).toMatchObject({
        id: 'capture-a', telegram_update_id: 777, telegram_message_id: null, submitted_url: null, raw_update_json: '{}', media_json: '[]',
      });
      expect(await env.DB.prepare('SELECT id FROM articles WHERE id = ?').bind('keep-b').first()).not.toBeNull();
      expect(await env.DB.prepare('SELECT id FROM article_versions WHERE id = ?').bind('version-b').first()).not.toBeNull();
      expect(await env.DB.prepare('SELECT id FROM captures WHERE id = ?').bind('capture-b').first()).not.toBeNull();
      expect(await env.DB.prepare("SELECT status FROM jobs WHERE id = 'job-keep-b'").first()).toMatchObject({ status: 'queued' });
      expect(env.files.has('articles/delete-a/revisions/version-a/images/shared-image')).toBe(true);
      expect(env.files.has('articles/delete-a/revisions/version-a-old/document.json')).toBe(false);
      expect(env.files.has('captures/capture-a/telegram.json')).toBe(false);
      expect(env.files.has('articles/keep-b/revisions/version-b/document.json')).toBe(true);
      expect(await env.DB.prepare("SELECT state FROM article_deletions WHERE article_id = 'delete-a'").first()).toMatchObject({ state: 'complete' });
      expect(() => env.DB.exec("DELETE FROM article_versions WHERE id = 'version-b'")).toThrow(/immutable/);
      const replay = await app.fetch(new Request('https://reader.test/api/telegram', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
        body: JSON.stringify({ update_id: 777, message: { message_id: 888, from: { id: 42 }, chat: { id: 42, type: 'private' }, text: 'https://example.test/capture-a' } }) }), env);
      expect(replay.status).toBe(200);
      expect(await replay.json()).toMatchObject({ duplicate: true, captureId: 'capture-a' });
      expect(await env.DB.prepare("SELECT count(*) AS n FROM jobs WHERE capture_id = 'capture-a'").first()).toMatchObject({ n: 0 });
      expect(await env.DB.prepare("SELECT count(*) AS n FROM articles WHERE id = 'delete-a'").first()).toMatchObject({ n: 0 });
    } finally { env.DB.close(); }
  });

  it('keeps an in-flight source upload retryable until its registered R2 writes settle', async () => {
    const env = baseEnv();
    try {
      authorize(env);
      await seedArticle(env, 'delete-inflight', 'version-inflight', 'capture-inflight', { blocks: [] }, 'articles/delete-inflight/document.json');
      const uploadKeys = ['captures/capture-inflight/attempt-2/raw.json'];
      await env.DB.prepare(`UPDATE jobs SET status = 'processing', lease_token = 'synthetic-active-lease', lease_expires_at = ?,
        pending_object_keys_json = ?, pending_object_uploading = 1 WHERE id = 'job-delete-inflight'`)
        .bind(new Date(Date.now() + 60_000).toISOString(), JSON.stringify(uploadKeys)).run();
      const request = () => authorizedRequest('https://reader.test/api/articles/delete-inflight', { method: 'DELETE', headers: { origin: 'https://reader.test' } });
      const pending = await app.fetch(request(), env);
      expect(pending.status).toBe(503);
      expect(await pending.json()).toMatchObject({ code: 'deletion_pending' });
      expect(await env.DB.prepare("SELECT id FROM articles WHERE id = 'delete-inflight'").first()).not.toBeNull();
      await env.DB.prepare("UPDATE jobs SET pending_object_uploading = 0, pending_object_keys_json = '[]', lease_expires_at = NULL WHERE id = 'job-delete-inflight'").run();
      expect((await app.fetch(request(), env)).status).toBe(200);
    } finally { env.DB.close(); }
  });

  it('keeps a failed R2 cleanup retryable and reports it instead of claiming success', async () => {
    const env = baseEnv();
    try {
      authorize(env);
      await seedArticle(env, 'delete-retry', 'version-retry', 'capture-retry', { blocks: [] }, 'articles/delete-retry/document.json');
      const deleteObject = env.ARTICLE_FILES.delete.bind(env.ARTICLE_FILES);
      let shouldFail = true;
      env.ARTICLE_FILES.delete = async key => { if (shouldFail) { shouldFail = false; throw new Error('synthetic storage outage'); } await deleteObject(key); };
      const request = () => authorizedRequest('https://reader.test/api/articles/delete-retry', { method: 'DELETE', headers: { origin: 'https://reader.test' } });
      const first = await app.fetch(request(), env);
      expect(first.status).toBe(503);
      expect(await first.json()).toMatchObject({ code: 'deletion_storage_failed' });
      expect(await env.DB.prepare("SELECT state FROM article_deletions WHERE article_id = 'delete-retry'").first()).toMatchObject({ state: 'failed' });
      expect(await env.DB.prepare("SELECT id FROM articles WHERE id = 'delete-retry'").first()).not.toBeNull();
      const retry = await app.fetch(request(), env);
      expect(retry.status).toBe(200);
      expect(await env.DB.prepare("SELECT id FROM articles WHERE id = 'delete-retry'").first()).toBeNull();
    } finally { env.DB.close(); }
  });

  it('blocks an old fetched-link capture from publishing after its deletion tombstone', async () => {
    const env = baseEnv();
    try {
      const url = 'https://example.test/old-link';
      const idBytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url)));
      const articleId = `article-${[...idBytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
      await env.DB.prepare('INSERT INTO captures (id, captured_at, submitted_url) VALUES (?, ?, ?)').bind('capture-stale', '2026-11-30T00:00:00.000Z', url).run();
      await env.DB.prepare("INSERT INTO jobs (id, capture_id, stage, status, lease_token, lease_expires_at, created_at) VALUES ('job-stale','capture-stale','capture','processing','lease-token-that-is-long-enough','2026-12-01T10:10:00.000Z','2026-11-30 00:00:00')").run();
      await env.DB.prepare("INSERT INTO article_deletions (article_id, started_at, object_keys_json, capture_ids_json, state) VALUES (?, ?, '[]', '[]', 'complete')")
        .bind(articleId, now).run();
      const result = await publishSource(env as never, 'job-stale', { leaseToken: 'lease-token-that-is-long-enough', rawUpdateJson: '{"update_id":2}', rawHtmlBase64: null,
        finalUrl: url, document: { captureKind: 'fetched_link', blocks: [{ id: 'p', type: 'paragraph', text: 'Synthetic source text.' }] } }, new Date(now));
      expect(result).toBe('stale');
      expect(await env.DB.prepare('SELECT id FROM articles WHERE id = ?').bind(articleId).first()).toBeNull();
      expect(env.files.size).toBe(0);
    } finally { env.DB.close(); }
  });

  it('does not let a paused old deletion clean a resaved article generation', async () => {
    const env = baseEnv();
    try {
      const articleId = 'generation-article';
      const firstArchive = 'captures/generation-capture-1/archive.json';
      const secondArchive = 'captures/generation-capture-2/archive.json';
      await seedArticle(env, articleId, 'generation-version-1', 'generation-capture-1', { blocks: [] }, `articles/${articleId}/revisions/generation-version-1/document.json`);
      await env.DB.prepare('UPDATE captures SET source_archive_object_key = ? WHERE id = ?').bind(firstArchive, 'generation-capture-1').run();
      await env.ARTICLE_FILES.put(firstArchive, JSON.stringify({ rawTelegramKey: 'captures/generation-capture-1/telegram.json', images: [] }));

      let releaseFirst!: () => void;
      let firstReadStarted!: () => void;
      const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
      const firstRead = new Promise<void>(resolve => { firstReadStarted = resolve; });
      let releaseSecond!: () => void;
      let secondReadStarted!: () => void;
      const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
      const secondRead = new Promise<void>(resolve => { secondReadStarted = resolve; });
      let pauseFirst = true; let pauseSecond = false;
      const originalGet = env.ARTICLE_FILES.get.bind(env.ARTICLE_FILES);
      env.ARTICLE_FILES.get = async key => {
        if (key === firstArchive && pauseFirst) { pauseFirst = false; firstReadStarted(); await firstGate; }
        if (key === secondArchive && pauseSecond) { pauseSecond = false; secondReadStarted(); await secondGate; }
        return originalGet(key);
      };

      const firstDelete = deleteArticle(env as never, articleId, new Date('2026-12-01T10:00:00.000Z'));
      await firstRead;
      expect((await deleteArticle(env as never, articleId, new Date('2026-12-01T10:00:00.000Z'))).status).toBe(200);
      await seedArticle(env, articleId, 'generation-version-2', 'generation-capture-2', { blocks: [] }, `articles/${articleId}/revisions/generation-version-2/document.json`);
      await env.DB.prepare('UPDATE captures SET source_archive_object_key = ? WHERE id = ?').bind(secondArchive, 'generation-capture-2').run();
      await env.ARTICLE_FILES.put(secondArchive, JSON.stringify({ rawTelegramKey: 'captures/generation-capture-2/telegram.json', images: [] }));
      await env.DB.prepare("UPDATE jobs SET status = 'ready' WHERE id = 'job-generation-article'").run();
      pauseSecond = true;
      const secondDelete = deleteArticle(env as never, articleId, new Date('2026-12-01T10:00:00.100Z'));
      await secondRead;
      releaseFirst();
      expect((await firstDelete).status).toBe(409);
      expect(await env.DB.prepare('SELECT id FROM articles WHERE id = ?').bind(articleId).first()).not.toBeNull();
      expect(await env.DB.prepare('SELECT id FROM article_versions WHERE id = ?').bind('generation-version-2').first()).not.toBeNull();
      expect(await env.DB.prepare("SELECT status FROM jobs WHERE id = 'job-generation-article'").first()).toMatchObject({ status: 'ready' });
      expect(env.files.has(`articles/${articleId}/revisions/generation-version-2/document.json`)).toBe(true);
      releaseSecond();
      expect((await secondDelete).status).toBe(200);
    } finally { env.DB.close(); }
  });
});
