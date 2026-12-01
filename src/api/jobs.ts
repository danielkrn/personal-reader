import type { Env, JobLease } from '../shared/contracts.ts';
import { processorAuth, proxyTelegramMedia } from './telegram.ts';
import { repairCaptureFeedback, syncCaptureFeedback } from './telegram-feedback.ts';
import { publishSource } from './source.ts';
import { CLEANUP_PROMPT_HASH, CLEANUP_PROMPT_VERSION, FACT_CHECK_POLICY_VERSION, FACT_CHECK_PROMPT_HASH, FACT_CHECK_PROMPT_VERSION, READER_POLICY_VERSION, SUPPORTED_CLEANUP_PROMPT_VERSIONS } from '../shared/reader-policy.ts';
import { ingestDiagnostics } from './diagnostics.ts';

const jsonError = (error: string, status: number) => Response.json({ error }, { status });
const leaseMilliseconds = 10 * 60_000;
const retryDelay = (attempt: number) => attempt <= 1 ? 30_000 : 120_000;
type JobRow = { id: string; capture_id: string | null; article_id: string | null; revision_id: string | null; stage: string; attempt: number; lease_token: string; lease_expires_at: string; input_hash: string | null; policy_snapshot_json: string | null };
type JobPayload = Record<string, unknown> & { leaseToken?: unknown };

export async function claimJob(env: Env, now = new Date(), token: string = crypto.randomUUID(), stages?: string[], supportedCleanupPromptVersions?: readonly string[]): Promise<JobLease | null> {
  const time = now.toISOString();
  const expiry = new Date(now.getTime() + leaseMilliseconds).toISOString();
  // Exhausted abandoned jobs become visibly failed after restart instead of looping forever.
  await env.DB.prepare(`UPDATE jobs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL,
    error_code = 'attempts_exhausted', updated_at = ?
    WHERE status = 'processing' AND lease_expires_at <= ? AND attempt >= 3`).bind(time, time).run();
  // A single UPDATE..RETURNING is the atomic claim; competing supervisors cannot claim the same row.
  const filter = stages ? `AND stage IN (${stages.map(() => '?').join(',')})` : '';
  if (stages && !stages.length) return null;
  const cleanupSupportFilter = supportedCleanupPromptVersions === undefined ? '' : supportedCleanupPromptVersions.length
    ? `AND (stage != 'cleanup' OR json_extract(policy_snapshot_json, '$.promptVersion') IN (${supportedCleanupPromptVersions.map(() => '?').join(',')}))`
    : `AND stage != 'cleanup'`;
  const row = await env.DB.prepare(`UPDATE jobs SET status = 'processing', lease_token = ?, lease_expires_at = ?,
    heartbeat_at = ?, attempt = attempt + 1, updated_at = ?
    WHERE id = (SELECT id FROM jobs WHERE attempt < 3 AND (stage NOT IN ('cleanup','fact_check') OR policy_snapshot_json IS NOT NULL) AND
      ((status = 'queued' AND (retry_after IS NULL OR retry_after <= ?)) OR
       (status = 'processing' AND lease_expires_at <= ?)) ${filter} ${cleanupSupportFilter}
      ORDER BY created_at, id LIMIT 1)
    RETURNING id, capture_id, article_id, revision_id, stage, attempt, lease_token, lease_expires_at, input_hash, policy_snapshot_json`)
    .bind(token, expiry, time, time, time, time, ...(stages ?? []), ...(supportedCleanupPromptVersions ?? [])).first<JobRow>();
  return row ? toLease(row) : null;
}

function toLease(row: JobRow): JobLease {
  let policySnapshot: JobLease['policySnapshot'] = null;
  try { policySnapshot = row.policy_snapshot_json ? JSON.parse(row.policy_snapshot_json) as NonNullable<JobLease['policySnapshot']> : null; } catch { policySnapshot = null; }
  return { id: row.id, captureId: row.capture_id, articleId: row.article_id, revisionId: row.revision_id,
    stage: row.stage, attempt: row.attempt, leaseToken: row.lease_token, leaseExpiresAt: row.lease_expires_at, inputHash: row.input_hash,
    ...(['cleanup','fact_check'].includes(row.stage) ? { policySnapshot } : {}) };
}

function leaseToken(body: JobPayload): string | null { return typeof body.leaseToken === 'string' && body.leaseToken.length >= 20 ? body.leaseToken : null; }
async function body(request: Request): Promise<JobPayload | null> {
  try { const value = await request.json(); return value && typeof value === 'object' ? value as JobPayload : null; } catch { return null; }
}

