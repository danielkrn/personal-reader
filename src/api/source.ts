import type { ArticleDocument, Env } from '../shared/contracts.ts';
import { isRepositoryDocument } from '../shared/repository.ts';
import { imageSignature } from '../shared/images.ts';
import { CLEANUP_PROMPT_HASH, CLEANUP_PROMPT_VERSION, READER_POLICY_VERSION } from '../shared/reader-policy.ts';

type Payload = { leaseToken?: unknown; rawUpdateJson?: unknown; rawHtmlBase64?: unknown; sourceContentType?: unknown; rawSourceUrl?: unknown; document?: unknown; finalUrl?: unknown; canonicalUrl?: unknown; sourceName?: unknown; title?: unknown; author?: unknown; publishedAt?: unknown; generatedTitle?: unknown; media?: unknown };
type MediaAsset = { id: string; base64: string; contentType: string; caption: string | null; alt: string | null; sourceUrl: string | null };
const jsonError = (error: string, status: number) => Response.json({ error }, { status });
const enc = new TextEncoder();
async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
async function hashBytes(value: Uint8Array): Promise<string> {
  const bytes = value.slice();
  const digest = await crypto.subtle.digest('SHA-256', bytes.buffer as ArrayBuffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
function decode64(input: string): Uint8Array { const binary = atob(input); return Uint8Array.from(binary, (char) => char.charCodeAt(0)); }
function validDocument(value: unknown): value is ArticleDocument {
  return !!value && typeof value === 'object' && Array.isArray((value as ArticleDocument).blocks) &&
    (!Object.hasOwn(value, 'repository') || isRepositoryDocument(value as ArticleDocument)) &&
    (value as ArticleDocument).blocks.every((block) => {
      if (!block || typeof block !== 'object' || typeof block.id !== 'string' || !['paragraph','heading','list','quote','code','image'].includes(block.type)) return false;
      if (block.type !== 'list') return true;
      const integer = (number: unknown) => Number.isSafeInteger(number) && Number(number) >= -1_000_000 && Number(number) <= 1_000_000;
      return typeof block.ordered === 'boolean' && Array.isArray(block.items) && block.items.every((item) => typeof item === 'string') &&
        (block.start === undefined || block.ordered && integer(block.start)) &&
        (block.continuation === undefined || typeof block.continuation === 'boolean') &&
        (block.itemValues === undefined || block.ordered && Array.isArray(block.itemValues) && block.itemValues.length === block.items.length && block.itemValues.every((item) => item === null || integer(item)));
    });
}
const imageTypes = new Set(['image/jpeg','image/png','image/gif','image/webp','image/avif']);
function validMedia(value: unknown): value is MediaAsset[] {
  return Array.isArray(value) && value.length <= 30 && value.reduce((total, item) => total + (typeof item?.base64 === 'string' ? item.base64.length : 0), 0) <= 28 * 1024 * 1024 && value.every((item) => !!item && typeof item === 'object' &&
    typeof item.id === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(item.id) && typeof item.base64 === 'string' &&
    item.base64.length <= 14 * 1024 * 1024 &&
    imageTypes.has(item.contentType) && (item.caption === null || typeof item.caption === 'string') &&
    (item.alt === null || typeof item.alt === 'string') && (item.sourceUrl === null || typeof item.sourceUrl === 'string'));
}
function inferTitle(document: ArticleDocument, finalUrl: string | null): { title: string; generated: boolean } {
  const sourceTitle = document.sourceMetadata?.title;
  if (sourceTitle?.trim()) return { title: sourceTitle.trim(), generated: false };
  const firstBlock = document.blocks.find((block) => ['paragraph','quote','code'].includes(block.type) && 'text' in block);
  const first = firstBlock && 'text' in firstBlock ? firstBlock.text : undefined;
  if (first) return { title: first.trim().replace(/\s+/g, ' ').slice(0, 90) || 'Saved post', generated: true };
  try { return { title: new URL(finalUrl ?? '').hostname, generated: true }; } catch { return { title: 'Saved post', generated: true }; }
}
function samePositionBlock(previous: ArticleDocument, next: ArticleDocument, blockId: string): boolean {
  const left = previous.blocks.find((block) => block.id === blockId);
  const right = next.blocks.find((block) => block.id === blockId);
  if (!left || !right || left.type !== right.type) return false;
  if (left.type === 'image' && right.type === 'image') {
    return JSON.stringify([left.id,left.alt,left.caption,left.sourceUrl,left.width,left.height]) === JSON.stringify([right.id,right.alt,right.caption,right.sourceUrl,right.width,right.height]);
  }
  return JSON.stringify(left) === JSON.stringify(right);
}

export async function publishSource(env: Env, jobId: string, payload: Payload, now = new Date(), clock?: () => Date): Promise<'ok' | 'invalid' | 'stale' | 'unavailable' | 'source_storage_limit'> {
  if (typeof payload.leaseToken !== 'string' || payload.leaseToken.length < 20 || !validDocument(payload.document) || typeof payload.rawUpdateJson !== 'string' || payload.rawUpdateJson.length > 2 * 1024 * 1024) return 'invalid';
  if (payload.finalUrl !== null && payload.finalUrl !== undefined && typeof payload.finalUrl !== 'string') return 'invalid';
  if (payload.canonicalUrl !== null && payload.canonicalUrl !== undefined && typeof payload.canonicalUrl !== 'string') return 'invalid';
  if (payload.rawHtmlBase64 !== null && payload.rawHtmlBase64 !== undefined && typeof payload.rawHtmlBase64 !== 'string') return 'invalid';
  const sourceContentType = payload.sourceContentType === undefined || payload.sourceContentType === null ? 'text/html' : payload.sourceContentType;
  if (typeof sourceContentType !== 'string' || sourceContentType.length > 120 || !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(sourceContentType)) return 'invalid';
  let rawSourceUrl: string | null = null;
  if (payload.rawSourceUrl !== null && payload.rawSourceUrl !== undefined) {
    if (typeof payload.rawSourceUrl !== 'string' || payload.rawSourceUrl.length > 2048) return 'invalid';
    try { const parsed = new URL(payload.rawSourceUrl); if (!['http:','https:'].includes(parsed.protocol) || parsed.username || parsed.password) return 'invalid'; rawSourceUrl = parsed.href; } catch { return 'invalid'; }
  }
  if (payload.media !== undefined && !validMedia(payload.media)) return 'invalid';
  if (!env.ARTICLE_FILES) return 'unavailable';
  const leaseTime = now.toISOString();
  const lease = await env.DB.prepare(`SELECT j.capture_id AS captureId, j.status AS status, j.attempt AS attempt, j.lease_token AS leaseToken, j.lease_expires_at AS leaseExpiresAt,
      j.input_hash AS jobInputHash, j.error_code AS errorCode, c.source_archive_object_key AS archiveKey,
      c.submitted_url AS submittedUrl, c.captured_at AS capturedAt FROM jobs j JOIN captures c ON c.id = j.capture_id
    WHERE j.id = ? AND j.stage = 'capture'`).bind(jobId).first<{ captureId: string; status: string; attempt: number; leaseToken: string | null; leaseExpiresAt: string | null; jobInputHash: string|null; errorCode:string|null; archiveKey:string|null; submittedUrl: string | null; capturedAt: string }>();
  if (!lease?.captureId) return 'stale';
  const captureId = lease.captureId;
  const document = payload.document;
  if (document.repository && (typeof payload.finalUrl !== 'string' || !isRepositoryDocument(document, lease.submittedUrl, payload.finalUrl))) return 'invalid';
  let articleId = document.captureKind === 'fetched_link' && lease.submittedUrl ? `article-${await hash(lease.submittedUrl)}` : `article-${captureId}`;
  let revisionId = `version-${captureId}`;
  let expectedCurrentVersionId: string | null = null;
  let positionMigration: { original: string; value: string } | null = null;
  const mediaAssets = (payload.media as MediaAsset[] | undefined) ?? [];
  const finalUrl = typeof payload.finalUrl === 'string' ? payload.finalUrl : null;
  let canonicalUrl = typeof payload.canonicalUrl === 'string' ? payload.canonicalUrl : null;
  if (canonicalUrl) { try { const parsed = new URL(canonicalUrl); if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return 'invalid'; canonicalUrl = parsed.href; } catch { return 'invalid'; } }
  const title = inferTitle(document, finalUrl);
  let fallbackSourceName = 'Telegram';
  const isLinkedCapture = ['fetched_link', 'supplied_fallback', 'blocked_link'].includes(document.captureKind ?? '');
  try { if (isLinkedCapture && lease.submittedUrl) fallbackSourceName = new URL(lease.submittedUrl).hostname; } catch { /* retain generic attribution */ }
  const sourceName = typeof payload.sourceName === 'string' && payload.sourceName.trim() ? payload.sourceName.trim().slice(0, 160) : fallbackSourceName;
  const author = typeof payload.author === 'string' && payload.author.trim() ? payload.author.trim().slice(0, 200) : document.sourceMetadata?.author ?? null;
  const publishedAt = typeof payload.publishedAt === 'string' ? payload.publishedAt : document.sourceMetadata?.publishedAt ?? null;
  if (typeof payload.rawHtmlBase64 === 'string' && payload.rawHtmlBase64.length > 7 * 1024 * 1024) return 'invalid';
  let rawBytes: Uint8Array;
  try { rawBytes = typeof payload.rawHtmlBase64 === 'string' ? decode64(payload.rawHtmlBase64) : new Uint8Array(); } catch { return 'invalid'; }
  if (rawBytes.byteLength > 5 * 1024 * 1024) return 'invalid';
  let rawUpdate: unknown;
  try { rawUpdate = JSON.parse(payload.rawUpdateJson); } catch { return 'invalid'; }
  const capturedArchive = JSON.stringify({ rawUpdate, submittedUrl: lease.submittedUrl, capturedAt: lease.capturedAt, sourceCapture: { finalUrl, contentType: sourceContentType, ...(rawSourceUrl ? { fetchUrl: rawSourceUrl } : {}) } });
  const decodedMedia: { metadata: MediaAsset; bytes: Uint8Array; digest: string }[] = [];
  try {
    for (const asset of mediaAssets) {
      const bytes = decode64(asset.base64);
      if (bytes.byteLength > 10 * 1024 * 1024 || !imageSignature(asset.contentType, bytes)) return 'invalid';
      decodedMedia.push({ metadata: asset, bytes, digest: await hashBytes(bytes) });
    }
  } catch { return 'invalid'; }
  const mediaDigest = JSON.stringify(decodedMedia.map(({ metadata, digest }) => [metadata.id, metadata.contentType, digest]));
  const inputHash = await hash(`${capturedArchive}\n${await hashBytes(rawBytes)}\n${JSON.stringify(document)}\n${mediaDigest}`);
  if (lease.status === 'ready' || lease.status === 'incomplete') {
    const prior = await env.DB.prepare('SELECT input_hash FROM article_versions WHERE capture_id = ?').bind(captureId).first<{ input_hash: string }>();
    return prior?.input_hash === inputHash ? 'ok' : 'stale';
  }
  if(lease.status==='failed'&&lease.errorCode==='source_storage_limit'&&lease.jobInputHash===inputHash&&lease.archiveKey)return 'source_storage_limit';
  if (lease.status !== 'processing' || lease.leaseToken !== payload.leaseToken || !lease.leaseExpiresAt || lease.leaseExpiresAt <= leaseTime) return 'stale';
  if (document.captureKind === 'fetched_link' && lease.submittedUrl) {
    const prior = await env.DB.prepare(`SELECT a.id AS articleId, a.current_version_id AS currentVersionId, a.reading_position_json AS readingPosition,
      current.document_json AS currentDocument, json_extract(current.document_json, '$.captureKind') AS captureKind
      FROM articles a JOIN article_versions current ON current.id = a.current_version_id AND current.article_id = a.id
      WHERE current.original_url = ? AND (
        json_extract(current.document_json, '$.captureKind') = 'fetched_link' OR
        (json_extract(current.document_json, '$.captureKind') = 'blocked_link' AND json_array_length(current.document_json, '$.blocks') = 0)
      )
      ORDER BY CASE json_extract(current.document_json, '$.captureKind') WHEN 'fetched_link' THEN 0 ELSE 1 END,
        current.revision DESC, a.id ASC LIMIT 1`).bind(lease.submittedUrl).first<{ articleId: string; currentVersionId: string; readingPosition: string | null; currentDocument: string; captureKind: string }>();
    if (prior) {
      articleId = prior.articleId; expectedCurrentVersionId = prior.currentVersionId;
      const position = prior.readingPosition ? JSON.parse(prior.readingPosition) as { revisionId?: string; blockId?: string; fraction?: number } : null;
      if (position?.revisionId === prior.currentVersionId && typeof position.blockId === 'string' && typeof position.fraction === 'number' && position.fraction >= 0 && position.fraction <= 1) {
        try {
          const previousDocument = JSON.parse(prior.currentDocument) as ArticleDocument;
          if (samePositionBlock(previousDocument, document, position.blockId)) positionMigration = { original: String(prior.readingPosition), value: JSON.stringify({ ...position, revisionId }) };
        } catch { /* a corrupt prior document must not migrate a position */ }
      }
    }
  }
  const contentPrefix = `articles/${articleId}/revisions/${revisionId}/attempt-${lease.attempt}/${inputHash}`;
  const rawKey = `captures/${captureId}/attempt-${lease.attempt}/${inputHash}/telegram-update.json`;
  const htmlKey = `captures/${captureId}/attempt-${lease.attempt}/${inputHash}/source-html.bin`;
  const documentKey = `${contentPrefix}/document.json`;
  const archiveKey = `captures/${captureId}/attempt-${lease.attempt}/${inputHash}/source-archive.json`;
  const plannedObjectKeys = [rawKey, htmlKey, documentKey, archiveKey, ...decodedMedia.map(({ metadata }) => `${contentPrefix}/images/${metadata.id}`)];
  const plannedJson = JSON.stringify(plannedObjectKeys);
  const registered = await env.DB.prepare(`UPDATE jobs SET pending_object_keys_json = ?, pending_object_uploading = 1
    WHERE id = ? AND stage = 'capture' AND status = 'processing' AND lease_token = ? AND lease_expires_at > ?
      AND NOT EXISTS (SELECT 1 FROM article_deletions d JOIN captures capture ON capture.id = jobs.capture_id WHERE d.article_id = ?
        AND (d.state IN ('pending','failed') OR julianday(capture.captured_at) <= julianday(d.started_at)))`)
    .bind(plannedJson, jobId, payload.leaseToken, leaseTime, articleId).run();
  if ((registered.meta?.changes ?? 0) !== 1) return 'stale';
  const publishedDocument: ArticleDocument = { ...document, blocks: document.blocks.map((block) => block.type === 'image' && decodedMedia.some((item) => item.metadata.id === block.objectKey) ? { ...block, objectKey: `${contentPrefix}/images/${block.objectKey}` } : block) };
  const documentJson = JSON.stringify(publishedDocument);
  const finalDocumentHash = await hash(documentJson);
  const writes = [
    env.ARTICLE_FILES.put(rawKey, payload.rawUpdateJson, { httpMetadata: { contentType: 'application/json', contentDisposition: 'attachment; filename="telegram-update.json"' } }),
    env.ARTICLE_FILES.put(htmlKey, rawBytes, { httpMetadata: { contentType: 'application/octet-stream', contentDisposition: 'attachment; filename="source-capture.bin"' } }),
    env.ARTICLE_FILES.put(documentKey, documentJson, { httpMetadata: { contentType: 'application/json', contentDisposition: 'attachment; filename="article-document.json"' } }),
    ...decodedMedia.map(async ({ metadata, bytes }) => {
      await env.ARTICLE_FILES!.put(`${contentPrefix}/images/${metadata.id}`, bytes, { httpMetadata: { contentType: metadata.contentType, cacheControl: 'private, max-age=31536000, immutable' }, customMetadata: { sourceUrl: metadata.sourceUrl ?? '', caption: metadata.caption ?? '' } });
    }),
  ];
  const writeResults = await Promise.allSettled(writes);
  if (writeResults.some(result => result.status === 'rejected')) {
    await env.DB.prepare('UPDATE jobs SET pending_object_uploading = 0 WHERE id = ? AND pending_object_keys_json = ?').bind(jobId, plannedJson).run();
    if (env.ARTICLE_FILES.delete) {
      try { await env.ARTICLE_FILES.delete(plannedObjectKeys); await env.DB.prepare("UPDATE jobs SET pending_object_keys_json = '[]' WHERE id = ? AND pending_object_keys_json = ?").bind(jobId, plannedJson).run(); }
      catch { /* the deletion journal can retry these registered keys */ }
    }
    return 'unavailable';
  }
  const rawSourceHash = await hashBytes(rawBytes);
  const metadataJson = JSON.stringify({ submittedUrl: lease.submittedUrl, finalUrl, contentType: sourceContentType, sourceContentType, rawSourceUrl, documentHash: finalDocumentHash, rawHtmlHash: rawSourceHash, rawSourceHash, attempt: lease.attempt, availability: 'ready' });
  // D1's per-row bound counts UTF-8 bytes across every stored field. Leave headroom for
  // SQLite record encoding and avoid relying on the HTML fetch limit as a row-size limit.
  const rowBytes = [revisionId, articleId, captureId, title.title, sourceName, author ?? '', publishedAt ?? '', lease.submittedUrl ?? '', finalUrl ?? '', canonicalUrl ?? '', documentJson, documentKey, metadataJson, htmlKey, inputHash]
    .reduce((total, value) => total + new TextEncoder().encode(value).byteLength, 0);
  if (rowBytes > 1_900_000) {
    const archive = { schema: 'personal-reader-source-archive-v1', captureId, submittedUrl: lease.submittedUrl, finalUrl,
      canonicalUrl, capturedAt: lease.capturedAt, inputHash, rawTelegramKey: rawKey, rawTelegramSha256: await hash(payload.rawUpdateJson),
      rawSourceKey: htmlKey, rawSourceSha256: rawSourceHash, rawSourceContentType: sourceContentType, rawSourceUrl, documentKey, documentSha256: finalDocumentHash,
      images: decodedMedia.map(({ metadata, bytes, digest }) => ({ id: metadata.id, objectKey: `${contentPrefix}/images/${metadata.id}`, sha256: digest,
        byteLength: bytes.byteLength, contentType: metadata.contentType, sourceUrl: metadata.sourceUrl, caption: metadata.caption, alt: metadata.alt })) };
    await env.ARTICLE_FILES.put(archiveKey, JSON.stringify(archive), { httpMetadata: { contentType: 'application/json', contentDisposition: 'attachment; filename="source-archive.json"' } });
    const time = (clock?.() ?? now).toISOString();
    const capture = env.DB.prepare(`UPDATE captures SET raw_object_key = ?, source_archive_object_key = ? WHERE id = ? AND EXISTS
      (SELECT 1 FROM jobs WHERE id = ? AND status = 'processing' AND lease_token = ? AND lease_expires_at > ?)`)
      .bind(rawKey, archiveKey, captureId, jobId, payload.leaseToken, time);
    const finish = env.DB.prepare(`UPDATE jobs SET status = 'failed', article_id = NULL, revision_id = NULL, input_hash = ?,
      error_code = 'source_storage_limit', lease_token = NULL, lease_expires_at = NULL, retry_after = NULL, updated_at = ?
      WHERE id = ? AND status = 'processing' AND lease_token = ? AND lease_expires_at > ?`)
      .bind(inputHash, time, jobId, payload.leaseToken, time);
    if (!('batch' in env.DB) || typeof (env.DB as unknown as { batch?: unknown }).batch !== 'function') return 'unavailable';
    const invalidateIfDeleting = env.DB.prepare(`UPDATE jobs SET status = 'failed', lease_token = NULL, error_code = 'article_deleting', updated_at = ?
      WHERE id = ? AND status = 'processing' AND lease_token = ? AND EXISTS (
        SELECT 1 FROM article_deletions d JOIN captures c ON c.id = jobs.capture_id WHERE d.article_id = ?
          AND (d.state IN ('pending','failed') OR julianday(c.captured_at) <= julianday(d.started_at)))`)
      .bind(time, jobId, payload.leaseToken, articleId);
    await (env.DB as unknown as { batch(statements: unknown[]): Promise<{ meta?: { changes?: number } }[]> }).batch([invalidateIfDeleting, capture, finish]);
    // Workerd/Miniflare may include SQLite FTS trigger changes in the reported count.
    // Verify the committed archive state instead of assuming exactly one changed row.
    const archived = await env.DB.prepare(`SELECT j.id FROM jobs j JOIN captures c ON c.id = j.capture_id
      WHERE j.id = ? AND j.capture_id = ? AND j.stage = 'capture' AND j.status = 'failed'
        AND j.error_code = 'source_storage_limit' AND j.input_hash = ? AND c.source_archive_object_key = ?`)
      .bind(jobId, captureId, inputHash, archiveKey).first<{ id: string }>();
    if (archived) await env.DB.prepare("UPDATE jobs SET pending_object_uploading = 0, pending_object_keys_json = '[]' WHERE id = ? AND pending_object_keys_json = ?").bind(jobId, plannedJson).run();
    else {
      await env.DB.prepare('UPDATE jobs SET pending_object_uploading = 0 WHERE id = ? AND pending_object_keys_json = ?').bind(jobId, plannedJson).run();
      if (env.ARTICLE_FILES.delete) { try { await env.ARTICLE_FILES.delete(plannedObjectKeys); await env.DB.prepare("UPDATE jobs SET pending_object_keys_json = '[]' WHERE id = ? AND pending_object_keys_json = ?").bind(jobId, plannedJson).run(); } catch { /* retryable from the registered manifest */ } }
    }
    return archived ? 'source_storage_limit' : 'stale';
  }
  const timestamp = (clock?.() ?? now).toISOString();
  const incompleteness = document.completeness === 'incomplete' || document.blocks.length === 0;
  const article = env.DB.prepare(`INSERT OR IGNORE INTO articles (id, captured_at) SELECT ?, c.captured_at FROM captures c
    JOIN jobs j ON j.capture_id = c.id WHERE c.id = ? AND j.id = ? AND j.status = 'processing' AND j.lease_token = ? AND j.lease_expires_at > ?`).bind(articleId, captureId, jobId, payload.leaseToken, timestamp);
  const version = env.DB.prepare(`INSERT OR IGNORE INTO article_versions
    (id, article_id, capture_id, revision, title, generated_title, source_name, author, published_at, source_url, original_url,
     canonical_url, document_json, document_object_key, metadata_json, raw_html_object_key, input_hash)
    SELECT ?, ?, c.id, (SELECT coalesce(max(revision),0)+1 FROM article_versions WHERE article_id = ?), ?, ?, ?, ?, ?, coalesce(c.submitted_url, ''), c.submitted_url, ?, ?, ?, ?, ?, ?
    FROM captures c JOIN jobs j ON j.capture_id = c.id
    WHERE c.id = ? AND j.id = ? AND j.status = 'processing' AND j.lease_token = ? AND j.lease_expires_at > ?
      AND EXISTS (SELECT 1 FROM articles a WHERE a.id = ?)`)
    .bind(revisionId, articleId, articleId, title.title, title.generated ? 1 : 0, sourceName, author, publishedAt,
      canonicalUrl ?? (finalUrl !== lease.submittedUrl ? finalUrl : null), documentJson, documentKey,
      JSON.stringify({ ...JSON.parse(metadataJson), availability: incompleteness ? 'incomplete' : 'ready' }), htmlKey, inputHash,
      captureId, jobId, payload.leaseToken, timestamp, articleId);
  const pointer = env.DB.prepare(`UPDATE articles SET current_version_id = ?, updated_at = ?, reading_position_json = CASE
    WHEN ? IS NOT NULL AND reading_position_json = ? THEN ? ELSE reading_position_json END WHERE id = ? AND
    (current_version_id IS ? OR EXISTS (SELECT 1 FROM article_versions cur WHERE cur.id = articles.current_version_id
      AND cur.original_url = ? AND json_extract(cur.document_json, '$.captureKind') = 'fetched_link'))
    AND EXISTS (SELECT 1 FROM jobs j WHERE j.id = ? AND j.status = 'processing' AND j.lease_token = ? AND j.lease_expires_at > ?)
    AND EXISTS (SELECT 1 FROM article_versions v WHERE v.id = ? AND v.article_id = articles.id)`)
    .bind(revisionId, timestamp, positionMigration?.value ?? null, positionMigration?.original ?? null, positionMigration?.value ?? null,
      articleId, expectedCurrentVersionId, lease.submittedUrl, jobId, payload.leaseToken, timestamp, revisionId);
  const capture = env.DB.prepare(`UPDATE captures SET raw_object_key = ? WHERE id = ? AND EXISTS
    (SELECT 1 FROM jobs j WHERE j.id = ? AND j.status = 'processing' AND j.lease_token = ? AND j.lease_expires_at > ?)`)
    .bind(rawKey, captureId, jobId, payload.leaseToken, timestamp);
  const finish = env.DB.prepare(`UPDATE jobs SET status = ?, article_id = ?, revision_id = ?, input_hash = ?, lease_token = NULL, lease_expires_at = NULL,
    error_code = ?, updated_at = ? WHERE id = ? AND status = 'processing' AND lease_token = ? AND lease_expires_at > ?
    AND EXISTS (SELECT 1 FROM article_versions v JOIN articles a ON a.id = v.article_id WHERE v.id = ? AND v.article_id = ? AND a.current_version_id = v.id)`)
    .bind(incompleteness ? 'incomplete' : 'ready', articleId, revisionId, inputHash, incompleteness ? 'source_incomplete' : null, timestamp, jobId, payload.leaseToken, timestamp, revisionId, articleId);
  const categories = await env.DB.prepare('SELECT name FROM categories ORDER BY name').all<{ name: string }>();
  const cleanupPolicySnapshot = JSON.stringify({ version: READER_POLICY_VERSION, promptVersion: CLEANUP_PROMPT_VERSION, promptHash: CLEANUP_PROMPT_HASH,
    categories: categories.results.map((category) => category.name), preferences: [] });
  const cleanup = env.DB.prepare(`INSERT OR IGNORE INTO jobs (id, article_id, capture_id, revision_id, stage, status, input_hash, policy_snapshot_json)
    SELECT ?, ?, ?, ?, 'cleanup', 'queued', ?, ? WHERE ? = 0 AND EXISTS
      (SELECT 1 FROM jobs j WHERE j.id = ? AND j.status = 'ready' AND j.article_id = ? AND j.revision_id = ? AND j.input_hash = ?)
      AND EXISTS (SELECT 1 FROM articles a WHERE a.id = ? AND a.current_version_id = ?)`)
    .bind(`cleanup-${revisionId}`, articleId, captureId, revisionId, inputHash, cleanupPolicySnapshot, incompleteness ? 1 : 0, jobId, articleId, revisionId, inputHash, articleId, revisionId);
  const invalidateIfDeleting = env.DB.prepare(`UPDATE jobs SET status = 'failed', lease_token = NULL, error_code = 'article_deleting', updated_at = ?
    WHERE id = ? AND status = 'processing' AND lease_token = ? AND EXISTS (
      SELECT 1 FROM article_deletions d JOIN captures c ON c.id = jobs.capture_id WHERE d.article_id = ?
        AND (d.state IN ('pending','failed') OR julianday(c.captured_at) <= julianday(d.started_at)))`)
    .bind(timestamp, jobId, payload.leaseToken, articleId);
  const statements = [invalidateIfDeleting, article, version, pointer, capture, finish, cleanup];
  if (!('batch' in env.DB) || typeof (env.DB as unknown as { batch?: unknown }).batch !== 'function') return 'unavailable';
  await (env.DB as unknown as { batch(statements: unknown[]): Promise<{ meta?: { changes?: number } }[]> }).batch(statements);
  // D1-compatible runtimes can report total_changes, including trigger writes, for a
  // statement in a batch. The finished job and its immutable version are authoritative.
  const expectedStatus = incompleteness ? 'incomplete' : 'ready';
  const published = await env.DB.prepare(`SELECT j.id FROM jobs j
    WHERE j.id = ? AND j.capture_id = ? AND j.stage = 'capture' AND j.status = ?
      AND j.article_id = ? AND j.revision_id = ? AND j.input_hash = ?
      AND EXISTS (SELECT 1 FROM article_versions v WHERE v.id = j.revision_id
        AND v.article_id = j.article_id AND v.capture_id = j.capture_id AND v.input_hash = j.input_hash)
      AND EXISTS (SELECT 1 FROM captures c WHERE c.id = j.capture_id AND c.raw_object_key = ?)`)
    .bind(jobId, captureId, expectedStatus, articleId, revisionId, inputHash, rawKey).first<{ id: string }>();
  if (published) {
    await env.DB.prepare("UPDATE jobs SET pending_object_uploading = 0, pending_object_keys_json = '[]' WHERE id = ? AND pending_object_keys_json = ?").bind(jobId, plannedJson).run();
    return 'ok';
  }
  await env.DB.prepare('UPDATE jobs SET pending_object_uploading = 0 WHERE id = ? AND pending_object_keys_json = ?').bind(jobId, plannedJson).run();
  if (env.ARTICLE_FILES.delete) {
    try { await env.ARTICLE_FILES.delete(plannedObjectKeys); await env.DB.prepare("UPDATE jobs SET pending_object_keys_json = '[]' WHERE id = ? AND pending_object_keys_json = ?").bind(jobId, plannedJson).run(); }
    catch { /* deletion retry uses the registered object manifest */ }
  }
  return 'stale';
}

export async function readCaptureArchive(env: Env, captureId: string, kind: 'manifest'|'telegram'|'raw'|'document'|`image/${string}`='manifest'): Promise<Response> {
  if (!env.ARTICLE_FILES) return jsonError('Source storage is not configured', 503);
  const row = await env.DB.prepare('SELECT source_archive_object_key FROM captures WHERE id = ?').bind(captureId).first<{ source_archive_object_key: string | null }>();
  if (!row?.source_archive_object_key) return jsonError('Source archive not found', 404);
  const manifestObject = await env.ARTICLE_FILES.get(row.source_archive_object_key);
  if (!manifestObject) return jsonError('Source archive object not found', 404);
  if(kind==='manifest')return new Response(manifestObject.body, { headers: { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="source-archive.json"', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' } });
  let manifest:{rawTelegramKey?:string;rawSourceKey?:string;documentKey?:string;images?:{id:string;objectKey:string;contentType:string}[]};
  try{manifest=JSON.parse(await new Response(manifestObject.body).text())}catch{return jsonError('Source archive manifest is invalid',500)}
  let key:string|undefined;let filename='source-archive-object.bin';
  if(kind==='telegram'){key=manifest.rawTelegramKey;filename='telegram-update.json'}
  else if(kind==='raw'){key=manifest.rawSourceKey;filename='source-capture.bin'}
  else if(kind==='document'){key=manifest.documentKey;filename='article-document.json'}
  else if(kind.startsWith('image/')){const id=kind.slice(6);const image=manifest.images?.find((candidate)=>candidate.id===id);key=image?.objectKey;if(!key)return jsonError('Source image not found',404);filename='captured-image.bin'}
  if(!key)return jsonError('Source object not found',404);
  const object=await env.ARTICLE_FILES.get(key);if(!object)return jsonError('Source object not found',404);
  return new Response(object.body, { headers: { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${filename}"`, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' } });
}

export async function readSourceObject(env: Env, versionId: string, kind: 'raw' | 'document' | 'telegram'): Promise<Response> {
  if (!env.ARTICLE_FILES) return jsonError('Source storage is not configured', 503);
  let row: { raw_html_object_key: string | null; document_object_key: string; capture_id: string; raw_object_key: string | null } | null;
  if (kind === 'telegram') row = await env.DB.prepare(`SELECT v.raw_html_object_key, v.document_object_key, v.capture_id, c.raw_object_key
    FROM article_versions v JOIN captures c ON c.id = v.capture_id WHERE v.id = ?`).bind(versionId).first<typeof row extends null ? never : NonNullable<typeof row>>();
  else row = await env.DB.prepare(`SELECT v.raw_html_object_key, v.document_object_key, v.capture_id, c.raw_object_key
    FROM article_versions v JOIN captures c ON c.id = v.capture_id WHERE v.id = ?`).bind(versionId).first<NonNullable<typeof row>>();
  if (!row) return jsonError('Source not found', 404);
  const key = kind === 'raw' ? row.raw_html_object_key : kind === 'document' ? row.document_object_key : row.raw_object_key;
  if (!key) return jsonError('Source object not found', 404);
  const object = await env.ARTICLE_FILES.get(key); if (!object) return jsonError('Source object not found', 404);
  const contentType = kind === 'raw' || kind === 'telegram' ? 'application/octet-stream' : 'application/json';
  return new Response(object.body, { headers: { 'content-type': contentType, 'content-disposition': `attachment; filename="${kind === 'telegram' ? 'telegram-update.json' : kind === 'raw' ? 'source-capture.bin' : 'article-document.json'}"`, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' } });
}

export async function readArticleImage(env: Env, versionId: string, assetId: string): Promise<Response> {
  if (!env.ARTICLE_FILES || !/^[a-zA-Z0-9_-]{1,100}$/.test(assetId)) return jsonError('Image not found', 404);
  const row = await env.DB.prepare('SELECT article_id, document_json, input_hash FROM article_versions WHERE id = ?').bind(versionId).first<{ article_id: string; document_json: string; input_hash: string }>();
  if (!row) return jsonError('Image not found', 404);
  let document: ArticleDocument; try { document = JSON.parse(row.document_json); } catch { return jsonError('Image not found', 404); }
  const revisionPrefix = `articles/${row.article_id}/revisions/${versionId}/`;
  const attemptPrefix = `${revisionPrefix}attempt-`;
  const block = document.blocks.find((item) => {
    if (item.type !== 'image') return false;
    if (item.objectKey === `${revisionPrefix}images/${assetId}`) return true;
    const suffix = `/${row.input_hash}/images/${assetId}`;
    if (!item.objectKey.startsWith(attemptPrefix) || !item.objectKey.endsWith(suffix)) return false;
    const attempt = item.objectKey.slice(attemptPrefix.length, -suffix.length);
    return /^\d+$/.test(attempt) && /^[a-f0-9]{64}$/.test(row.input_hash);
  });
  if (!block || block.type !== 'image') return jsonError('Image not found', 404);
  const object = await env.ARTICLE_FILES.get(block.objectKey); if (!object) return jsonError('Image not found', 404);
  const contentType = object.httpMetadata?.contentType ?? '';
  if (!imageTypes.has(contentType)) return jsonError('Image not found', 404);
  const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
  if (!imageSignature(contentType, bytes)) return jsonError('Image not found', 404);
  return new Response(bytes, { headers: { 'content-type': contentType, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'", 'cache-control': 'private, max-age=31536000, immutable' } });
}
