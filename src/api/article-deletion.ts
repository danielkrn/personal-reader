import type { D1Database, Env } from '../shared/contracts.ts';

type VersionAssetRow = { document_object_key: string; raw_html_object_key: string | null; document_json: string; capture_id: string; original_url: string | null };
type CaptureAssetRow = { id: string; submitted_url: string | null; raw_object_key: string | null; source_archive_object_key: string | null };
type JournalRow = { state: string; started_at: string; object_keys_json: string; capture_ids_json: string };

const jsonError = (error: string, status: number, code?: string) => Response.json({ error, ...(code ? { code } : {}) }, { status, headers: { 'cache-control': 'no-store' } });
const safeKey = (key: unknown): key is string => typeof key === 'string' && key.length <= 1024 && /^[A-Za-z0-9_./-]+$/.test(key) && !key.split('/').includes('..');

async function batch(db: D1Database, statements: unknown[]): Promise<void> {
  const withBatch = db as D1Database & { batch?: (statements: unknown[]) => Promise<unknown> };
  if (!withBatch.batch) throw new Error('transaction_unavailable');
  await withBatch.batch(statements);
}

function addOwnedKey(keys: Set<string>, key: unknown, prefixes: string[]): void {
  if (safeKey(key) && prefixes.some(prefix => key.startsWith(prefix))) keys.add(key);
}

async function articleSnapshot(db: D1Database, articleId: string): Promise<{ versions: VersionAssetRow[]; captures: CaptureAssetRow[]; captureIds: string[]; urls: string[] }> {
  const versions = (await db.prepare(`SELECT document_object_key, raw_html_object_key, document_json, capture_id, original_url
    FROM article_versions WHERE article_id = ?`).bind(articleId).all<VersionAssetRow>()).results;
  const captureIds = [...new Set(versions.map(row => row.capture_id))];
  const urls = [...new Set(versions.flatMap(row => row.original_url ? [row.original_url] : []))];
  const conditions: string[] = [];
  const values: unknown[] = [];
  if (captureIds.length) { conditions.push(`id IN (${captureIds.map(() => '?').join(',')})`); values.push(...captureIds); }
  if (urls.length) { conditions.push(`submitted_url IN (${urls.map(() => '?').join(',')})`); values.push(...urls); }
  const captures = conditions.length
    ? (await db.prepare(`SELECT id, submitted_url, raw_object_key, source_archive_object_key FROM captures WHERE ${conditions.join(' OR ')}`).bind(...values).all<CaptureAssetRow>()).results
    : [];
  for (const capture of captures) if (!captureIds.includes(capture.id)) captureIds.push(capture.id);
  return { versions, captures, captureIds, urls };
}

async function ownedCaptureIds(db: D1Database, articleId: string, captureIds: string[]): Promise<string[]> {
  if (!captureIds.length) return [];
  const placeholders = captureIds.map(() => '?').join(',');
  const rows = await db.prepare(`SELECT c.id FROM captures c
    WHERE c.id IN (${placeholders})
      AND NOT EXISTS (SELECT 1 FROM article_versions v WHERE v.capture_id = c.id AND v.article_id <> ?)
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.capture_id = c.id AND j.article_id IS NOT NULL AND j.article_id <> ?)`)
    .bind(...captureIds, articleId, articleId).all<{ id: string }>();
  return rows.results.map(row => row.id);
}

