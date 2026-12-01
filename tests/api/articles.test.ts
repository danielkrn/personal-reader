import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/api';
import { getArticle, listArticles, moveArticle, patchArticle } from '../../src/api/articles.ts';
import type { ArticleRow, ArticleVersionRow, Env } from '../../src/shared/contracts';
import { authorizedRequest, testEnv } from './helpers';
import { baseEnv } from './sqlite-d1.ts';

const articles: ArticleRow[] = [
  { id: 'a1', current_version_id: 'v1', captured_at: '2026-11-30T10:00:00Z', archived: 0, bookmarked: 0, assessments_visible: 1, category_id: null, topics_json: '[]', manual_order: 0 },
  { id: 'a2', current_version_id: 'v2', captured_at: '2026-11-29T10:00:00Z', archived: 1, bookmarked: 0, assessments_visible: 1, category_id: null, topics_json: '[]', manual_order: 1 },
];
const versions: ArticleVersionRow[] = [
  { id: 'v1', article_id: 'a1', title: 'A public garden', generated_title: 0, source_name: 'Notes', author: null, published_at: null, reading_minutes: 4, source_url: 'https://example.test/garden', canonical_url: null, document_json: JSON.stringify({ blocks: [{ id: 'p1', type: 'paragraph', text: 'Revision one.' }] }) },
  { id: 'v1b', article_id: 'a1', title: 'Second revision title', generated_title: 1, source_name: 'Updated Notes', author: 'Editor', published_at: '2026-11-29', reading_minutes: 3, source_url: 'https://example.test/garden?capture=2', canonical_url: 'https://example.test/garden', document_json: JSON.stringify({ blocks: [{ id: 'p2', type: 'paragraph', text: 'Revision two.' }] }) },
  { id: 'v2', article_id: 'a2', title: 'Archived note', generated_title: 0, source_name: 'Notes', author: null, published_at: null, reading_minutes: 2, source_url: 'https://example.test/old', canonical_url: null, document_json: JSON.stringify({ blocks: [{ id: 'p3', type: 'paragraph', text: 'Old text.' }] }) },
];
const analyses = [
  { id: 'run-v1', revision_id: 'v1', stage: 'fact-check', status: 'accepted', created_at: '2026-11-30T10:00:00Z', assessments_json: '["assessment-one"]' },
  { id: 'cleanup-v1b', revision_id: 'v1b', stage: 'cleanup', status: 'accepted', created_at: '2026-11-30T11:00:00Z', assessments_json: '["promo assessment"]', input_hash: 'hash-v1b', provenance_json: '{"promptVersion":"cleanup-v1","model":"gpt-6-luna"}', result_json: '{"decisions":[{"blockId":"p2","hide":true,"reason":"promotion","confidence":0.95}]}' },
  { id: 'fact-v1b', revision_id: 'v1b', stage: 'fact-check', status: 'accepted', created_at: '2026-11-30T11:00:00Z', assessments_json: '["assessment-two"]' },
  { id: 'pending-fact-v1b', revision_id: 'v1b', stage: 'fact-check', status: 'pending', created_at: '2026-11-30T13:00:00Z', assessments_json: '["must not show pending"]' },
  { id: 'rejected-cleanup-v1b', revision_id: 'v1b', stage: 'cleanup', status: 'rejected', created_at: '2026-11-30T13:00:00Z', assessments_json: '["must not show rejected"]' },
  { id: 'run-v2', revision_id: 'v2', stage: 'fact-check', status: 'accepted', created_at: '2026-11-30T10:00:00Z', assessments_json: '[]' },
];

