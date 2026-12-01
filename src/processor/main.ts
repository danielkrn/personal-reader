import type { JobLease } from '../shared/contracts.ts';
import type { DiagnosticDraft, DiagnosticSink } from './diagnostic-log.ts';
import { SUPPORTED_CLEANUP_PROMPT_VERSIONS } from '../shared/reader-policy.ts';

export type JobResult = { revisionId: string; inputHash: string; runId: string; result: unknown; assessments?: unknown[]; provenance?: Record<string, unknown>; published?: boolean };
export type LeasedCaptureInput = { captureId: string; submittedUrl: string | null; capturedAt: string; forwardedText: string | null; mediaJson: string; rawUpdateJson: string };
export type JobHandler = (lease: JobLease, signal: AbortSignal) => Promise<JobResult>;
export type LeasedArticleInput = { articleId: string; revisionId: string; inputHash: string; documentJson: string; title: string; generatedTitle?: boolean; sourceName: string; author: string | null; publishedAt: string | null; sourceUrl: string; canonicalUrl?: string | null; policySnapshot: NonNullable<JobLease['policySnapshot']> };
export type ProcessorClient = {
  claim(signal: AbortSignal, stages?: string[]): Promise<JobLease | null>;
  heartbeat(lease: JobLease, signal: AbortSignal): Promise<boolean>;
  complete(lease: JobLease, result: JobResult, signal: AbortSignal): Promise<boolean>;
  fail(lease: JobLease, errorCode: string, retryAfterSeconds?: number, signal?: AbortSignal): Promise<boolean>;
  readCapture?(lease: JobLease, signal: AbortSignal): Promise<LeasedCaptureInput>;
  readArticle?(lease: JobLease, signal: AbortSignal): Promise<LeasedArticleInput>;
  readTelegramMedia?(lease: JobLease, fileId: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; contentType: string }>;
  publishSource?(lease: JobLease, payload: Record<string, unknown>, signal: AbortSignal): Promise<boolean>;
};

const codePrefixes = ['analysis_', 'api_', 'backup_', 'capture_', 'cleanup_', 'codex_', 'configuration_', 'extract_', 'fact_check_', 'http_', 'job_', 'lease_', 'model_', 'processor_', 'rate_', 'responses_', 'restore_', 'service_', 'source_', 'stage_', 'telegram_', 'authentication_'];
export function diagnosticCode(value: unknown): string {
  if (typeof value !== 'string') return 'stage_failed';
  const code = value.toLowerCase();
  return /^[a-z][a-z0-9_:-]{0,99}$/.test(code) && codePrefixes.some((prefix) => code.startsWith(prefix)) ? code : 'stage_failed';
}
async function writeDiagnostic(sink: DiagnosticSink | undefined, draft: DiagnosticDraft): Promise<void> {
  if (!sink) return;
  await sink.record(draft).catch(() => null);
}

export class ProcessorHttpError extends Error {
  constructor(readonly status: number, readonly errorCode: string, readonly retryAfterSeconds?: number) {
    super(errorCode);
    this.name = 'ProcessorHttpError';
  }
}

function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : undefined;
}