async function plannedObjectKeys(env: Env, articleId: string, snapshot: Awaited<ReturnType<typeof articleSnapshot>>, exclusiveCaptureIds: string[], pendingKeys: string[]): Promise<string[]> {
  const keys = new Set<string>();
  const articlePrefix = `articles/${articleId}/`;
  const capturePrefixes = exclusiveCaptureIds.map(id => `captures/${id}/`);
  const permitted = [articlePrefix, ...capturePrefixes];
  for (const version of snapshot.versions) {
    addOwnedKey(keys, version.document_object_key, permitted);
    addOwnedKey(keys, version.raw_html_object_key, permitted);
    let document: unknown;
    try { document = JSON.parse(version.document_json); } catch { throw new Error('invalid_document_manifest'); }
    const blocks = document && typeof document === 'object' && Array.isArray((document as { blocks?: unknown }).blocks) ? (document as { blocks: unknown[] }).blocks : null;
    if (!blocks) throw new Error('invalid_document_manifest');
    for (const block of blocks) if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'image') addOwnedKey(keys, (block as { objectKey?: unknown }).objectKey, permitted);
  }
  for (const capture of snapshot.captures) {
    if (!exclusiveCaptureIds.includes(capture.id)) continue;
    const prefix = `captures/${capture.id}/`;
    addOwnedKey(keys, capture.raw_object_key, [prefix]);
    addOwnedKey(keys, capture.source_archive_object_key, [prefix]);
    if (!capture.source_archive_object_key) continue;
    if (!env.ARTICLE_FILES) throw new Error('storage_unavailable');
    const manifestObject = await env.ARTICLE_FILES.get(capture.source_archive_object_key);
    if (!manifestObject) continue; // An already removed manifest is safe to retry.
    let archive: unknown;
    try { archive = JSON.parse(await new Response(manifestObject.body).text()); } catch { throw new Error('invalid_archive_manifest'); }
    if (!archive || typeof archive !== 'object') throw new Error('invalid_archive_manifest');
    const manifest = archive as { rawTelegramKey?: unknown; rawSourceKey?: unknown; documentKey?: unknown; images?: unknown };
    addOwnedKey(keys, manifest.rawTelegramKey, permitted);
    addOwnedKey(keys, manifest.rawSourceKey, permitted);
    addOwnedKey(keys, manifest.documentKey, permitted);
    if (manifest.images !== undefined && !Array.isArray(manifest.images)) throw new Error('invalid_archive_manifest');
    for (const image of (manifest.images ?? []) as unknown[]) {
      if (!image || typeof image !== 'object') throw new Error('invalid_archive_manifest');
      addOwnedKey(keys, (image as { objectKey?: unknown }).objectKey, permitted);
    }
  }
  for (const key of pendingKeys) addOwnedKey(keys, key, permitted);

  // Namespaced keys are article/capture-owned by construction. Still preserve any key
  // explicitly shared through another surviving article's version or image document.
  const others = (await env.DB.prepare('SELECT document_object_key, raw_html_object_key, document_json FROM article_versions WHERE article_id <> ?').bind(articleId).all<{ document_object_key: string; raw_html_object_key: string | null; document_json: string }>()).results;
  const referencedElsewhere = new Set<string>();
  for (const row of others) {
    if (row.document_object_key) referencedElsewhere.add(row.document_object_key);
    if (row.raw_html_object_key) referencedElsewhere.add(row.raw_html_object_key);
    try {
      const doc = JSON.parse(row.document_json) as { blocks?: { type?: string; objectKey?: string }[] };
      for (const block of doc.blocks ?? []) if (block.type === 'image' && block.objectKey) referencedElsewhere.add(block.objectKey);
    } catch { /* malformed unrelated documents cannot authorize deleting their object keys */ }
  }
  const captureOutside = exclusiveCaptureIds.length
    ? (await env.DB.prepare(`SELECT raw_object_key, source_archive_object_key FROM captures WHERE id NOT IN (${exclusiveCaptureIds.map(() => '?').join(',')})`).bind(...exclusiveCaptureIds).all<{ raw_object_key: string | null; source_archive_object_key: string | null }>()).results
    : (await env.DB.prepare('SELECT raw_object_key, source_archive_object_key FROM captures').all<{ raw_object_key: string | null; source_archive_object_key: string | null }>()).results;
  for (const row of captureOutside) { if (row.raw_object_key) referencedElsewhere.add(row.raw_object_key); if (row.source_archive_object_key) referencedElsewhere.add(row.source_archive_object_key); }
  return [...keys].filter(key => !referencedElsewhere.has(key)).sort();
}

async function setJournal(db: D1Database, articleId: string, startedAt: string, keys: string[], captures: string[], state: 'pending' | 'failed', errorCode: string | null): Promise<boolean> {
  const result = await db.prepare(`UPDATE article_deletions SET object_keys_json = ?, capture_ids_json = ?, state = ?, error_code = ?, completed_at = NULL
    WHERE article_id = ? AND started_at = ? AND state IN ('pending','failed')`)
    .bind(JSON.stringify(keys), JSON.stringify(captures), state, errorCode, articleId, startedAt).run();
  return (result.meta?.changes ?? 0) === 1;
}