export async function heartbeatJob(env: Env, jobId: string, token: string, now = new Date()): Promise<boolean> {
  const time = now.toISOString();
  const expiry = new Date(now.getTime() + leaseMilliseconds).toISOString();
  const result = await env.DB.prepare(`UPDATE jobs SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
    WHERE id = ? AND status = 'processing' AND lease_token = ? AND lease_expires_at > ?`)
    .bind(time, expiry, time, jobId, token, time).run();
  return (result.meta?.changes ?? 0) === 1;
}

export interface Completion {
  leaseToken: string;
  revisionId: string;
  inputHash: string;
  runId: string;
  result: unknown;
  assessments?: unknown[];
  provenance?: Record<string, unknown>;
}

export async function requestFactCheck(env: Env, articleId: string, now = new Date()): Promise<'queued' | 'disabled' | 'missing' | 'already_active'> {
  if (env.READER_FACT_CHECK_ENABLED !== 'true' || !env.READER_FACT_CHECK_MODEL?.trim()) return 'disabled';
  const row = await env.DB.prepare(`SELECT a.current_version_id AS revisionId, v.input_hash AS inputHash, v.document_json AS documentJson
    FROM articles a JOIN article_versions v ON v.id=a.current_version_id AND v.article_id=a.id WHERE a.id=?`).bind(articleId).first<{revisionId:string;inputHash:string;documentJson:string}>();
  if (!row) return 'missing';
  let doc: any; try { doc = JSON.parse(row.documentJson); } catch { return 'missing'; }
  if (!Array.isArray(doc?.blocks) || !doc.blocks.length) return 'missing';
  const nowText=now.toISOString();
  const snapshot=JSON.stringify({version:FACT_CHECK_POLICY_VERSION,promptVersion:FACT_CHECK_PROMPT_VERSION,promptHash:FACT_CHECK_PROMPT_HASH,categories:[],preferences:[],model:env.READER_FACT_CHECK_MODEL.trim()});
  const active = await env.DB.prepare(`SELECT id,policy_snapshot_json AS snapshot FROM jobs WHERE article_id=? AND revision_id=? AND stage='fact_check' AND status IN ('queued','processing') LIMIT 1`).bind(articleId,row.revisionId).first<{id:string;snapshot:string|null}>();
  if (active) {
    if (active.snapshot === snapshot) return 'already_active';
    // The authenticated owner explicitly requested a new check under changed configuration.
    // Retire the old immutable packet; clearing its lease makes any late completion stale.
    await env.DB.prepare(`UPDATE jobs SET status='failed',lease_token=NULL,lease_expires_at=NULL,retry_after=NULL,
      error_code='fact_check_superseded_policy',updated_at=? WHERE id=? AND stage='fact_check' AND status IN ('queued','processing') AND policy_snapshot_json IS ?`)
      .bind(nowText,active.id,active.snapshot).run();
    const stillActive = await env.DB.prepare(`SELECT id FROM jobs WHERE article_id=? AND revision_id=? AND stage='fact_check' AND status IN ('queued','processing') LIMIT 1`).bind(articleId,row.revisionId).first<{id:string}>();
    if (stillActive) return 'already_active';
  }
  try{await env.DB.prepare(`INSERT INTO jobs (id,article_id,revision_id,stage,status,policy_snapshot_json,input_hash,created_at,updated_at)
    SELECT ?,a.id,v.id,'fact_check','queued',?,?,?,? FROM articles a JOIN article_versions v ON v.id=a.current_version_id AND v.article_id=a.id WHERE a.id=? AND v.id=? AND v.input_hash=?`)
    .bind(crypto.randomUUID(),snapshot,row.inputHash,nowText,nowText,articleId,row.revisionId,row.inputHash).run();}
  catch(error){const concurrent=await env.DB.prepare(`SELECT id FROM jobs WHERE article_id=? AND revision_id=? AND stage='fact_check' AND status IN ('queued','processing') LIMIT 1`).bind(articleId,row.revisionId).first<{id:string}>();if(concurrent)return 'already_active';throw error}
  return 'queued';
}

