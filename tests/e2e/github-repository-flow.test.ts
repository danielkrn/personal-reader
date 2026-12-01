import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import localApp from '../../src/api/local.ts';
import { createCaptureHandler } from '../../src/processor/capture.ts';
import { buildArticleInput } from '../../src/processor/context.ts';
import { createHttpProcessorClient } from '../../src/processor/main.ts';
import { fetchSource } from '../../src/processor/fetch.ts';
import type { ArticleDocument } from '../../src/shared/document.ts';
import { baseEnv } from '../api/sqlite-d1.ts';

const origin = 'http://127.0.0.1:8787';
const host = '127.0.0.1:8787';
const signal = new AbortController().signal;
const submittedUrl = 'https://github.com/acme/visualize?utm_source=reader#readme';
const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2cAAAAASUVORK5CYII=', 'base64'));

const html = `<!doctype html><html><head><title>acme / visualize: charts for local data</title>
<meta name="description" content="Visualize turns local CSV files into clear, shareable charts.">
<meta name="author" content="Mira Chen"></head><body>
<nav>Code Issues Pull requests Actions Projects Wiki Security Insights</nav>
<aside>Watch 1.2k Star 8.4k Fork 900 Settings</aside>
<main><h1>visualize</h1><p>Visualize turns local CSV files into clear, shareable charts.</p>
<table><tr><th>Files</th><th>Last commit</th></tr><tr><td>src/</td><td>2 days ago</td></tr></table>
<article class="markdown-body"><h1>Visualize</h1>
<p>Visualize turns local CSV files into clear, shareable charts.</p>
<p>It helps researchers compare measurements and explain patterns without uploading private data.</p>
<figure><img src="https://github.com/acme/visualize/raw/main/docs/chart-preview.png" alt="A chart comparing weekly measurements" width="900" height="500"><figcaption>Example chart from a local dataset</figcaption></figure>
<p>Install with <code>npm install @acme/visualize</code> and configure the output directory in visualize.config.json.</p>
<p>Sponsored: try Mira's hosting with code CHARTS for 20% off.</p>
<p><img src="https://github.com/acme/visualize/raw/main/docs/partner-badge.png" alt="Sponsored partner badge" width="88" height="31"></p>
</article></main></body></html>`;

