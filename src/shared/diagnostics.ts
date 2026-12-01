export const diagnosticStages = ['startup', 'preflight', 'processor', 'capture', 'source_fetch', 'extract', 'source_store', 'cleanup', 'fact_check', 'publish', 'telegram_bridge', 'telegram_feedback', 'backup', 'restore', 'api'] as const;
export type DiagnosticStage = typeof diagnosticStages[number];
export type DiagnosticSeverity = 'debug' | 'info' | 'warning' | 'error';
export type DiagnosticUsageStatus = 'reported' | 'partial' | 'unknown';
export type DiagnosticEvent = {
  id: string;
  eventAt: string;
  stage: DiagnosticStage;
  kind: string;
  severity: DiagnosticSeverity;
  code: string;
  jobId?: string | null;
  articleId?: string | null;
  revisionId?: string | null;
  runId?: string | null;
  attempt?: number | null;
  model?: string | null;
  backend?: string | null;
  durationMs?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cachedInputTokens?: number | null;
  usageStatus?: DiagnosticUsageStatus;
};
export type DiagnosticSummary = {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  totalTokens: number | null;
  recordedInputTokens: number;
  recordedOutputTokens: number;
  recordedCachedInputTokens: number;
  recordedTotalTokens: number;
  reportedRuns: number;
  partialRuns: number;
  unknownRuns: number;
  failedRuns: number;
  legacyUnknownRuns: number;
};
export type DiagnosticsResponse = { events: DiagnosticEvent[]; summary: DiagnosticSummary };

const idPattern = /^[A-Za-z0-9_-]{1,120}$/;
const codePattern = /^[a-z][a-z0-9_:-]{0,99}$/;
const modelPattern = /^[A-Za-z0-9._-]{1,80}$/;
const backendPattern = /^[A-Za-z0-9._-]{1,40}$/;
const kinds = new Set(['stage_started', 'stage_completed', 'stage_failed', 'model_run_started', 'model_usage', 'model_run_completed', 'model_run_failed', 'notice']);
const severities = new Set<DiagnosticSeverity>(['debug', 'info', 'warning', 'error']);
const stages = new Set<string>(diagnosticStages);

export function parseDiagnosticEvent(value: unknown): DiagnosticEvent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const validOptionalId = (key: string) => row[key] === undefined || row[key] === null || typeof row[key] === 'string' && idPattern.test(row[key] as string);
  const validCount = (key: string) => row[key] === undefined || row[key] === null || Number.isSafeInteger(row[key]) && Number(row[key]) >= 0;
  if (typeof row.id !== 'string' || !idPattern.test(row.id) || typeof row.eventAt !== 'string' || !Number.isFinite(Date.parse(row.eventAt)) ||
    typeof row.stage !== 'string' || !stages.has(row.stage) || typeof row.kind !== 'string' || !kinds.has(row.kind) ||
    typeof row.severity !== 'string' || !severities.has(row.severity as DiagnosticSeverity) || typeof row.code !== 'string' || !codePattern.test(row.code) ||
    !['jobId', 'articleId', 'revisionId', 'runId'].every(validOptionalId) || !validCount('attempt') || !validCount('durationMs') ||
    !validCount('inputTokens') || !validCount('outputTokens') || !validCount('cachedInputTokens') ||
    row.model !== undefined && row.model !== null && (typeof row.model !== 'string' || !modelPattern.test(row.model)) ||
    row.backend !== undefined && row.backend !== null && (typeof row.backend !== 'string' || !backendPattern.test(row.backend)) ||
    row.usageStatus !== undefined && !['reported', 'partial', 'unknown'].includes(String(row.usageStatus))) return null;
  if (row.kind === 'model_usage' && !row.runId) return null;
  return {
    id: row.id as string, eventAt: row.eventAt as string, stage: row.stage as DiagnosticStage, kind: row.kind as string,
    severity: row.severity as DiagnosticSeverity, code: row.code as string,
    ...Object.fromEntries(['jobId', 'articleId', 'revisionId', 'runId', 'attempt', 'model', 'backend', 'durationMs', 'inputTokens', 'outputTokens', 'cachedInputTokens'].filter((key) => key in row).map((key) => [key, row[key]])),
    usageStatus: (row.usageStatus ?? 'unknown') as DiagnosticUsageStatus,
  } as DiagnosticEvent;
}