export async function requestCleanup(env: Env, articleId: string, now = new Date()): Promise<'queued' | 'already_active' | 'missing' | 'deleting'> {
  const nowText = now.toISOString();
  const row = await env.DB.prepare(`SELECT a.current_version_id AS revisionId, v.input_hash AS inputHash, v.capture_id AS captureId
    FROM articles a JOIN article_versions v ON v.id = a.current_version_id AND v.article_id = a.id
    WHERE a.id = ? AND NOT EXISTS (SELECT 1 FROM article_deletions d WHERE d.article_id = a.id AND d.state IN ('pending','failed'))`)
    .bind(articleId).first<{ revisionId: string; inputHash: string; captureId: string }>();
  if (!row) {
    const exists = await env.DB.prepare('SELECT id FROM articles WHERE id = ?').bind(articleId).first<{ id: string }>();
    return exists ? 'deleting' : 'missing';
  }
  const categories = await env.DB.prepare('SELECT name FROM categories ORDER BY name').all<{ name: string }>();
  const snapshot = JSON.stringify({ version: READER_POLICY_VERSION, promptVersion: CLEANUP_PROMPT_VERSION, promptHash: CLEANUP_PROMPT_HASH,
    categories: categories.results.map(category => category.name), preferences: [] });
  const active = await env.DB.prepare(`SELECT id, policy_snapshot_json AS snapshot FROM jobs WHERE article_id = ? AND revision_id = ? AND input_hash = ?
    AND stage = 'cleanup' AND status IN ('queued','processing') ORDER BY created_at DESC, id DESC LIMIT 1`)
    .bind(articleId, row.revisionId, row.inputHash).first<{ id: string; snapshot: string | null }>();
  if (active?.snapshot === snapshot) return 'already_active';
  if (active) await env.DB.prepare(`UPDATE jobs SET status = 'failed', lease_token = NULL, lease_expires_at = NULL, retry_after = NULL,
    error_code = 'cleanup_superseded_policy', updated_at = ? WHERE id = ? AND stage = 'cleanup' AND status IN ('queued','processing') AND policy_snapshot_json IS ?`)
    .bind(nowText, active.id, active.snapshot).run();
  const id = crypto.randomUUID();
  try {
    const result = await env.DB.prepare(`INSERT INTO jobs (id, article_id, capture_id, revision_id, stage, status, input_hash, policy_snapshot_json, created_at, updated_at)
      SELECT ?, a.id, v.capture_id, v.id, 'cleanup', 'queued', v.input_hash, ?, ?, ?
      FROM articles a JOIN article_versions v ON v.id = a.current_version_id AND v.article_id = a.id
      WHERE a.id = ? AND v.id = ? AND v.input_hash = ?
        AND NOT EXISTS (SELECT 1 FROM article_deletions d WHERE d.article_id = a.id AND d.state IN ('pending','failed'))
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.article_id = a.id AND j.revision_id = v.id AND j.input_hash = v.input_hash
          AND j.stage = 'cleanup' AND j.status IN ('queued','processing'))`)
      .bind(id, snapshot, nowText, nowText, articleId, row.revisionId, row.inputHash).run();
    if ((result.meta?.changes ?? 0) === 1) return 'queued';
  } catch {
    // A concurrent owner request may have inserted the identical job.
  }
  const concurrent = await env.DB.prepare(`SELECT id FROM jobs WHERE article_id = ? AND revision_id = ? AND input_hash = ?
    AND stage = 'cleanup' AND status IN ('queued','processing') AND policy_snapshot_json = ? LIMIT 1`)
    .bind(articleId, row.revisionId, row.inputHash, snapshot).first<{ id: string }>();
  return concurrent ? 'already_active' : 'missing';
}