describe('GitHub repository capture and overview projection', () => {
  let env: ReturnType<typeof baseEnv>;
  beforeEach(() => { env = baseEnv(); });
  afterEach(() => { env.DB.close(); });

  it('preserves the submitted source and uses only repository description/README evidence and relevant README images', async () => {
    const fetchLocal: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set('host', host);
      return localApp.fetch(new Request(request, { headers }), env);
    };
    const client = createHttpProcessorClient(origin, env.PROCESSOR_TOKEN!, fetchLocal);
    const update = { update_id: 731_920_101, message: { message_id: 101, from: { id: 42 }, chat: { id: 42, type: 'private' }, text: submittedUrl } };
    const received = await localApp.fetch(new Request(`${origin}/api/telegram`, {
      method: 'POST', headers: { host, 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET! },
      body: JSON.stringify(update),
    }), env);
    expect(received.status).toBe(200);

    const requested: string[] = [];
    const captureLease = await client.claim(signal, ['capture']);
    expect(captureLease?.stage).toBe('capture');
    const capture = createCaptureHandler(client, {
      fetchSource: (url, options) => fetchSource(url, {
        capturedAt: options?.capturedAt,
        signal: options?.signal,
        resolve: async () => [{ address: '93.184.216.34', family: 4 }],
        request: async (target) => {
          requested.push(target.href);
          if (target.hostname === 'github.com' && target.pathname.includes('/chart-preview.png')) {
            return { status: 200, headers: { 'content-type': 'image/png' }, bytes: png };
          }
          if (target.hostname === 'github.com' && target.pathname.includes('/partner-badge.png')) {
            return { status: 200, headers: { 'content-type': 'image/png' }, bytes: png };
          }
          return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, bytes: new TextEncoder().encode(html) };
        },
      }),
    });
    await capture(captureLease!, signal);

    const captureRow = await env.DB.prepare('SELECT id, submitted_url, raw_object_key FROM captures WHERE telegram_update_id = ?')
      .bind(update.update_id).first<{ id: string; submitted_url: string; raw_object_key: string }>();
    expect(captureRow?.submitted_url).toBe(submittedUrl);
    const articleRow = await env.DB.prepare('SELECT article_id AS id, revision_id AS revisionId FROM jobs WHERE capture_id = ? AND stage = \'capture\'')
      .bind(captureRow!.id).first<{ id: string; revisionId: string }>();
    expect(articleRow?.id).toBeTruthy();

    const detailResponse = await localApp.fetch(new Request(`${origin}/api/articles/${articleRow!.id}`, { headers: { host } }), env);
    expect(detailResponse.status).toBe(200);
    const detail = await detailResponse.json() as { title: string; sourceName: string; author: string | null; originalUrl: string; currentVersionId: string; document: ArticleDocument; cleanup: { repositoryOverview?: { text: string; sourceBlockIds: string[]; imageBlockIds: string[] } } | null };
    expect(detail).toMatchObject({ title: 'acme/visualize', sourceName: 'GitHub', author: 'acme', originalUrl: submittedUrl });
    expect(detail.document.captureKind).toBe('fetched_link');
    expect(detail.document.repository).toMatchObject({ kind: 'github', name: 'acme/visualize', url: 'https://github.com/acme/visualize' });
    const repository = detail.document.repository!;
    const blocks = new Map(detail.document.blocks.map((block) => [block.id, block]));
    const selectedText = repository.fallbackBlockIds.map((id) => JSON.stringify(blocks.get(id))).join('\n');
    expect(selectedText).toContain('clear, shareable charts');
    expect(selectedText).not.toMatch(/Sponsored:|npm install|configure the output/i);
    expect(repository.imageBlockIds).toHaveLength(1);
    const selectedImage = blocks.get(repository.imageBlockIds[0]);
    expect(selectedImage?.type).toBe('image');
    expect(selectedImage?.type === 'image' ? selectedImage.alt : '').toContain('comparing weekly measurements');
    expect(detail.document.blocks.some((block) => block.type !== 'image' && /Sponsored:|npm install|configure the output/i.test(block.type === 'list' ? block.items.join(' ') : block.text))).toBe(true);
    expect(requested.some((url) => url.includes('partner-badge.png'))).toBe(false);

    const rawResponse = await localApp.fetch(new Request(`${origin}/api/articles/${articleRow!.id}/source/raw`, { headers: { host } }), env);
    expect(new Uint8Array(await rawResponse.arrayBuffer())).toEqual(new TextEncoder().encode(html));
    const documentResponse = await localApp.fetch(new Request(`${origin}/api/articles/${articleRow!.id}/source/document`, { headers: { host } }), env);
    const archivedDocument = await documentResponse.json() as ArticleDocument;
    expect(archivedDocument.blocks).toEqual(detail.document.blocks);
    const versionKeys = await env.DB.prepare('SELECT raw_html_object_key AS rawHtmlKey FROM article_versions WHERE id = ?')
      .bind(detail.currentVersionId).first<{ rawHtmlKey: string }>();
    const sourceObject = await env.ARTICLE_FILES.get(versionKeys!.rawHtmlKey);
    expect(sourceObject).toBeTruthy();
    expect(new Uint8Array(await new Response(sourceObject!.body).arrayBuffer())).toEqual(new TextEncoder().encode(html));
    const imageKey = selectedImage?.type === 'image' ? selectedImage.objectKey : '';
    expect(imageKey).toMatch(/^articles\/.+\/revisions\/.+\/attempt-\d+\/[a-f0-9]{64}\/images\//);
    const storedAssetId = imageKey.split('/').at(-1);
    const servedImage = await localApp.fetch(new Request(`${origin}/api/articles/${articleRow!.id}/images/${storedAssetId}`, { headers: { host } }), env);
    expect(servedImage.status, `${repository.imageBlockIds[0]} -> ${imageKey}`).toBe(200);
    expect(new Uint8Array(await servedImage.arrayBuffer())).toEqual(png);
    const imageObject = await env.ARTICLE_FILES.get(imageKey);
    expect(imageObject).toBeTruthy();
    expect(new Uint8Array(await new Response(imageObject!.body).arrayBuffer())).toEqual(png);

    const cleanupLease = await client.claim(signal, ['cleanup']);
    expect(cleanupLease?.stage).toBe('cleanup');
    expect(cleanupLease?.policySnapshot?.promptVersion).toBe('cleanup-v4');
    const leased = await client.readArticle!(cleanupLease!, signal);
    const input = buildArticleInput(cleanupLease!, JSON.parse(leased.documentJson) as ArticleDocument, cleanupLease!.policySnapshot!, {
      title: leased.title, generatedTitle: leased.generatedTitle, sourceName: leased.sourceName,
      author: leased.author, publishedAt: leased.publishedAt, sourceUrl: leased.sourceUrl,
    });
    expect(input.document.blocks.map((block) => block.id)).toEqual(expect.arrayContaining(repository.evidenceBlockIds));
    expect(input.document.blocks.map((block) => block.id)).toEqual(expect.arrayContaining(repository.imageBlockIds));
    expect(input.document.blocks.filter((block) => /Sponsored:|npm install|configure the output/i.test(JSON.stringify(block)))).toEqual([]);
    const beforePublication = await client.readArticle!(cleanupLease!, signal);
    const activeCleanup = await env.DB.prepare('SELECT status, lease_token AS token, lease_expires_at AS expires, revision_id AS revisionId, input_hash AS inputHash, stage FROM jobs WHERE id = ?')
      .bind(cleanupLease!.id).first<{ status: string; token: string; expires: string; revisionId: string; inputHash: string; stage: string }>();
    expect(activeCleanup).toMatchObject({ status: 'processing', token: cleanupLease!.leaseToken, revisionId: cleanupLease!.revisionId, inputHash: cleanupLease!.inputHash, stage: 'cleanup' });
    expect(Date.parse(activeCleanup!.expires)).toBeGreaterThan(Date.now());
    const activeCurrentVersion = await env.DB.prepare('SELECT current_version_id AS id FROM articles WHERE id = ?')
      .bind(cleanupLease!.articleId).first<{ id: string }>();
    expect(activeCurrentVersion?.id).toBe(cleanupLease!.revisionId);
    const overview = { text: 'Visualize turns local CSV files into clear charts and helps researchers compare measurements while keeping private data local.', sourceBlockIds: repository.evidenceBlockIds.slice(0, 2), imageBlockIds: repository.imageBlockIds };
    const completion = { revisionId: cleanupLease!.revisionId!, inputHash: cleanupLease!.inputHash!, runId: 'repository-overview-v4-e2e',
      result: { readerTitle: null, repositoryOverview: overview, decisions: [], categorySuggestions: [], topicSuggestions: [], retainedReasons: [] }, assessments: [],
      provenance: { promptVersion: 'cleanup-v4', model: 'synthetic-e2e' } };
    let completionAccepted = false;
    let completionError = '';
    try { completionAccepted = await client.complete(cleanupLease!, completion, signal); }
    catch (error) { completionError = error instanceof Error ? `${error.name}:${error.message}` : String(error); }
    expect(completionAccepted, completionError).toBe(true);
    let lateLegacyRejected = false;
    try { await client.complete(cleanupLease!, { ...completion, runId: 'late-legacy-result', result: { readerTitle: 'Legacy title', decisions: [], categorySuggestions: [], topicSuggestions: [] }, provenance: { promptVersion: 'cleanup-v3' } }, signal); }
    catch (error) { lateLegacyRejected = error instanceof Error && error.message === 'lease_lost'; }
    expect(lateLegacyRejected).toBe(true);
    const publishedResponse = await localApp.fetch(new Request(`${origin}/api/articles/${articleRow!.id}`, { headers: { host } }), env);
    const published = await publishedResponse.json() as typeof detail;
    expect(published.cleanup?.repositoryOverview).toEqual(overview);
    expect(published.document).toEqual(detail.document);
    expect(beforePublication.documentJson).toBe(leased.documentJson);
  });
});
