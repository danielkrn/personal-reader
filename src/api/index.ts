import type { Env } from '../shared/contracts.ts';
import { accessResponse } from './access.ts';
import { getArticle, listArticles, moveArticle, patchArticle } from './articles.ts';
import { receiveTelegram } from './telegram.ts';
import { handleProcessorRoute, requestCleanup, requestFactCheck } from './jobs.ts';
import { readArticleImage, readSourceObject, readCaptureArchive } from './source.ts';
import { createCategory, deleteCategory, getCategory, listCategories, patchCategory } from './categories.ts';
import { getCaptureStatus, listUnpublishedCaptures, submitCapture } from './captures.ts';
import { readDiagnostics } from './diagnostics.ts';
import { deleteArticle } from './article-deletion.ts';

const jsonError = (error: string, status: number) => Response.json({ error }, { status });

export type RequestAuthorizer = (request: Request, env: Env) => Promise<Response | null>;

export function createApp(authorize: RequestAuthorizer = accessResponse) {
  return {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/telegram' && request.method === 'POST') return receiveTelegram(request, env);
    if (url.pathname.startsWith('/api/processor/')) return handleProcessorRoute(request, env, url.pathname);
    const denial = await authorize(request, env);
    if (denial) return denial;
    if (url.pathname === '/api/articles' && request.method === 'GET') {
      const includeArchived = url.searchParams.get('includeArchived') === 'true';
      return Response.json(await listArticles(env.DB, includeArchived, url.searchParams.get('q') ?? ''), { headers: { 'cache-control': 'private, no-store' } });
    }
    if ((url.pathname === '/api/articles' || url.pathname === '/api/captures') && request.method === 'POST') {
      if (request.headers.get('origin') !== url.origin) return jsonError('Same-origin request required', 403);
      return submitCapture(request, env);
    }
    if (url.pathname === '/api/captures/status' && request.method === 'GET') return Response.json(await listUnpublishedCaptures(env.DB), { headers: { 'cache-control': 'private, no-store' } });
    const captureMatch = url.pathname.match(/^\/api\/captures\/([A-Za-z0-9_-]+)$/);
    if (captureMatch && request.method === 'GET') {
      const capture = await getCaptureStatus(env.DB, captureMatch[1]);
      return capture ? Response.json(capture, { headers: { 'cache-control': 'private, no-store' } }) : jsonError('Capture not found', 404);
    }
    if (url.pathname === '/api/diagnostics' && request.method === 'GET') return readDiagnostics(env, url);
    if (url.pathname === '/api/diagnostics/export' && request.method === 'GET') return readDiagnostics(env, url, true);
    const archiveMatch = url.pathname.match(/^\/api\/captures\/([A-Za-z0-9_-]+)\/source-archive$/);
    if (archiveMatch && request.method === 'GET') return readCaptureArchive(env, archiveMatch[1]);
    const archiveAssetMatch = url.pathname.match(/^\/api\/captures\/([A-Za-z0-9_-]+)\/source-archive\/(telegram|raw|document|image\/([A-Za-z0-9_-]+))$/);
    if(archiveAssetMatch&&request.method==='GET')return readCaptureArchive(env,archiveAssetMatch[1],archiveAssetMatch[3]?`image/${archiveAssetMatch[3]}`:archiveAssetMatch[2] as 'telegram'|'raw'|'document');
    if (url.pathname === '/api/categories' && request.method === 'GET') return Response.json(await listCategories(env.DB), { headers: { 'cache-control': 'private, no-store' } });
    const categoryMatch = url.pathname.match(/^\/api\/categories\/([A-Za-z0-9_-]+)$/);
    if (categoryMatch && request.method === 'GET') {
      const category = await getCategory(env.DB, categoryMatch[1]);
      return category ? Response.json(category, { headers: { 'cache-control': 'private, no-store' } }) : jsonError('Category not found', 404);
    }
    if (categoryMatch && request.method === 'DELETE') {
      if (request.headers.get('origin') !== url.origin) return jsonError('Same-origin request required', 403);
      return await deleteCategory(env.DB, categoryMatch[1]) ? new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } }) : jsonError('Category not found', 404);
    }
    if (categoryMatch && request.method === 'PATCH') {
      if (request.headers.get('origin') !== url.origin) return jsonError('Same-origin request required', 403);
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return jsonError('Expected application/json', 415);
      let payload: unknown; try { payload = await request.json(); } catch { return jsonError('Invalid JSON', 400); }
      const category = await patchCategory(env.DB, categoryMatch[1], payload);
      if (category === 'invalid') return jsonError('Expected only name: a nonempty single-line category name up to 80 characters', 400);
      if (category === 'conflict') return jsonError('Category name already exists', 409);
      return category ? Response.json(category, { headers: { 'cache-control': 'private, no-store' } }) : jsonError('Category not found', 404);
    }
    const factCheckMatch = url.pathname.match(/^\/api\/articles\/([A-Za-z0-9_-]+)\/fact-check$/);
    if (factCheckMatch && request.method === 'POST') {
      if (request.headers.get('origin') !== url.origin) return jsonError('Same-origin request required', 403);
      const result = await requestFactCheck(env, factCheckMatch[1]);
      if (result === 'disabled') return jsonError('Fact checking is not enabled for this installation', 503);
      if (result === 'missing') return jsonError('Article revision is unavailable', 404);
      return Response.json({ ok: true, status: result }, { status: result === 'queued' ? 202 : 200, headers: { 'cache-control': 'no-store' } });
    }
    const cleanupMatch = url.pathname.match(/^\/api\/articles\/([A-Za-z0-9_-]+)\/cleanup$/);
    if (cleanupMatch && request.method === 'POST') {
      if (request.headers.get('origin') !== url.origin) return jsonError('Same-origin request required', 403);
      const result = await requestCleanup(env, cleanupMatch[1]);
      if (result === 'missing') return jsonError('Article revision is unavailable', 404);
      if (result === 'deleting') return jsonError('Article deletion is in progress', 409);
      return Response.json({ ok: true, status: result }, { status: result === 'queued' ? 202 : 200, headers: { 'cache-control': 'no-store' } });
    }
    if (url.pathname === '/api/categories' && request.method === 'POST') {
      if (request.headers.get('origin') !== url.origin) return jsonError('Same-origin request required', 403);
      if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return jsonError('Expected application/json', 415);
      let payload: unknown; try { payload = await request.json(); } catch { return jsonError('Invalid JSON', 400); }
      const category = await createCategory(env.DB, payload && typeof payload === 'object' ? (payload as { name?: unknown }).name : null);
      return category ? Response.json(category, { status: 201 }) : jsonError('Invalid category name', 400);
    }
    const match = url.pathname.match(/^\/api\/articles\/([A-Za-z0-9_-]+)$/);
    const moveMatch = url.pathname.match(/^\/api\/articles\/([A-Za-z0-9_-]+)\/move$/);
    if (moveMatch && request.method === 'POST') {
      if (request.headers.get('origin') !== url.origin) return jsonError('Same-origin request required', 403);
      if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return jsonError('Expected application/json', 415);
      let payload: unknown; try { payload = await request.json(); } catch { return jsonError('Invalid JSON', 400); }
      const input = payload && typeof payload === 'object' ? payload as { direction?: unknown; neighborId?: unknown } : null;
      const moved = await moveArticle(env.DB, moveMatch[1], input?.neighborId, input?.direction);
      if (moved === 'invalid') return jsonError('Expected direction up or down and a different neighbor ID', 400);
      return moved ? Response.json({ ok: true }) : jsonError('Article not found', 404);
    }
    if (match && request.method === 'GET') {
      const article = await getArticle(env.DB, match[1], env.READER_FACT_CHECK_ENABLED === 'true' && !!env.READER_FACT_CHECK_MODEL);
      return article ? Response.json(article, { headers: { 'cache-control': 'private, no-store' } }) : jsonError('Article not found', 404);
    }
    if (match && request.method === 'DELETE') {
      if (request.headers.get('origin') !== url.origin) return jsonError('Same-origin request required', 403);
      try { return await deleteArticle(env, match[1]); }
      catch { return jsonError('Article deletion is incomplete; retry to finish cleanup', 503); }
    }
    const sourceMatch = url.pathname.match(/^\/api\/articles\/([A-Za-z0-9_-]+)\/source\/(raw|document|telegram)$/);
    if (sourceMatch && request.method === 'GET') {
      const current = await env.DB.prepare('SELECT current_version_id FROM articles WHERE id = ?').bind(sourceMatch[1]).first<{ current_version_id: string | null }>();
      return current?.current_version_id ? readSourceObject(env, current.current_version_id, sourceMatch[2] as 'raw' | 'document' | 'telegram') : jsonError('Article not found', 404);
    }
    const imageMatch = url.pathname.match(/^\/api\/articles\/([A-Za-z0-9_-]+)\/images\/([A-Za-z0-9_-]+)$/);
    if (imageMatch && request.method === 'GET') {
      const current = await env.DB.prepare('SELECT current_version_id FROM articles WHERE id = ?').bind(imageMatch[1]).first<{ current_version_id: string | null }>();
      return current?.current_version_id ? readArticleImage(env, current.current_version_id, imageMatch[2]) : jsonError('Article not found', 404);
    }
    if (match && request.method === 'PATCH') {
      if (request.headers.get('origin') !== url.origin) return jsonError('Same-origin request required', 403);
      if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return jsonError('Expected application/json', 415);
      let payload: unknown;
      try { payload = await request.json(); } catch { return jsonError('Invalid JSON', 400); }
      const article = await patchArticle(env.DB, match[1], payload, env.READER_FACT_CHECK_ENABLED === 'true' && !!env.READER_FACT_CHECK_MODEL);
      if (article === 'invalid') return jsonError('Only article preferences may be changed', 400);
      return article ? Response.json(article, { headers: { 'cache-control': 'private, no-store' } }) : jsonError('Article not found', 404);
    }
    if (url.pathname.startsWith('/api/')) return jsonError('Not found', 404);
    return env.ASSETS.fetch(request);
  },
  };
}

const app = createApp();
export default app;