export async function completeJob(env: Env, jobId: string, completion: Completion, now = new Date()): Promise<boolean> {
  const stage = await stageFor(env, jobId);
  if (!['cleanup', 'fact_check'].includes(stage)) return false;
  const timestamp = now.toISOString();
  const provenance = JSON.stringify({ ...(completion.provenance ?? {}), jobId });
  const result = JSON.stringify(completion.result);
  const assessments = JSON.stringify(completion.assessments ?? []);
  // Both writes are conditional on the same live lease, revision and hash. D1 batch commits
  // them atomically; the run id and lease status make a repeated request non-publishing.
  const insert = env.DB.prepare(`INSERT INTO analysis_runs
    (id, revision_id, stage, status, input_hash, provenance_json, result_json, assessments_json, created_at)
    SELECT ?, j.revision_id, j.stage, 'accepted', j.input_hash, ?, ?, ?, ? FROM jobs j
    JOIN articles a ON a.id = j.article_id AND a.current_version_id = j.revision_id
    WHERE j.id = ? AND j.status = 'processing' AND j.lease_token = ? AND j.lease_expires_at > ?
      AND j.revision_id = ? AND j.input_hash = ? AND j.stage = ?
      AND NOT EXISTS (SELECT 1 FROM analysis_runs WHERE id = ?)`)
    .bind(completion.runId, provenance, result, assessments, timestamp, jobId, completion.leaseToken, timestamp, completion.revisionId, completion.inputHash, stage, completion.runId);
  const update = env.DB.prepare(`UPDATE jobs SET status = 'ready', lease_token = NULL, lease_expires_at = NULL,
    error_code = NULL, updated_at = ? WHERE id = ? AND status = 'processing' AND lease_token = ?
      AND lease_expires_at > ? AND revision_id = ? AND input_hash = ? AND EXISTS
      (SELECT 1 FROM analysis_runs WHERE id = ? AND status = 'accepted' AND revision_id = jobs.revision_id AND stage = jobs.stage AND input_hash = jobs.input_hash AND json_extract(provenance_json, '$.jobId') = jobs.id)
      AND EXISTS (SELECT 1 FROM articles WHERE id = jobs.article_id AND current_version_id = jobs.revision_id)`)
    .bind(timestamp, jobId, completion.leaseToken, timestamp, completion.revisionId, completion.inputHash, completion.runId);
  if ('batch' in env.DB && typeof (env.DB as unknown as { batch?: unknown }).batch === 'function') {
    const results = await (env.DB as unknown as { batch(statements: unknown[]): Promise<{ meta?: { changes?: number } }[]> }).batch([insert, update]);
    return (results?.[1]?.meta?.changes ?? 0) === 1;
  }
  await insert.run();
  const updated = await update.run();
  return (updated.meta?.changes ?? 0) === 1;
}

async function stageFor(env: Env, jobId: string): Promise<string> {
  const row = await env.DB.prepare('SELECT stage FROM jobs WHERE id = ?').bind(jobId).first<{ stage: string }>();
  return row?.stage ?? '';
}

export async function failJob(env: Env, jobId: string, token: string, code: string, retryAfterSeconds?: number, now = new Date()): Promise<boolean> {
  const timestamp = now.toISOString();
  const row = await env.DB.prepare('SELECT attempt FROM jobs WHERE id = ? AND status = \'processing\' AND lease_token = ? AND lease_expires_at > ?')
    .bind(jobId, token, timestamp).first<{ attempt: number }>();
  if (!row) return false;
  const stagePaused = code.startsWith('cleanup_paused:') || code.startsWith('codex_') || ['responses_authentication_failed', 'responses_backend_configuration_required', 'fact_check_backend_configuration_required', 'fact_check_policy_snapshot_unavailable', 'fact_check_input_client_not_configured'].includes(code);
  const delay = stagePaused ? 0 : Math.max(retryDelay(row.attempt), Number.isFinite(retryAfterSeconds) ? Math.max(0, retryAfterSeconds!) * 1000 : 0);
  const terminal = !stagePaused && row.attempt >= 3;
  const result = await env.DB.prepare(`UPDATE jobs SET status = ?, lease_token = NULL, lease_expires_at = NULL,
    attempt = CASE WHEN ? = 1 THEN MAX(0, attempt - 1) ELSE attempt END,
    retry_after = ?, error_code = ?, updated_at = ? WHERE id = ? AND status = 'processing' AND lease_token = ? AND lease_expires_at > ?`)
    .bind(terminal ? 'failed' : 'queued', stagePaused ? 1 : 0, stagePaused ? null : new Date(now.getTime() + delay).toISOString(), code.slice(0, 100), timestamp, jobId, token, timestamp).run();
  return (result.meta?.changes ?? 0) === 1;
}

export async function readJobInput(env: Env, jobId: string, token: string, now = new Date()): Promise<unknown | null> {
  return env.DB.prepare(`SELECT c.id AS captureId, c.submitted_url AS submittedUrl, c.captured_at AS capturedAt,
    c.forwarded_text AS forwardedText, c.media_json AS mediaJson, j.stage, j.attempt
    FROM jobs j JOIN captures c ON c.id = j.capture_id
    WHERE j.id = ? AND j.lease_token = ? AND j.status = 'processing' AND j.lease_expires_at > ?`)
    .bind(jobId, token, now.toISOString()).first<Record<string, unknown>>();
}