export async function deleteArticle(env: Env, articleId: string, now = new Date()): Promise<Response> {
  const existing = await env.DB.prepare('SELECT id FROM articles WHERE id = ?').bind(articleId).first<{ id: string }>();
  let journal = await env.DB.prepare('SELECT state, started_at, object_keys_json, capture_ids_json FROM article_deletions WHERE article_id = ?').bind(articleId).first<JournalRow>();
  if (!existing && !journal) return jsonError('Article not found', 404);
  if (!existing && journal?.state === 'complete') return Response.json({ ok: true }, { headers: { 'cache-control': 'no-store' } });

  if (existing && (!journal || journal.state === 'complete')) {
    await env.DB.prepare(`INSERT INTO article_deletions (article_id, started_at, object_keys_json, capture_ids_json, state, error_code, completed_at)
      VALUES (?, ?, '[]', '[]', 'pending', NULL, NULL)
      ON CONFLICT(article_id) DO UPDATE SET started_at = excluded.started_at, object_keys_json = '[]', capture_ids_json = '[]', state = 'pending', error_code = NULL, completed_at = NULL
      WHERE article_deletions.state = 'complete'`).bind(articleId, now.toISOString()).run();
    journal = await env.DB.prepare('SELECT state, started_at, object_keys_json, capture_ids_json FROM article_deletions WHERE article_id = ?').bind(articleId).first<JournalRow>();
  }
  if (!journal) return jsonError('Article deletion could not be started', 503, 'deletion_journal_unavailable');
  const generationChanged = () => jsonError('Article changed while deletion was pending; reload and retry', 409, 'deletion_generation_changed');

  const snapshot = await articleSnapshot(env.DB, articleId);
  const captures = await ownedCaptureIds(env.DB, articleId, snapshot.captureIds);
  const params: unknown[] = [articleId, ...captures];
  await env.DB.prepare(`UPDATE jobs SET status = 'failed', lease_token = NULL, error_code = 'article_deleting', updated_at = CURRENT_TIMESTAMP
    WHERE (article_id = ?${captures.length ? ` OR capture_id IN (${captures.map(() => '?').join(',')})` : ''})
      AND EXISTS (SELECT 1 FROM article_deletions d WHERE d.article_id = ? AND d.started_at = ? AND d.state IN ('pending','failed'))
      AND status IN ('queued','processing')`).bind(...params, articleId, journal.started_at).run();

  const pendingRows = (await env.DB.prepare(`SELECT pending_object_keys_json, pending_object_uploading, lease_expires_at FROM jobs
    WHERE article_id = ?${captures.length ? ` OR capture_id IN (${captures.map(() => '?').join(',')})` : ''}`)
    .bind(...params).all<{ pending_object_keys_json: string; pending_object_uploading: number; lease_expires_at: string | null }>()).results;
  const pendingKeys: string[] = [];
  let inflight = false;
  for (const row of pendingRows) {
    let rowKeys: unknown;
    try { rowKeys = JSON.parse(row.pending_object_keys_json); } catch { return jsonError('Article deletion is incomplete; retry to finish cleanup', 503, 'deletion_pending'); }
    if (!Array.isArray(rowKeys) || rowKeys.some(key => typeof key !== 'string')) return jsonError('Article deletion is incomplete; retry to finish cleanup', 503, 'deletion_pending');
    pendingKeys.push(...rowKeys);
    if (row.pending_object_uploading === 1 && row.lease_expires_at && Date.parse(row.lease_expires_at) > now.getTime()) inflight = true;
  }
  if (inflight) {
    let existingKeys: string[] = []; try { const parsed = JSON.parse(journal.object_keys_json); if (Array.isArray(parsed)) existingKeys = parsed.filter((key): key is string => typeof key === 'string'); } catch { /* use pending upload manifest only */ }
    const currentKeys = [...new Set([...pendingKeys, ...existingKeys])];
    if (!await setJournal(env.DB, articleId, journal.started_at, currentKeys, captures, 'pending', 'upload_in_progress')) return generationChanged();
    return jsonError('Article deletion is incomplete; retry to finish cleanup', 503, 'deletion_pending');
  }

  let previousKeys: string[] = [];
  try { const parsed = JSON.parse(journal.object_keys_json); if (!Array.isArray(parsed) || parsed.some(key => typeof key !== 'string')) throw new Error(); previousKeys = parsed; }
  catch { return jsonError('Article deletion is incomplete; retry to finish cleanup', 503, 'deletion_pending'); }
  if (!env.ARTICLE_FILES?.delete) {
    if (!await setJournal(env.DB, articleId, journal.started_at, [...new Set([...pendingKeys, ...previousKeys])], captures, 'failed', 'storage_delete_unavailable')) return generationChanged();
    return jsonError('Article deletion is incomplete; retry to finish cleanup', 503, 'deletion_storage_unavailable');
  }
  let keys: string[];
  try { keys = await plannedObjectKeys(env, articleId, snapshot, captures, [...pendingKeys, ...previousKeys]); }
  catch {
    if (!await setJournal(env.DB, articleId, journal.started_at, [...new Set([...pendingKeys, ...previousKeys])], captures, 'failed', 'object_manifest_invalid')) return generationChanged();
    return jsonError('Article deletion is incomplete; retry to finish cleanup', 503, 'deletion_manifest_invalid');
  }
  if (!await setJournal(env.DB, articleId, journal.started_at, keys, captures, 'pending', null)) return generationChanged();
  try { for (const key of keys) await env.ARTICLE_FILES.delete(key); }
  catch {
    if (!await setJournal(env.DB, articleId, journal.started_at, keys, captures, 'failed', 'storage_delete_failed')) return generationChanged();
    return jsonError('Article deletion is incomplete; retry to finish cleanup', 503, 'deletion_storage_failed');
  }

  try {
    const captureClause = captures.length ? ` OR capture_id IN (${captures.map(() => '?').join(',')})` : '';
    const jobClause = `article_id = ?${captureClause}`;
    const statements = [
      env.DB.prepare(`DELETE FROM analysis_runs WHERE revision_id IN (SELECT id FROM article_versions WHERE article_id = ?)
        AND EXISTS (SELECT 1 FROM article_deletions WHERE article_id = ? AND started_at = ? AND state IN ('pending','failed'))`).bind(articleId, articleId, journal.started_at),
      env.DB.prepare(`DELETE FROM jobs WHERE (${jobClause}) AND EXISTS (SELECT 1 FROM article_deletions WHERE article_id = ? AND started_at = ? AND state IN ('pending','failed'))`).bind(...params, articleId, journal.started_at),
      env.DB.prepare(`DELETE FROM article_versions WHERE article_id = ? AND EXISTS (SELECT 1 FROM article_deletions WHERE article_id = ? AND started_at = ? AND state IN ('pending','failed'))`).bind(articleId, articleId, journal.started_at),
      env.DB.prepare(`DELETE FROM articles WHERE id = ? AND EXISTS (SELECT 1 FROM article_deletions WHERE article_id = ? AND started_at = ? AND state IN ('pending','failed'))`).bind(articleId, articleId, journal.started_at),
      ...(captures.length ? [env.DB.prepare(`UPDATE captures SET telegram_message_id = NULL, submitted_url = NULL, raw_object_key = NULL,
        forwarded_text = NULL, media_json = '[]', raw_update_json = '{}', source_archive_object_key = NULL
        WHERE id IN (${captures.map(() => '?').join(',')}) AND NOT EXISTS (SELECT 1 FROM article_versions WHERE capture_id = captures.id) AND NOT EXISTS (SELECT 1 FROM jobs WHERE capture_id = captures.id)
        AND EXISTS (SELECT 1 FROM article_deletions WHERE article_id = ? AND started_at = ? AND state IN ('pending','failed'))`).bind(...captures, articleId, journal.started_at)] : []),
      env.DB.prepare(`UPDATE article_deletions SET state = 'complete', object_keys_json = '[]', capture_ids_json = '[]', error_code = NULL, completed_at = ?
        WHERE article_id = ? AND started_at = ? AND state IN ('pending','failed')`).bind(now.toISOString(), articleId, journal.started_at),
    ];
    await batch(env.DB, statements);
  } catch {
    if (!await setJournal(env.DB, articleId, journal.started_at, keys, captures, 'failed', 'database_cleanup_failed')) return generationChanged();
    return jsonError('Article deletion is incomplete; retry to finish cleanup', 503, 'deletion_database_failed');
  }
  return Response.json({ ok: true }, { headers: { 'cache-control': 'no-store' } });
}
