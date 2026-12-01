import type { Env } from '../shared/contracts.ts';
import { parseDiagnosticEvent, type DiagnosticEvent, type DiagnosticSummary, type DiagnosticsResponse } from '../shared/diagnostics.ts';

const MAX_BATCH = 100;
const MAX_BODY_BYTES = 96_000;
const jsonError = (error: string, status: number) => Response.json({ error }, { status, headers: { 'cache-control': 'no-store' } });
const noStore = { 'cache-control': 'private, no-store' };

function safeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export async function ingestDiagnostics(request: Request, env: Env, now = new Date()): Promise<Response> {
  const length = Number(request.headers.get('content-length') ?? 0);
  if (length > MAX_BODY_BYTES) return jsonError('Diagnostic batch exceeds limit', 413);
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return jsonError('Expected application/json', 415);
  let payload: unknown;
  try { payload = await request.json(); } catch { return jsonError('Invalid JSON', 400); }
  const events = payload && typeof payload === 'object' && !Array.isArray(payload) ? (payload as Record<string, unknown>).events : null;
  if (!Array.isArray(events) || !events.length || events.length > MAX_BATCH || new TextEncoder().encode(JSON.stringify(payload)).byteLength > MAX_BODY_BYTES) return jsonError('Invalid diagnostic batch', 400);
  const parsed = events.map(parseDiagnosticEvent);
  if (parsed.some((event) => !event)) return jsonError('Invalid diagnostic event', 400);
  const timestamp = now.toISOString();
  const statements = (parsed as DiagnosticEvent[]).map((event) => env.DB.prepare(`INSERT OR IGNORE INTO diagnostic_events
    (id,event_at,stage,kind,severity,code,job_id,article_id,revision_id,run_id,attempt,model,backend,duration_ms,input_tokens,output_tokens,cached_input_tokens,usage_status,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(event.id,event.eventAt,event.stage,event.kind,event.severity,event.code,
      event.jobId ?? null,event.articleId ?? null,event.revisionId ?? null,event.runId ?? null,event.attempt ?? null,event.model ?? null,event.backend ?? null,
      event.durationMs ?? null,event.inputTokens ?? null,event.outputTokens ?? null,event.cachedInputTokens ?? null,event.usageStatus ?? 'unknown',timestamp));
  if ('batch' in env.DB && typeof (env.DB as unknown as { batch?: unknown }).batch === 'function') {
    await (env.DB as unknown as { batch(statements: unknown[]): Promise<unknown> }).batch(statements);
  } else for (const statement of statements) await statement.run();
  return Response.json({ accepted: parsed.length }, { headers: noStore });
}

export async function writeDiagnosticEvent(env: Env, draft: Omit<DiagnosticEvent, 'id'|'eventAt'>): Promise<void> {
  const event = parseDiagnosticEvent({ ...draft, id: crypto.randomUUID(), eventAt: new Date().toISOString() });
  if (!event) return;
  await env.DB.prepare(`INSERT OR IGNORE INTO diagnostic_events
    (id,event_at,stage,kind,severity,code,job_id,article_id,revision_id,run_id,attempt,model,backend,duration_ms,input_tokens,output_tokens,cached_input_tokens,usage_status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(event.id,event.eventAt,event.stage,event.kind,event.severity,event.code,
      event.jobId??null,event.articleId??null,event.revisionId??null,event.runId??null,event.attempt??null,event.model??null,event.backend??null,
      event.durationMs??null,event.inputTokens??null,event.outputTokens??null,event.cachedInputTokens??null,event.usageStatus??'unknown').run();
}

async function summary(db: Env['DB'], articleId?: string, stage?: string): Promise<DiagnosticSummary> {
  const filters: string[] = [];
  const params: string[] = [];
  if (articleId) { filters.push('(article_id = ? OR job_id IN (SELECT id FROM jobs WHERE article_id = ?))'); params.push(articleId, articleId); }
  if (stage) { filters.push('stage = ?'); params.push(stage); }
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  const rows = await db.prepare(`SELECT id,run_id,kind,usage_status,input_tokens,output_tokens,cached_input_tokens FROM diagnostic_events ${where ? `${where} AND` : 'WHERE'} kind LIKE 'model_%' ORDER BY event_at,id`)
    .bind(...params).all<{id:string;run_id:string|null;kind:string;usage_status:string;input_tokens:number|null;output_tokens:number|null;cached_input_tokens:number|null}>();
  const runs = new Map<string,{usage:'reported'|'partial'|'unknown';failed:boolean;input:number|null;output:number|null;cached:number|null}>();
  for (const row of rows.results ?? []) {
    if (!row.run_id) continue;
    let run = runs.get(row.run_id);
    if (!run) { run = { usage: 'unknown', failed: false, input: null, output: null, cached: null }; runs.set(row.run_id, run); }
    if (row.kind === 'model_run_failed') run.failed = true;
    if (row.kind === 'model_usage') {
      run.usage = row.usage_status === 'reported' ? 'reported' : row.usage_status === 'unknown' ? 'unknown' : 'partial';
      run.input = safeNumber(row.input_tokens); run.output = safeNumber(row.output_tokens); run.cached = safeNumber(row.cached_input_tokens);
    }
  }
  const list = [...runs.values()];
  const legacyFilters = [`stage IN ('cleanup','fact_check')`];
  const legacyParams: string[] = [];
  if (articleId) { legacyFilters.push('revision_id IN (SELECT id FROM article_versions WHERE article_id = ?)'); legacyParams.push(articleId); }
  if (stage) { legacyFilters.push('stage = ?'); legacyParams.push(stage); }
  const legacy = await db.prepare(`SELECT id FROM analysis_runs WHERE ${legacyFilters.join(' AND ')}`).bind(...legacyParams).all<{id:string}>();
  const diagnosticRunIds = new Set(runs.keys());
  const legacyUnknownRuns = (legacy.results ?? []).filter((row) => !diagnosticRunIds.has(row.id)).length;
  const sumField = (field: 'input'|'output'|'cached'): number|null => legacyUnknownRuns === 0 && list.every((r) => r.usage === 'reported' && r[field] !== null)
    ? list.reduce((sum,r) => sum + (r[field] ?? 0), 0) : null;
  const reportedRuns = list.filter((r) => r.usage === 'reported').length;
  const partialRuns = list.filter((r) => r.usage === 'partial').length;
  const unknownRuns = list.filter((r) => r.usage === 'unknown').length + legacyUnknownRuns;
  const failedRuns = list.filter((r) => r.failed).length;
  const inputTokens = sumField('input'), outputTokens = sumField('output'), cachedInputTokens = sumField('cached');
  const totalTokens = inputTokens === null || outputTokens === null ? null : inputTokens + outputTokens;
  const recordedInputTokens = list.reduce((sum,r) => sum + (r.input ?? 0), 0);
  const recordedOutputTokens = list.reduce((sum,r) => sum + (r.output ?? 0), 0);
  const recordedCachedInputTokens = list.reduce((sum,r) => sum + (r.cached ?? 0), 0);
  const recordedTotalTokens = recordedInputTokens + recordedOutputTokens;
  return { inputTokens, outputTokens, cachedInputTokens, totalTokens, recordedInputTokens, recordedOutputTokens, recordedCachedInputTokens, recordedTotalTokens,
    reportedRuns, partialRuns, unknownRuns, failedRuns, legacyUnknownRuns };
}

export async function readDiagnostics(env: Env, url: URL, exported = false): Promise<Response> {
  const requested = Number(url.searchParams.get('limit') ?? 100);
  const limit = Number.isFinite(requested) ? Math.min(500, Math.max(1, Math.floor(requested))) : 100;
  const articleId = url.searchParams.get('articleId')?.slice(0,120) || undefined;
  const stage = url.searchParams.get('stage') || undefined;
  const level = url.searchParams.get('level') || undefined;
  const filters: string[] = [];
  const params: (string|number)[] = [];
  if (articleId) { filters.push('(article_id = ? OR job_id IN (SELECT id FROM jobs WHERE article_id = ?))'); params.push(articleId, articleId); }
  if (stage) { filters.push('stage = ?'); params.push(stage); }
  if (level && ['debug','info','warning','error'].includes(level)) { filters.push('severity = ?'); params.push(level); }
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  const maxExport = 5000;
  const [result, count] = await Promise.all([
    env.DB.prepare(`SELECT id,event_at AS eventAt,stage,kind,severity,code,job_id AS jobId,article_id AS articleId,revision_id AS revisionId,run_id AS runId,attempt,model,backend,duration_ms AS durationMs,input_tokens AS inputTokens,output_tokens AS outputTokens,cached_input_tokens AS cachedInputTokens,usage_status AS usageStatus FROM diagnostic_events ${where} ORDER BY event_at DESC,id DESC LIMIT ?`)
      .bind(...params, exported ? maxExport : limit).all<DiagnosticEvent>(),
    env.DB.prepare(`SELECT count(*) AS total FROM diagnostic_events ${where}`).bind(...params).first<{total:number}>(),
  ]);
  const response: DiagnosticsResponse = { events: result.results ?? [], summary: await summary(env.DB, articleId, stage) };
  const totalEvents = safeNumber(count?.total) ?? 0;
  return Response.json(exported ? { ...response, truncated: totalEvents > maxExport, limit: maxExport, totalEvents } : { ...response, totalEvents },
    { headers: { ...noStore, ...(exported ? { 'content-disposition': 'attachment; filename="personal-reader-diagnostics.json"' } : {}) } });
}