/** An analysis lease receives only its assigned immutable revision, never another article. */
export async function readLeasedArticle(env: Env, jobId: string, token: string, now = new Date()): Promise<Record<string, unknown> | null> {
  return env.DB.prepare(`SELECT j.article_id AS articleId, j.revision_id AS revisionId, j.input_hash AS inputHash,
    v.document_json AS documentJson, v.title, v.generated_title AS generatedTitle, v.source_name AS sourceName, v.author, v.published_at AS publishedAt, v.source_url AS sourceUrl, v.canonical_url AS canonicalUrl,
    j.policy_snapshot_json AS policySnapshotJson
    FROM jobs j JOIN articles a ON a.id = j.article_id AND a.current_version_id = j.revision_id
    JOIN article_versions v ON v.id = j.revision_id AND v.article_id = j.article_id AND v.input_hash = j.input_hash
    WHERE j.id = ? AND j.stage IN ('cleanup','fact_check') AND j.lease_token = ? AND j.status = 'processing' AND j.lease_expires_at > ?`)
    .bind(jobId, token, now.toISOString()).first<Record<string, unknown>>();
}

/** Original Telegram envelope is available only on an active capture lease and is never
 * added to the ordinary processor input packet. The laptop archives it as inert JSON. */
export async function readLeasedCaptureArchive(env: Env, jobId: string, token: string, now = new Date()): Promise<unknown | null> {
  return env.DB.prepare(`SELECT c.id AS captureId, c.submitted_url AS submittedUrl, c.captured_at AS capturedAt,
    c.telegram_message_id AS telegramMessageId, c.forwarded_text AS forwardedText, c.media_json AS mediaJson,
    c.raw_update_json AS rawUpdateJson
    FROM jobs j JOIN captures c ON c.id = j.capture_id
    WHERE j.id = ? AND j.lease_token = ? AND j.status = 'processing' AND j.lease_expires_at > ?`)
    .bind(jobId, token, now.toISOString()).first<Record<string, unknown>>();
}