export function createHttpProcessorClient(baseUrl: string, token: string, fetcher: typeof fetch = fetch): ProcessorClient {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || !token.trim()) throw new Error('configuration_error');
  async function post<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await fetcher(new URL(path, base), { method: 'POST', signal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    if (!response.ok) {
      let errorCode = response.status === 401 ? 'authentication_failed' : response.status === 503 ? 'service_unavailable' : response.status === 409 ? 'lease_lost' : response.status === 429 ? 'rate_limited' : `http_${response.status}`;
      try {
        const payload = await response.clone().json() as { error?: unknown };
        if (response.status === 409) errorCode = 'lease_lost';
        else if (response.status === 503) {
          const detail = typeof payload.error === 'string' ? payload.error : '';
          if (detail === 'configuration_error' || /not configured/i.test(detail)) errorCode = 'configuration_error';
        } else if (typeof payload.error === 'string' && response.status !== 401) errorCode = payload.error;
      } catch { /* retain status-derived code */ }
      throw new ProcessorHttpError(response.status, errorCode, parseRetryAfter(response.headers.get('retry-after')));
    }
    return response.json() as Promise<T>;
  }
  async function get<T>(path: string, lease: JobLease, signal: AbortSignal): Promise<T> {
    const response = await fetcher(new URL(path, base), { method: 'GET', signal, headers: { authorization: `Bearer ${token}`, 'x-job-lease-token': lease.leaseToken } });
    if (!response.ok) throw new ProcessorHttpError(response.status, response.status === 409 ? 'lease_lost' : `http_${response.status}`, parseRetryAfter(response.headers.get('retry-after')));
    return response.json() as Promise<T>;
  }
  return {
    claim: (signal, stages) => post<JobLease | null>('/api/processor/claim', { stages: stages ?? [], supportedCleanupPromptVersions: SUPPORTED_CLEANUP_PROMPT_VERSIONS }, signal),
    heartbeat: async (lease, signal) => (await post<{ ok: boolean }>(`/api/processor/jobs/${encodeURIComponent(lease.id)}/heartbeat`, { leaseToken: lease.leaseToken }, signal)).ok,
    complete: async (lease, result, signal) => {
      const accepted = await post<{ ok: boolean }>(`/api/processor/jobs/${encodeURIComponent(lease.id)}/complete`, { ...result, leaseToken: lease.leaseToken }, signal);
      return accepted.ok;
    },
    fail: async (lease, errorCode, retryAfterSeconds, signal) => (await post<{ ok: boolean }>(`/api/processor/jobs/${encodeURIComponent(lease.id)}/fail`, { leaseToken: lease.leaseToken, errorCode, retryAfterSeconds }, signal)).ok,
    readCapture: (lease, signal) => get<LeasedCaptureInput>(`/api/processor/jobs/${encodeURIComponent(lease.id)}/capture`, lease, signal),
    readArticle: (lease, signal) => get<LeasedArticleInput>(`/api/processor/jobs/${encodeURIComponent(lease.id)}/article`, lease, signal),
    readTelegramMedia: async (lease, fileId, signal) => {
      const response = await fetcher(new URL(`/api/processor/captures/${encodeURIComponent(lease.captureId ?? '')}/media/${encodeURIComponent(fileId)}`, base), { method: 'GET', signal, headers: { authorization: `Bearer ${token}`, 'x-job-lease-token': lease.leaseToken } });
      if (!response.ok) throw new ProcessorHttpError(response.status, response.status === 409 ? 'lease_lost' : `http_${response.status}`, parseRetryAfter(response.headers.get('retry-after')));
      return { bytes: new Uint8Array(await response.arrayBuffer()), contentType: response.headers.get('content-type')?.split(';')[0].toLowerCase() ?? 'application/octet-stream' };
    },
    publishSource: async (lease, payload, signal) => (await post<{ ok: boolean }>(`/api/processor/jobs/${encodeURIComponent(lease.id)}/source`, { ...payload, leaseToken: lease.leaseToken }, signal)).ok,
  };
}

const heartbeatMs = 30_000;
const pollMs = 30_000;
const pauseCodes = new Set(['authentication_failed', 'configuration_error']);
const pauseStageCodes = new Set(['responses_authentication_failed', 'responses_backend_configuration_required', 'fact_check_backend_configuration_required', 'fact_check_policy_snapshot_unavailable', 'fact_check_input_client_not_configured']);
const pausesAnalysisStage = (code: string) => pauseStageCodes.has(code) || code.startsWith('cleanup_paused:') || code.startsWith('codex_');
const errorCode = (error: unknown) => error instanceof ProcessorHttpError ? error.errorCode : error instanceof Error ? error.message : 'processing_failed';
const retryAfter = (error: unknown) => error instanceof ProcessorHttpError ? error.retryAfterSeconds : undefined;
const pollingDelay = (seconds: number | undefined) => Math.max(pollMs, seconds === undefined ? 0 : seconds * 1000);

