import type { CaptureStatus, D1Database, D1Statement, Env, ProcessingStatus } from '../shared/contracts.ts';

export async function listUnpublishedCaptures(db: D1Database): Promise<CaptureStatus[]> {
  const result = await db.prepare(`SELECT c.id, c.submitted_url AS submittedUrl, c.captured_at AS capturedAt, j.status, j.error_code AS errorCode
    FROM captures c JOIN jobs j ON j.id = (
      SELECT latest.id FROM jobs latest WHERE latest.capture_id = c.id AND latest.stage = 'capture'
      ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1
    )
    WHERE j.status IN ('queued', 'processing', 'failed')
      AND NOT EXISTS (SELECT 1 FROM article_versions v WHERE v.capture_id = c.id)
    ORDER BY c.captured_at DESC, c.id DESC LIMIT 50`).all<CaptureStatus>();
  return result.results.map((capture)=>capture.errorCode?capture:{id:capture.id,submittedUrl:capture.submittedUrl,capturedAt:capture.capturedAt,status:capture.status});
}

export interface SubmissionStatus {
  captureId: string;
  jobId: string;
  submittedUrl: string | null;
  capturedAt: string;
  status: ProcessingStatus;
  errorCode: string | null;
  articleId: string | null;
  articleUrl: string | null;
}

/** Includes published work, unlike the compact unpublished-capture list. */
export async function getCaptureStatus(db: D1Database, captureId: string): Promise<SubmissionStatus | null> {
  const row = await db.prepare(`SELECT c.id AS captureId, c.submitted_url AS submittedUrl, c.captured_at AS capturedAt,
    j.id AS jobId, j.status, j.error_code AS errorCode, a.id AS articleId
    FROM captures c JOIN jobs j ON j.id = (
      SELECT latest.id FROM jobs latest WHERE latest.capture_id = c.id AND latest.stage = 'capture'
      ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1
    ) LEFT JOIN articles a ON a.id = j.article_id
    WHERE c.id = ?`).bind(captureId).first<Omit<SubmissionStatus, 'articleUrl'>>();
  return row ? { ...row, articleUrl: row.articleId ? `/articles/${row.articleId}` : null } : null;
}

const submissionError = (error: string, status: number) => Response.json({ error }, { status, headers: { 'cache-control': 'private, no-store' } });
const MAX_SUBMISSION_BYTES = 16 * 1024;

async function submissionBody(request: Request): Promise<unknown | Response> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return submissionError('Expected application/json', 415);
  }
  if (Number(request.headers.get('content-length')) > MAX_SUBMISSION_BYTES) return submissionError('Submission exceeds 16 KiB', 413);
  const reader = request.body?.getReader();
  if (!reader) return submissionError('Invalid JSON', 400);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_SUBMISSION_BYTES) { await reader.cancel(); return submissionError('Submission exceeds 16 KiB', 413); }
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch { return submissionError('Invalid JSON', 400); }
  finally { reader.releaseLock(); }
}

function submissionUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\//i.test(value) || /[\s\u0000-\u001f\u007f]/.test(value)) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !!url.hostname && !url.username && !url.password;
  } catch { return false; }
}

/** The existing processor performs retrieval, extraction, publication and cleanup. */
export async function submitCapture(request: Request, env: Env): Promise<Response> {
  const payload = await submissionBody(request);
  if (payload instanceof Response) return payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      Object.keys(payload).length !== 1 || !Object.hasOwn(payload, 'url') ||
      !submissionUrl((payload as { url?: unknown }).url)) {
    return submissionError('Expected only url: an HTTP(S) URL without credentials, up to 8192 characters', 400);
  }
  const url = (payload as { url: string }).url;
  const key = request.headers.get('idempotency-key');
  if (key !== null && !/^[\x21-\x7e]{1,128}$/.test(key)) return submissionError('Idempotency-Key must be 1–128 printable ASCII characters without spaces', 400);
  const db = env.DB as D1Database & { batch?: (statements: D1Statement[]) => Promise<{ meta?: { changes?: number } }[]> };
  if (!db.batch) return submissionError('Atomic capture storage is unavailable', 503);
  const digest = key === null ? crypto.randomUUID() : Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))), byte => byte.toString(16).padStart(2, '0')).join('');
  const captureId = `api-${digest}`;
  const jobId = `${captureId}-capture`;
  const timestamp = new Date().toISOString();
  try {
    const inserted = await db.batch([
      db.prepare(`INSERT OR IGNORE INTO captures (id, submitted_url, captured_at, raw_update_json)
        VALUES (?, ?, ?, ?)`).bind(captureId, url, timestamp, JSON.stringify({ url })),
      db.prepare(`INSERT OR IGNORE INTO jobs (id, capture_id, stage, status)
        SELECT ?, id, 'capture', 'queued' FROM captures WHERE id = ? AND submitted_url = ?`)
        .bind(jobId, captureId, url),
    ]);
    const status = await getCaptureStatus(db, captureId);
    if (!status || status.submittedUrl !== url) return submissionError('Idempotency-Key belongs to a different or deleted submission; use a new key', 409);
    const duplicate = inserted[0].meta?.changes === 0;
    return Response.json({ ok: true, duplicate, ...status }, { status: duplicate ? 200 : 202,
      headers: { location: `/api/captures/${captureId}`, 'cache-control': 'private, no-store' } });
  } catch { return submissionError('Submission could not be persisted; retry with the same Idempotency-Key', 503); }
}