export async function handleProcessorRoute(request: Request, env: Env, path: string, now = new Date()): Promise<Response> {
  const denial = processorAuth(request, env);
  if (denial) return denial;
  if (path === '/api/processor/diagnostics' && request.method === 'POST') return ingestDiagnostics(request, env, now);
  if (path === '/api/processor/claim' && request.method === 'POST') {
    const payload = await body(request);
    if (!payload) return jsonError('Invalid JSON', 400);
    const stages = Array.isArray(payload.stages) && payload.stages.every((stage) => typeof stage === 'string') ? payload.stages as string[] : undefined;
    const requestedVersions = payload.supportedCleanupPromptVersions;
    let supportedVersions: readonly string[];
    if (requestedVersions === undefined) supportedVersions = ['cleanup-v1'];
    else if (!Array.isArray(requestedVersions) || requestedVersions.length > SUPPORTED_CLEANUP_PROMPT_VERSIONS.length ||
      !requestedVersions.every((version) => typeof version === 'string' && (SUPPORTED_CLEANUP_PROMPT_VERSIONS as readonly string[]).includes(version)) ||
      new Set(requestedVersions).size !== requestedVersions.length) return jsonError('Invalid cleanup prompt capabilities', 400);
    else supportedVersions = requestedVersions as string[];
    const lease = await claimJob(env, now, crypto.randomUUID(), stages, supportedVersions);
    if (lease?.stage === 'capture' && lease.captureId) await syncCaptureFeedback(env, lease.captureId).catch(() => undefined);
    else if (!lease) await repairCaptureFeedback(env).catch(() => undefined);
    return Response.json(lease, { headers: { 'cache-control': 'no-store' } });
  }
  const media = path.match(/^\/api\/processor\/captures\/([A-Za-z0-9_-]+)\/media\/([^/]+)$/);
  if (media && request.method === 'GET') return proxyTelegramMedia(request, env, media[1], decodeURIComponent(media[2]));
  const input = path.match(/^\/api\/processor\/jobs\/([A-Za-z0-9_-]+)\/input$/);
  if (input && request.method === 'GET') {
    const token = request.headers.get('x-job-lease-token');
    if (!token) return jsonError('A lease token is required', 401);
    const value = await readJobInput(env, input[1], token, now);
    return value ? Response.json(value, { headers: { 'cache-control': 'no-store' } }) : jsonError('Lease is stale or input is unavailable', 409);
  }
  const archive = path.match(/^\/api\/processor\/jobs\/([A-Za-z0-9_-]+)\/capture$/);
  if (archive && request.method === 'GET') {
    const token = request.headers.get('x-job-lease-token');
    if (!token) return jsonError('A lease token is required', 401);
    const value = await readLeasedCaptureArchive(env, archive[1], token, now);
    return value ? Response.json(value, { headers: { 'cache-control': 'no-store' } }) : jsonError('Lease is stale or capture is unavailable', 409);
  }
  const article = path.match(/^\/api\/processor\/jobs\/([A-Za-z0-9_-]+)\/article$/);
  if (article && request.method === 'GET') {
    const token = request.headers.get('x-job-lease-token');
    if (!token) return jsonError('A lease token is required', 401);
    const value = await readLeasedArticle(env, article[1], token, now);
    if (!value) return jsonError('Analysis lease is stale or revision/hash/policy snapshot is unavailable', 409);
    try { value.policySnapshot = JSON.parse(String(value.policySnapshotJson)); } catch { return jsonError('Cleanup policy snapshot is invalid', 409); }
    delete value.policySnapshotJson;
    value.generatedTitle = value.generatedTitle === 1;
    return Response.json(value, { headers: { 'cache-control': 'no-store' } });
  }
  const source = path.match(/^\/api\/processor\/jobs\/([A-Za-z0-9_-]+)\/source$/);
  if (source && request.method === 'POST') {
    const payload = await body(request);
    if (!payload) return jsonError('Invalid JSON', 400);
    const result = await publishSource(env, source[1], payload, now, () => new Date());
    if ((result === 'ok' || result === 'source_storage_limit') && env.TELEGRAM_BOT_TOKEN?.trim()) {
      try {
        const capture = await env.DB.prepare("SELECT capture_id AS captureId FROM jobs WHERE id = ? AND stage = 'capture'").bind(source[1]).first<{ captureId: string | null }>();
        if (capture?.captureId) await syncCaptureFeedback(env, capture.captureId);
      } catch { /* Telegram feedback is best effort after source publication. */ }
    }
    return result === 'ok' ? Response.json({ ok: true }) : result === 'source_storage_limit' ? Response.json({ ok: true, status: 'failed', errorCode: 'source_storage_limit', archiveAvailable: true }) : jsonError(result === 'invalid' ? 'Invalid source publication' : result === 'unavailable' ? 'Source storage is not configured' : 'Lease is stale', result === 'invalid' ? 400 : result === 'unavailable' ? 503 : 409);
  }
  const match = path.match(/^\/api\/processor\/jobs\/([A-Za-z0-9_-]+)\/(heartbeat|complete|fail)$/);
  if (!match || request.method !== 'POST') return jsonError('Not found', 404);
  const payload = await body(request);
  if (!payload) return jsonError('Invalid JSON', 400);
  const token = leaseToken(payload);
  if (!token) return jsonError('A lease token is required', 400);
  if (match[2] === 'heartbeat') return await heartbeatJob(env, match[1], token, now) ? Response.json({ ok: true }) : jsonError('Lease is stale', 409);
  if (match[2] === 'fail') {
    const code = typeof payload.errorCode === 'string' ? payload.errorCode : 'processing_failed';
    const seconds = typeof payload.retryAfterSeconds === 'number' ? payload.retryAfterSeconds : undefined;
    const accepted = await failJob(env, match[1], token, code, seconds, now);
    if (accepted && env.TELEGRAM_BOT_TOKEN?.trim()) {
      try {
        const capture = await env.DB.prepare("SELECT capture_id AS captureId FROM jobs WHERE id = ? AND stage = 'capture'").bind(match[1]).first<{ captureId: string | null }>();
        if (capture?.captureId) await syncCaptureFeedback(env, capture.captureId);
      } catch { /* Telegram feedback is best effort after a failure was recorded. */ }
    }
    return accepted ? Response.json({ ok: true }) : jsonError('Lease is stale', 409);
  }
  if (typeof payload.revisionId !== 'string' || typeof payload.inputHash !== 'string' || typeof payload.runId !== 'string') return jsonError('Completion envelope is incomplete', 400);
  if (payload.result === undefined) return jsonError('Completion result is required', 400);
  const accepted = await completeJob(env, match[1], { leaseToken: token, revisionId: payload.revisionId, inputHash: payload.inputHash,
    runId: payload.runId, result: payload.result, assessments: Array.isArray(payload.assessments) ? payload.assessments : [],
    provenance: payload.provenance && typeof payload.provenance === 'object' ? payload.provenance as Record<string, unknown> : {} }, now);
  return accepted ? Response.json({ ok: true }) : jsonError('Lease, revision or input is stale, or stage is not implemented', 409);
}