/** One serial worker loop. An empty/unimplemented stage is never reported as successful. */
export async function runSupervisor(client: ProcessorClient, handlers: Readonly<Record<string, JobHandler>>, options: {
  signal: AbortSignal;
  onStatus?: (status: 'running' | 'paused' | 'idle' | 'failed', detail?: string) => void;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  initialDetail?: string;
  diagnostics?: DiagnosticSink;
}): Promise<void> {
  const wait = options.wait ?? abortableWait;
  if (Object.keys(handlers).length === 0) { options.onStatus?.('paused', 'No processor stages are implemented'); return; }
  const pausedStages = new Set<string>();
  const pausedStageDetails = new Map<string, string>();
  const availabilityDetail = () => [options.initialDetail, ...pausedStageDetails.values()].filter(Boolean).join(';');
  options.onStatus?.('running', options.initialDetail);
  await writeDiagnostic(options.diagnostics, { stage: 'processor', kind: 'stage_started', severity: 'info', code: 'processor_started' });
  while (!options.signal.aborted) {
    const activeStages = Object.keys(handlers).filter((stage) => !pausedStages.has(stage));
    let lease: JobLease | null;
    try { lease = await client.claim(options.signal, activeStages); }
    catch (error) {
      const message = errorCode(error);
      await writeDiagnostic(options.diagnostics, { stage: 'processor', kind: 'stage_failed', severity: 'error', code: diagnosticCode(message) });
      options.onStatus?.(pauseCodes.has(message) ? 'paused' : 'failed', message);
      if (pauseCodes.has(message)) return;
      try { await wait(pollingDelay(retryAfter(error)), options.signal); } catch { if (options.signal.aborted) return; throw error; }
      continue;
    }
    if (!lease) {
      options.onStatus?.('idle', availabilityDetail());
      await options.diagnostics?.flush().catch(() => undefined);
      try { await wait(pollMs, options.signal); } catch { if (options.signal.aborted) return; throw new Error('processor_wait_failed'); }
      continue;
    }
    const stage = lease.stage === 'fact_check' || lease.stage === 'cleanup' ? lease.stage : 'capture';
    const startedAt = Date.now();
    await writeDiagnostic(options.diagnostics, { stage, kind: 'stage_started', severity: 'info', code: 'stage_started', jobId: lease.id,
      articleId: lease.articleId, revisionId: lease.revisionId, attempt: lease.attempt });
    const handler = handlers[lease.stage];
    if (!handler) {
      // Later extraction/model stages are deliberately not implemented in this milestone.
      await client.fail(lease, 'stage_not_implemented', undefined, options.signal).catch(() => false);
      options.onStatus?.('paused', `No handler for ${lease.stage}`);
      return;
    }
    const jobController = new AbortController();
    const abort = () => jobController.abort(options.signal.reason);
    options.signal.addEventListener('abort', abort, { once: true });
    const heartbeat = (async () => {
      while (!jobController.signal.aborted) {
        try { await wait(heartbeatMs, jobController.signal); } catch { return; }
        if (jobController.signal.aborted) return;
        try {
          if (!await client.heartbeat(lease!, options.signal)) { jobController.abort(new ProcessorHttpError(409, 'lease_lost')); return; }
        } catch (error) { jobController.abort(error); return; }
      }
    })();
    let shouldPause = false;
    let delaySeconds: number | undefined;
    try {
      const result = await handler(lease, jobController.signal);
      if (jobController.signal.aborted) throw jobController.signal.reason ?? new ProcessorHttpError(409, 'lease_lost');
      if (!result.published) {
        const publishStarted = Date.now();
        await writeDiagnostic(options.diagnostics, { stage: 'publish', kind: 'stage_started', severity: 'info', code: 'publish_started', jobId: lease.id,
          articleId: lease.articleId, revisionId: lease.revisionId, runId: result.runId, attempt: lease.attempt });
        let published: boolean;
        try { published = await client.complete(lease, result, options.signal); }
        catch (error) {
          await writeDiagnostic(options.diagnostics, { stage: 'publish', kind: 'stage_failed', severity: 'error', code: diagnosticCode(errorCode(error)), jobId: lease.id,
            articleId: lease.articleId, revisionId: lease.revisionId, runId: result.runId, attempt: lease.attempt, durationMs: Date.now() - publishStarted });
          throw error;
        }
        if (!published) {
          await writeDiagnostic(options.diagnostics, { stage: 'publish', kind: 'stage_failed', severity: 'warning', code: 'publish_stale_completion', jobId: lease.id,
            articleId: lease.articleId, revisionId: lease.revisionId, attempt: lease.attempt, durationMs: Date.now() - startedAt });
          options.onStatus?.('failed', 'stale_completion_rejected');
        } else await writeDiagnostic(options.diagnostics, { stage: 'publish', kind: 'stage_completed', severity: 'info', code: 'publish_completed', jobId: lease.id,
          articleId: lease.articleId, revisionId: lease.revisionId, runId: result.runId, attempt: lease.attempt, durationMs: Date.now() - publishStarted });
      } else await writeDiagnostic(options.diagnostics, { stage: 'publish', kind: 'stage_completed', severity: 'info', code: 'publish_already_acknowledged', jobId: lease.id,
        articleId: lease.articleId, revisionId: lease.revisionId, runId: result.runId, attempt: lease.attempt, durationMs: Date.now() - startedAt });
    } catch (error) {
      const cause = jobController.signal.aborted ? jobController.signal.reason ?? error : error;
      const message = errorCode(cause);
      await writeDiagnostic(options.diagnostics, { stage, kind: 'stage_failed', severity: 'error', code: diagnosticCode(message), jobId: lease.id,
        articleId: lease.articleId, revisionId: lease.revisionId, attempt: lease.attempt, durationMs: Date.now() - startedAt });
      delaySeconds = retryAfter(cause);
      if (pausesAnalysisStage(message) && lease.stage !== 'capture') {
        try {
          if (!await client.fail(lease, message.slice(0, 100), delaySeconds, options.signal)) throw new Error('lease_lost');
          pausedStages.add(lease.stage);
          pausedStageDetails.set(lease.stage, `${lease.stage}_paused:${message}`);
          options.onStatus?.('running', availabilityDetail());
        } catch (reportError) {
          const reportCode = errorCode(reportError);
          options.onStatus?.(pauseCodes.has(reportCode) ? 'paused' : 'failed', reportCode);
          if (pauseCodes.has(reportCode)) shouldPause = true;
        }
      }
      else if (pauseCodes.has(message)) { options.onStatus?.('paused', message); shouldPause = true; }
      else if (message === 'lease_lost') options.onStatus?.('failed', 'lease_lost');
      else if (!options.signal.aborted) {
        try { await client.fail(lease, message.slice(0, 100), delaySeconds, options.signal); }
        catch (reportError) {
          const reportCode = errorCode(reportError);
          delaySeconds = Math.max(delaySeconds ?? 0, retryAfter(reportError) ?? 0) || undefined;
          if (pauseCodes.has(reportCode)) { options.onStatus?.('paused', reportCode); shouldPause = true; }
          else if (reportCode === 'lease_lost') options.onStatus?.('failed', 'lease_lost');
          else options.onStatus?.('failed', `failure_report_unavailable:${reportCode}`);
        }
        if (!shouldPause) options.onStatus?.('failed', message);
      }
    } finally {
      jobController.abort();
      options.signal.removeEventListener('abort', abort);
      await heartbeat;
    }
    if (shouldPause) return;
    if (delaySeconds !== undefined) {
      try { await wait(pollingDelay(delaySeconds), options.signal); } catch { if (options.signal.aborted) return; throw new Error('processor_wait_failed'); }
    }
  }
}

function abortableWait(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const timer = setTimeout(done, milliseconds);
    function done() { signal.removeEventListener('abort', stop); resolve(); }
    function stop() { clearTimeout(timer); signal.removeEventListener('abort', stop); reject(signal.reason); }
    signal.addEventListener('abort', stop, { once: true });
  });
}