describe('article API', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('excludes archived articles by default and includes them when requested', async () => {
    const env = testEnv({ articles, versions, analyses, access: true });
    const normal = await app.fetch(authorizedRequest('https://reader.test/api/articles'), env);
    expect(normal.status).toBe(200);
    const normalItems = await normal.json() as { id: string; title: string }[];
    expect(normalItems.map((item) => item.id)).toEqual(['a1']);
    expect(normalItems[0].title).toBe('A public garden');
    const all = await app.fetch(authorizedRequest('https://reader.test/api/articles?includeArchived=true'), env);
    expect((await all.json()).map((item: { id: string }) => item.id)).toEqual(['a1', 'a2']);
  });

  it('returns detail while accepting preference fields only, never source text', async () => {
    const env = testEnv({ articles, versions, analyses, access: true });
    const detail = await app.fetch(authorizedRequest('https://reader.test/api/articles/a1'), env);
    expect(detail.status).toBe(200);
    const initialDetail = await detail.json() as { title: string; sourceName: string; document: { blocks: { text: string }[] }; originalUrl: string; assessments: string[]; cleanup: { decisions: { blockId: string; hide: boolean }[] } | null };
    expect(initialDetail.document.blocks[0].text).toBe('Revision one.');
    expect(initialDetail.originalUrl).toBe('https://example.test/garden');
    expect(initialDetail.assessments).toEqual(['assessment-one']);
    env.DB.rows[0].current_version_id = 'v1b';
    const current = await app.fetch(authorizedRequest('https://reader.test/api/articles/a1'), env);
    const revisedDetail = await current.json() as typeof initialDetail;
    expect(revisedDetail.document.blocks[0].text).toBe('Revision two.');
    expect(revisedDetail.title).toBe('Second revision title');
    expect(revisedDetail.sourceName).toBe('Updated Notes');
    expect(revisedDetail.originalUrl).toBe('https://example.test/garden?capture=2');
    expect(revisedDetail.assessments).toEqual(['promo assessment', 'assessment-two']);
    expect(revisedDetail.cleanup?.decisions).toEqual([{ blockId: 'p2', hide: true, reason: 'promotion', confidence: 0.95 }]);
    env.DB.analyses.push({ id: 'cleanup-v1b-later', revision_id: 'v1b', stage: 'cleanup', status: 'accepted', created_at: '2026-11-30T12:00:00Z', assessments_json: '[]' });
    const cleanupUpdated = await app.fetch(authorizedRequest('https://reader.test/api/articles/a1'), env);
    expect((await cleanupUpdated.json() as typeof initialDetail).assessments).toEqual(['assessment-two']);
    env.DB.analyses.push({ id: 'run-v1b-later', revision_id: 'v1b', stage: 'fact-check', status: 'accepted', created_at: '2026-11-30T13:00:00Z', assessments_json: '["updated assessment"]' });
    const reanalyzed = await app.fetch(authorizedRequest('https://reader.test/api/articles/a1'), env);
    const reanalyzedDetail = await reanalyzed.json() as typeof initialDetail;
    expect(reanalyzedDetail.document.blocks[0].text).toBe('Revision two.');
    expect(reanalyzedDetail.assessments).toEqual(['updated assessment']);
    expect(env.DB.rows[0].bookmarked).toBe(0);
    expect(env.DB.rows[0].assessments_visible).toBe(1);
    const crossOrigin = await app.fetch(authorizedRequest('https://reader.test/api/articles/a1', {
      method: 'PATCH', headers: { 'content-type': 'application/json', origin: 'https://attacker.test' }, body: JSON.stringify({ bookmarked: true }),
    }), env);
    expect(crossOrigin.status).toBe(403);
    expect(env.DB.rows[0].bookmarked).toBe(0);
    const patch = await app.fetch(authorizedRequest('https://reader.test/api/articles/a1', {
      method: 'PATCH', headers: { 'content-type': 'application/json', origin: 'https://reader.test' },
      body: JSON.stringify({ bookmarked: true, title: 'Overwritten', document: { blocks: [] }, sourceText: 'Changed' }),
    }), env);
    expect(patch.status).toBe(400);
    expect(env.DB.versions[0].document_json).toContain('Revision one.');
    const inheritedKey = await app.fetch(authorizedRequest('https://reader.test/api/articles/a1', {
      method: 'PATCH', headers: { 'content-type': 'application/json', origin: 'https://reader.test' }, body: JSON.stringify({ constructor: true }),
    }), env);
    expect(inheritedKey.status).toBe(400);
    const valid = await app.fetch(authorizedRequest('https://reader.test/api/articles/a1', {
      method: 'PATCH', headers: { 'content-type': 'application/json', origin: 'https://reader.test' }, body: JSON.stringify({ bookmarked: true, archived: true, assessmentsVisible: false }),
    }), env);
    expect(valid.status).toBe(200);
    expect(env.DB.rows[0].bookmarked).toBe(1);
    expect(env.DB.rows[0].assessments_visible).toBe(0);
    expect(env.DB.versions[0].document_json).toContain('Revision one.');
  });

  it('projects accepted cleanup from real SQLite and returns it after preference updates', async () => {
    const env = baseEnv();
    try {
      await env.DB.prepare("INSERT INTO captures (id, captured_at) VALUES ('capture-a', '2026-11-30T00:00:00Z')").run();
      await env.DB.prepare("INSERT INTO articles (id, captured_at) VALUES ('article-a', '2026-11-30T00:00:00Z')").run();
      await env.DB.prepare(`INSERT INTO article_versions (id, article_id, capture_id, revision, title, source_name, source_url, document_json, document_object_key, metadata_json, input_hash)
        VALUES ('revision-a', 'article-a', 'capture-a', 1, 'Title', 'Source', 'https://example.test/a', '{"blocks":[{"id":"p1","type":"paragraph","text":"Original wording."}]}', 'doc/a', '{}', 'hash-a')`).run();
      await env.DB.prepare("UPDATE articles SET current_version_id = 'revision-a' WHERE id = 'article-a'").run();
      await env.DB.prepare(`INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json, assessments_json)
        VALUES ('cleanup-run', 'revision-a', 'cleanup', 'accepted', 'hash-a', '{"promptVersion":"cleanup-v1","model":"owner-selected-model"}',
          '{"decisions":[{"blockId":"p1","hide":true,"reason":"promotion","confidence":0.95}],"categorySuggestions":[],"topicSuggestions":[]}', '["promo panel"]')`).run();

      const before = await getArticle(env.DB, 'article-a');
      expect(before?.cleanup).toMatchObject({ runId: 'cleanup-run', revisionId: 'revision-a', inputHash: 'hash-a', promptVersion: 'cleanup-v1', model: 'owner-selected-model' });
      expect(before?.cleanup?.decisions[0].blockId).toBe('p1');
      expect(before?.document.blocks[0]).toMatchObject({ id: 'p1', text: 'Original wording.' });

      const updated = await patchArticle(env.DB, 'article-a', { bookmarked: true, assessmentsVisible: false });
      if (!updated || updated === 'invalid') throw new Error('preference_patch_failed');
      expect(updated?.bookmarked).toBe(true);
      expect(updated?.assessmentsVisible).toBe(false);
      expect(updated?.cleanup?.runId).toBe('cleanup-run');
      expect(updated?.assessments).toEqual(['promo panel']);
    } finally { env.DB.close(); }
  });

  it('projects current generated reader titles, preserves legacy decisions, resets on explicit null, and searches mixed title/body terms', async () => {
    const env = baseEnv();
    try {
      await env.DB.prepare("INSERT INTO captures (id, captured_at) VALUES ('capture-title', '2026-11-30T00:00:00Z')").run();
      await env.DB.prepare("INSERT INTO articles (id, captured_at) VALUES ('article-title', '2026-11-30T00:00:00Z')").run();
      await env.DB.prepare(`INSERT INTO article_versions (id, article_id, capture_id, revision, title, source_name, source_url, document_json, document_object_key, metadata_json, input_hash)
        VALUES ('revision-title', 'article-title', 'capture-title', 1, 'Original source heading', 'Source', 'https://example.test/title', '{"blocks":[{"id":"p1","type":"paragraph","text":"Body contains glacier."}]}', 'doc/title', '{}', 'hash-title')`).run();
      await env.DB.prepare("UPDATE articles SET current_version_id = 'revision-title' WHERE id = 'article-title'").run();
      await env.DB.prepare(`INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json, assessments_json, created_at)
        VALUES ('cleanup-title-v2', 'revision-title', 'cleanup', 'accepted', 'hash-title', '{"promptVersion":"cleanup-v2"}', '{"readerTitle":"Mistral 50%_off Field Notes","decisions":[]}', '[]', '2026-11-30T01:00:00Z')`).run();
      const current = await getArticle(env.DB, 'article-title');
      expect(current?.title).toBe('Mistral 50%_off Field Notes');
      expect(current?.originalTitle).toBe('Original source heading');
      expect(current?.cleanup?.readerTitle).toBe('Mistral 50%_off Field Notes');
      expect((await listArticles(env.DB, false, 'mistral glacier')).map(item => item.id)).toEqual(['article-title']);
      expect((await listArticles(env.DB, false, 'mistral')).map(item => item.id)).toEqual(['article-title']);
      expect((await listArticles(env.DB, false, '50%_off')).map(item => item.id)).toEqual(['article-title']);
      expect(await listArticles(env.DB, false, 'x'.repeat(600))).toEqual([]);

      await env.DB.prepare(`INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json, assessments_json, created_at)
        VALUES ('cleanup-title-invalid', 'revision-title', 'cleanup', 'accepted', 'hash-title', '{"promptVersion":"cleanup-v2"}', '{"readerTitle":"bad\u0085title","decisions":[]}', '[]', '2026-11-30T01:30:00Z')`).run();
      expect((await getArticle(env.DB, 'article-title'))?.title).toBe('Mistral 50%_off Field Notes');

      await env.DB.prepare(`INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json, assessments_json, created_at)
        VALUES ('cleanup-title-v1-late', 'revision-title', 'cleanup', 'accepted', 'hash-title', '{"promptVersion":"cleanup-v1"}', '{"decisions":[]}', '[]', '2026-11-30T02:00:00Z')`).run();
      expect((await getArticle(env.DB, 'article-title'))?.title).toBe('Mistral 50%_off Field Notes');
      await env.DB.prepare(`INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json, assessments_json, created_at)
        VALUES ('cleanup-title-reset', 'revision-title', 'cleanup', 'accepted', 'hash-title', '{"promptVersion":"cleanup-v2"}', '{"readerTitle":null,"decisions":[]}', '[]', '2026-11-30T03:00:00Z')`).run();
      expect((await getArticle(env.DB, 'article-title'))?.title).toBe('Original source heading');
      expect(await listArticles(env.DB, false, 'mistral')).toEqual([]);
      await env.DB.prepare(`INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json, assessments_json, created_at)
        VALUES ('cleanup-title-wrong-hash', 'revision-title', 'cleanup', 'accepted', 'old-hash', '{"promptVersion":"cleanup-v2"}', '{"readerTitle":"Wrong revision name"}', '[]', '2026-11-30T04:00:00Z')`).run();
      expect((await getArticle(env.DB, 'article-title'))?.title).toBe('Original source heading');
    } finally { env.DB.close(); }
  });

  it('uses the derived FTS index, excludes archived matches, and labels accepted hidden-text matches', async () => {
    const env = baseEnv();
    try {
      await env.DB.prepare("INSERT INTO captures (id, captured_at) VALUES ('capture-search', '2026-11-30T00:00:00Z')").run();
      await env.DB.prepare("INSERT INTO articles (id, captured_at, topics_json) VALUES ('article-search', '2026-11-30T00:00:00Z', '[\"gardening\"]')").run();
      const doc = JSON.stringify({ blocks: [{ id: 'promo-block', type: 'paragraph', text: 'A useful story continues beyond this sponsored promo sentence.' }, { id: 'image-1', type: 'image', objectKey: 'secretObjectKey', alt: 'A garden', caption: 'Garden flowers' }] });
      await env.DB.prepare(`INSERT INTO article_versions (id, article_id, capture_id, revision, title, source_name, source_url, document_json, document_object_key, metadata_json, input_hash)
        VALUES ('revision-search', 'article-search', 'capture-search', 1, 'Garden journal', 'Field Notes', 'https://example.test/garden', ?, 'doc/search', '{}', 'hash-search')`).bind(doc).run();
      await env.DB.prepare("UPDATE articles SET current_version_id = 'revision-search' WHERE id = 'article-search'").run();
      await env.DB.prepare(`INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json, assessments_json)
        VALUES ('cleanup-search', 'revision-search', 'cleanup', 'accepted', 'hash-search', '{}',
          '{"decisions":[{"blockId":"promo-block","hide":true,"quote":"promo sentence"}]}', '[]')`).run();
      await env.DB.prepare(`INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json, assessments_json)
        VALUES ('cleanup-pending', 'revision-search', 'cleanup', 'pending', 'hash-search', '{}',
          '{"decisions":[{"blockId":"promo-block","hide":false}]}', '[]')`).run();
      const matches = await listArticles(env.DB, false, 'promo');
      expect(matches.map(item => item.id)).toEqual(['article-search']);
      expect(matches[0].searchMatchInHidden).toBe(true);
      expect(await listArticles(env.DB, false, 'paragraph')).toEqual([]);
      expect(await listArticles(env.DB, false, 'secretObjectKey')).toEqual([]);
      expect((await listArticles(env.DB, false, 'flowers')).map(item => item.id)).toEqual(['article-search']);
      await env.DB.prepare("UPDATE articles SET archived = 1 WHERE id = 'article-search'").run();
      expect(await listArticles(env.DB, false, 'promo')).toEqual([]);
      expect((await listArticles(env.DB, true, 'promo'))[0].searchMatchInHidden).toBe(true);
    } finally { env.DB.close(); }
  });

  it('moves equal-default-order articles atomically and rejects invalid moves without changing the order', async () => {
    const env = baseEnv();
    try {
      await env.DB.prepare("INSERT INTO captures (id, captured_at) VALUES ('capture-order', '2026-11-30T00:00:00Z')").run();
      const ids = Array.from({ length: 40 }, (_, index) => `order-${String(index).padStart(2, '0')}`);
      for (const id of ids) {
        await env.DB.prepare('INSERT INTO articles (id, captured_at) VALUES (?, ?)').bind(id, '2026-11-30T00:00:00Z').run();
        await env.DB.prepare(`INSERT INTO article_versions (id, article_id, capture_id, revision, title, source_name, source_url, document_json, document_object_key, metadata_json, input_hash)
          VALUES (?, ?, 'capture-order', 1, ?, 'Notes', 'https://example.test', '{"blocks":[]}', ?, '{}', ?)`).bind(`revision-${id}`, id, id, `doc/${id}`, `hash-${id}`).run();
        await env.DB.prepare('UPDATE articles SET current_version_id = ? WHERE id = ?').bind(`revision-${id}`, id).run();
      }
      expect(await moveArticle(env.DB, 'order-00', 'order-01', 'down')).toBe(true);
      const afterMove = await env.DB.prepare('SELECT id, manual_order FROM articles ORDER BY manual_order, captured_at DESC, id').all<{ id: string; manual_order: number }>();
      expect(afterMove.results.slice(0, 3).map(row => row.id)).toEqual(['order-01', 'order-00', 'order-02']);
      expect(afterMove.results.map(row => row.manual_order)).toEqual(ids.map((_, index) => index));
      expect(await moveArticle(env.DB, 'order-00', 'order-01', 'sideways')).toBe('invalid');
      const afterInvalid = await env.DB.prepare('SELECT id, manual_order FROM articles ORDER BY manual_order, captured_at DESC, id').all<{ id: string; manual_order: number }>();
      expect(afterInvalid.results).toEqual(afterMove.results);
    } finally { env.DB.close(); }
  });

  it('shows only genuine unpublished queued/failed captures behind owner authorization', async () => {
    const env = baseEnv() as ReturnType<typeof baseEnv> & Pick<Env, 'ACCESS_TEAM_DOMAIN'|'ACCESS_AUD'|'ACCESS_ALLOWED_EMAIL'>;
    env.ACCESS_TEAM_DOMAIN = 'reader.cloudflareaccess.com'; env.ACCESS_AUD = 'test-audience'; env.ACCESS_ALLOWED_EMAIL = 'owner@example.test';
    try {
      for (const [id,url,status] of [['queued-capture','https://example.test/queued','queued'],['failed-capture','https://example.test/failed','failed'],['published-capture','https://example.test/published','ready']]) {
        await env.DB.prepare('INSERT INTO captures (id, captured_at, submitted_url) VALUES (?, ?, ?)').bind(id, '2026-11-30T00:00:00Z', url).run();
        await env.DB.prepare("INSERT INTO jobs (id, capture_id, stage, status) VALUES (?, ?, 'capture', ?)").bind(`job-${id}`, id, status).run();
      }
      await env.DB.prepare("INSERT INTO articles (id, captured_at) VALUES ('published-article', '2026-11-30T00:00:00Z')").run();
      await env.DB.prepare(`INSERT INTO article_versions (id, article_id, capture_id, revision, title, source_name, source_url, document_json, document_object_key, metadata_json, input_hash)
        VALUES ('published-revision', 'published-article', 'published-capture', 1, 'Published', 'Notes', 'https://example.test/published', '{"blocks":[]}', 'doc/published', '{}', 'hash')`).run();
      await env.DB.prepare("UPDATE articles SET current_version_id = 'published-revision' WHERE id = 'published-article'").run();
      const denied = await app.fetch(new Request('https://reader.test/api/captures/status'), env);
      expect(denied.status).toBe(401);
      const response = await app.fetch(authorizedRequest('https://reader.test/api/captures/status'), env);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([
        { id: 'queued-capture', submittedUrl: 'https://example.test/queued', capturedAt: '2026-11-30T00:00:00Z', status: 'queued' },
        { id: 'failed-capture', submittedUrl: 'https://example.test/failed', capturedAt: '2026-11-30T00:00:00Z', status: 'failed' },
      ]);
    } finally { env.DB.close(); }
  });
});
