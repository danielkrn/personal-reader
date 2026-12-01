import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/index.ts';
import localApp from '../../src/api/local.ts';
import { createCaptureHandler } from '../../src/processor/capture.ts';
import { createHttpProcessorClient } from '../../src/processor/main.ts';
import { baseEnv } from '../api/sqlite-d1.ts';
import { authorizedRequest } from '../api/helpers.ts';
import type { SourceCapture } from '../../src/shared/contracts.ts';

const origin = 'http://127.0.0.1:8787';
const host = '127.0.0.1:8787';
const targetUrl = 'https://notes.example/target?revision=stable';
const survivorUrl = 'https://notes.example/survivor?revision=stable';
const start = new Date('2026-12-01T10:00:00.000Z');
const png = new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0]);

describe('permanent article deletion through capture, storage, and the owner API', () => {
  let env: ReturnType<typeof baseEnv> & { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string; ACCESS_ALLOWED_EMAIL: string };
  const ownerApp = createApp();
  const signal = new AbortController().signal;

  beforeEach(() => {
    vi.useFakeTimers(); vi.setSystemTime(start);
    env = Object.assign(baseEnv(), {
      ACCESS_TEAM_DOMAIN: 'reader.cloudflareaccess.com', ACCESS_AUD: 'test-audience', ACCESS_ALLOWED_EMAIL: 'owner@example.test',
      READER_FACT_CHECK_ENABLED: 'true', READER_FACT_CHECK_MODEL: 'synthetic-e2e-model',
    });
  });
  afterEach(() => { env.DB.close(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  const ownerRequest = async (path: string, init: RequestInit = {}, includeOrigin = true) => {
    const url = `https://reader.test${path}`;
    const headers = new Headers(init.headers);
    if (includeOrigin) headers.set('origin', 'https://reader.test');
    const request = authorizedRequest(url, { ...init, headers });
    return ownerApp.fetch(request, env);
  };

  it('removes all target-owned rows and files, preserves a referenced shared image, rejects stale completion, and allows a later fresh save', async () => {
    const localFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const headers = new Headers(request.headers); headers.set('host', host);
      return localApp.fetch(new Request(request, { headers }), env);
    };
    const processor = createHttpProcessorClient(origin, env.PROCESSOR_TOKEN!, localFetch);
    let sharedImageKey = '';
    const syntheticFetch = async (url: string, options: { capturedAt: string }): Promise<SourceCapture> => {
      const isSurvivor = url === survivorUrl;
      const body = isSurvivor ? 'SURVIVOR_NEEDLE remains searchable after deletion.' : 'TARGET_NEEDLE must disappear after deletion.';
      const html = `<html><head><title>${isSurvivor ? 'Survivor story' : 'Target story'}</title></head><body><p>${body}</p></body></html>`;
      return { submittedUrl: url, finalUrl: url, status: 200, contentType: 'text/html', rawBytes: new TextEncoder().encode(html), rawHtml: html,
        text: null, media: [{ id: 'cover', bytes: png, contentType: 'image/png', caption: 'Synthetic cover', alt: 'Synthetic cover', sourceUrl: null }], capturedAt: options.capturedAt };
    };
    const extractSynthetic = (source: SourceCapture) => {
      const isSurvivor = source.submittedUrl === survivorUrl;
      const blocks: import('../../src/shared/document.ts').ArticleBlock[] = [
        { id: isSurvivor ? 'survivor-body' : 'target-body', type: 'paragraph', text: isSurvivor ? 'SURVIVOR_NEEDLE remains searchable after deletion.' : 'TARGET_NEEDLE must disappear after deletion.' },
        { id: isSurvivor ? 'survivor-cover' : 'target-cover', type: 'image', objectKey: 'cover', alt: 'Synthetic cover', caption: 'Synthetic cover' },
      ];
      if (isSurvivor && sharedImageKey) blocks.push({ id: 'shared-cover-reference', type: 'image', objectKey: sharedImageKey, alt: 'Shared synthetic image', caption: 'Shared synthetic image' });
      return { blocks, completeness: 'complete' as const, sourceMetadata: { title: isSurvivor ? 'Survivor story' : 'Target story', author: null, siteName: 'notes.example', publishedAt: null } };
    };
    const captureHandler = createCaptureHandler(processor, { fetchSource: syntheticFetch as typeof import('../../src/processor/fetch.ts').fetchSource, extractDocument: extractSynthetic as typeof import('../../src/processor/extract.ts').extractDocument });

    const saveAndCapture = async (url: string, updateId: number) => {
      const update = { update_id: updateId, message: { message_id: updateId, from: { id: 42 }, chat: { id: 42, type: 'private' }, text: `Read this ${url}` } };
      const accepted = await localApp.fetch(new Request(`${origin}/api/telegram`, {
        method: 'POST', headers: { host, origin, 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET! },
        body: JSON.stringify(update),
      }), env);
      expect(accepted.status).toBe(200);
      const { captureId } = await accepted.json() as { captureId: string };
      const lease = await processor.claim(signal, ['capture']);
      expect(lease?.captureId).toBe(captureId);
      await captureHandler(lease!, signal);
      const published = await env.DB.prepare(`SELECT article_id AS articleId, revision_id AS revisionId, input_hash AS inputHash
        FROM jobs WHERE capture_id = ? AND stage = 'capture'`).bind(captureId).first<{ articleId: string; revisionId: string; inputHash: string }>();
      expect(published?.articleId).toBeTruthy();
      return { captureId, articleId: published!.articleId, revisionId: published!.revisionId, inputHash: published!.inputHash, update };
    };

    const v1 = await saveAndCapture(targetUrl, 920_001);
    const analysisLease = await processor.claim(signal, ['cleanup']);
    expect(analysisLease?.articleId).toBe(v1.articleId);
    expect(await processor.complete(analysisLease!, { revisionId: v1.revisionId!, inputHash: v1.inputHash!, runId: 'synthetic-analysis-v1', result: { synthetic: true }, assessments: [{ kind: 'test-only' }] }, signal)).toBe(true);

    const v2 = await saveAndCapture(targetUrl, 920_002);
    expect(v2.articleId).toBe(v1.articleId);
    expect(v2.revisionId).not.toBe(v1.revisionId);
    const versionsBefore = await env.DB.prepare('SELECT id, capture_id AS captureId FROM article_versions WHERE article_id = ? ORDER BY revision').bind(v1.articleId).all<{ id: string; captureId: string }>();
    expect(versionsBefore.results).toHaveLength(2);
    expect((await env.DB.prepare('SELECT count(*) AS count FROM analysis_runs WHERE revision_id IN (?,?)').bind(v1.revisionId, v2.revisionId).first<{ count: number }>())?.count).toBe(1);
    const receiptsBefore = await env.DB.prepare(`SELECT id, telegram_update_id AS updateId, captured_at AS capturedAt, created_at AS createdAt
      FROM captures WHERE id IN (?,?) ORDER BY telegram_update_id`).bind(...versionsBefore.results.map(row => row.captureId)).all<{ id:string; updateId:number; capturedAt:string; createdAt:string }>();
    expect(receiptsBefore.results).toHaveLength(2);

    const preference = await ownerRequest(`/api/articles/${v1.articleId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ archived: true, bookmarked: true, assessmentsVisible: false, topics: ['deletion-fixture'], manualOrder: 8 }) });
    expect(preference.status).toBe(200);
    expect(await preference.json()).toMatchObject({ archived: true, bookmarked: true, assessmentsVisible: false, topics: ['deletion-fixture'], manualOrder: 8 });

    const currentVersion = await env.DB.prepare('SELECT document_json FROM article_versions WHERE id = ?').bind(v2.revisionId).first<{ document_json: string }>();
    const currentDocument = JSON.parse(currentVersion!.document_json) as { blocks: { type: string; objectKey?: string }[] };
    sharedImageKey = currentDocument.blocks.find(block => block.type === 'image')!.objectKey!;
    expect(env.files.has(sharedImageKey)).toBe(true);
    const other = await saveAndCapture(survivorUrl, 920_003);
    expect(other.articleId).not.toBe(v1.articleId);
    const survivorVersion = await env.DB.prepare('SELECT document_json FROM article_versions WHERE id = ?').bind(other.revisionId).first<{ document_json: string }>();
    expect(survivorVersion?.document_json).toContain(sharedImageKey);

    const freshCheck = await ownerRequest(`/api/articles/${v1.articleId}/fact-check`, { method: 'POST' });
    expect(freshCheck.status).toBe(202);
    const lateLease = await processor.claim(signal, ['fact_check']);
    expect(lateLease?.articleId).toBe(v1.articleId);
    expect(lateLease?.revisionId).toBe(v2.revisionId);

    const sourceKeys = await env.DB.prepare(`SELECT v.document_object_key AS documentKey, v.raw_html_object_key AS htmlKey, c.raw_object_key AS telegramKey, v.document_json AS documentJson
      FROM article_versions v JOIN captures c ON c.id=v.capture_id WHERE v.article_id=?`).bind(v1.articleId).all<{ documentKey: string; htmlKey: string; telegramKey: string; documentJson: string }>();
    const ownedCaptureIds = versionsBefore.results.map(row => row.captureId);
    const keysByVersion = sourceKeys.results.flatMap(row => {
      const document = JSON.parse(row.documentJson) as typeof currentDocument;
      return [row.documentKey, row.htmlKey, row.telegramKey, ...document.blocks.filter(block => block.type === 'image').map(block => block.objectKey!)];
    });
    const keysBefore = [...new Set(keysByVersion)];
    expect(keysBefore.length).toBeGreaterThanOrEqual(8);
    expect(keysBefore.every(key => env.files.has(key))).toBe(true);

    const noOrigin = await ownerRequest(`/api/articles/${v1.articleId}`, { method: 'DELETE' }, false);
    expect(noOrigin.status).toBe(403);
    const noAuth = await ownerApp.fetch(new Request(`https://reader.test/api/articles/${v1.articleId}`, { method: 'DELETE', headers: { origin: 'https://reader.test' } }), env);
    expect(noAuth.status).toBe(401);
    const wrongOrigin = authorizedRequest(`https://reader.test/api/articles/${v1.articleId}`, { method: 'DELETE', headers: { origin: 'https://attacker.test' } });
    expect((await ownerApp.fetch(wrongOrigin, env)).status).toBe(403);

    vi.advanceTimersByTime(60_000);
    const deleted = await ownerRequest(`/api/articles/${v1.articleId}`, { method: 'DELETE' });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ ok: true });
    await expect(processor.complete(lateLease!, { revisionId: v2.revisionId!, inputHash: lateLease!.inputHash!, runId: 'late-deleted-run', result: { mustNotPublish: true } }, signal))
      .rejects.toMatchObject({ status: 409, errorCode: 'lease_lost' });

    expect((await ownerRequest(`/api/articles/${v1.articleId}`)).status).toBe(404);
    for (const kind of ['raw','document','telegram']) expect((await ownerRequest(`/api/articles/${v1.articleId}/source/${kind}`)).status).toBe(404);
    expect((await ownerRequest(`/api/articles/${v1.articleId}/images/cover`)).status).toBe(404);
    expect((await ownerRequest(`/api/captures/${ownedCaptureIds[0]}/source-archive`)).status).toBe(404);
    expect((await ownerRequest(`/api/articles?q=TARGET_NEEDLE`)).status).toBe(200);
    expect(await (await ownerRequest(`/api/articles?q=TARGET_NEEDLE`)).json()).toEqual([]);
    expect(await (await ownerRequest(`/api/articles?q=SURVIVOR_NEEDLE`)).json()).toMatchObject([{ id: other.articleId }]);
    for (const table of ['article_versions','analysis_runs','jobs'] as const) {
      const query = table === 'analysis_runs' ? `SELECT count(*) AS count FROM analysis_runs WHERE revision_id IN (?,?)` : `SELECT count(*) AS count FROM ${table} WHERE article_id=?`;
      const values = table === 'analysis_runs' ? [v1.revisionId,v2.revisionId] : [v1.articleId];
      expect((await env.DB.prepare(query).bind(...values).first<{count:number}>())?.count, `${table} rows for deleted article`).toBe(0);
    }
    const receiptsAfter = await env.DB.prepare(`SELECT id, telegram_update_id AS updateId, telegram_message_id AS messageId, submitted_url AS submittedUrl,
      captured_at AS capturedAt, created_at AS createdAt, raw_object_key AS rawObjectKey, forwarded_text AS forwardedText,
      media_json AS mediaJson, raw_update_json AS rawUpdateJson, source_archive_object_key AS archiveObjectKey
      FROM captures WHERE id IN (?,?) ORDER BY telegram_update_id`).bind(...ownedCaptureIds).all<{id:string;updateId:number;messageId:number|null;submittedUrl:string|null;capturedAt:string;createdAt:string;rawObjectKey:string|null;forwardedText:string|null;mediaJson:string;rawUpdateJson:string;archiveObjectKey:string|null}>();
    expect(receiptsAfter.results).toHaveLength(2);
    expect(receiptsAfter.results.map(({id,updateId,capturedAt,createdAt}) => ({id,updateId,capturedAt,createdAt}))).toEqual(receiptsBefore.results);
    expect(receiptsAfter.results).toEqual(expect.arrayContaining([expect.objectContaining({messageId:null,submittedUrl:null,rawObjectKey:null,forwardedText:null,mediaJson:'[]',rawUpdateJson:'{}',archiveObjectKey:null})]));
    expect(receiptsAfter.results.every(row => row.messageId === null && row.submittedUrl === null && row.rawObjectKey === null && row.forwardedText === null && row.mediaJson === '[]' && row.rawUpdateJson === '{}' && row.archiveObjectKey === null)).toBe(true);
    expect((await env.DB.prepare('SELECT count(*) AS count FROM articles WHERE id=?').bind(v1.articleId).first<{count:number}>())?.count).toBe(0);
    expect((await env.DB.prepare('SELECT count(*) AS count FROM article_deletions WHERE article_id=? AND state=\'complete\'').bind(v1.articleId).first<{count:number}>())?.count).toBe(1);
    for (const key of keysBefore) if (key !== sharedImageKey) expect(env.files.has(key), `deleted R2 object ${key}`).toBe(false);
    expect(env.files.has(sharedImageKey)).toBe(true);
    for (const key of env.files.keys()) {
      expect(key.startsWith(`articles/${v1.articleId}/`) && key !== sharedImageKey, `no target revision objects remain: ${key}`).toBe(false);
      expect(ownedCaptureIds.some(id => key.startsWith(`captures/${id}/`)), `no target capture objects remain: ${key}`).toBe(false);
    }
    expect((await ownerRequest(`/api/articles/${other.articleId}/images/cover`)).status).toBe(200);
    expect((await ownerRequest(`/api/articles/${other.articleId}`)).status).toBe(200);

    const articleCountBeforeDuplicate = (await env.DB.prepare('SELECT count(*) AS count FROM articles').first<{count:number}>())?.count;
    const jobCountBeforeDuplicate = (await env.DB.prepare('SELECT count(*) AS count FROM jobs').first<{count:number}>())?.count;
    const duplicate = await localApp.fetch(new Request(`${origin}/api/telegram`, { method: 'POST', headers: { host, origin, 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET! }, body: JSON.stringify(v1.update) }), env);
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ ok: true, duplicate: true, captureId: v1.captureId });
    expect((await env.DB.prepare('SELECT count(*) AS count FROM articles').first<{count:number}>())?.count).toBe(articleCountBeforeDuplicate);
    expect((await env.DB.prepare('SELECT count(*) AS count FROM jobs').first<{count:number}>())?.count).toBe(jobCountBeforeDuplicate);

    vi.advanceTimersByTime(1);
    const fresh = await saveAndCapture(targetUrl, 920_004);
    expect(fresh.articleId).toBe(v1.articleId);
    expect((await ownerRequest(`/api/articles/${v1.articleId}`)).status).toBe(200);
  });
});
