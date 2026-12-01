import { createCaptureHandler } from './capture.ts';
import { createHttpProcessorClient, runSupervisor, type JobHandler } from './main.ts';
import { cleanupAvailability } from './codex.ts';
import { createCleanupHandler } from './cleanup.ts';
import { createFactCheckHandler } from './fact-check-handler.ts';
import { runDailyBackup } from './daily-backup.ts';
import { createDiagnosticSink } from './diagnostic-log.ts';
import { resolve } from 'node:path';

/** Starts the v1 local processor with the implemented capture stage. Later stages remain explicit. */
export async function runInitialProcessor(options: {
  serviceUrl: string;
  token: string;
  signal: AbortSignal;
  onStatus?: (status: 'running' | 'paused' | 'idle' | 'failed', detail?: string) => void;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  fetcher?: typeof fetch;
}): Promise<void> {
  const client = createHttpProcessorClient(options.serviceUrl, options.token, options.fetcher);
  const diagnostics = createDiagnosticSink({ url: process.env.READER_DIAGNOSTICS_URL ?? options.serviceUrl,
    token: process.env.READER_DIAGNOSTICS_TOKEN ?? options.token,
    spoolDirectory: process.env.READER_DIAGNOSTICS_DIRECTORY ?? resolve('.reader-data/diagnostics'), fetcher: options.fetcher });
  await diagnostics.record({ stage: 'startup', kind: 'notice', severity: 'info', code: 'processor_startup' });
  await diagnostics.flush();
  const handlers: Record<string, JobHandler> = { capture: createCaptureHandler(client, diagnostics) };
  const cleanupCapability = await cleanupAvailability();
  await diagnostics.record({ stage: 'preflight', kind: 'notice', severity: cleanupCapability.enabled ? 'info' : 'warning',
    code: cleanupCapability.enabled ? 'cleanup_preflight_ready' : 'cleanup_preflight_deferred' });
  if (cleanupCapability.enabled) handlers.cleanup = createCleanupHandler(client, diagnostics);
  const factEnabled = process.env.READER_FACT_CHECK_ENABLED === 'true' && !!process.env.READER_FACT_CHECK_MODEL && !!process.env.OPENAI_API_KEY;
  if (factEnabled) handlers.fact_check = createFactCheckHandler(client, diagnostics);
  else await diagnostics.record({ stage: 'preflight', kind: 'notice', severity: 'info', code: 'fact_check_not_enabled' });
  const detail = `${cleanupCapability.enabled ? 'cleanup_enabled' : `cleanup_deferred:${cleanupCapability.reason}`};${factEnabled ? 'fact_check_enabled' : 'fact_check_deferred:owner_feature_model_key_required'}`;
  const backupDirectory = process.env.READER_BACKUP_DIRECTORY?.trim();
  const backupController = new AbortController();
  const stopBackup = () => backupController.abort('processor_shutdown');
  options.signal.addEventListener('abort', stopBackup, { once: true });
  const backupLoop = backupDirectory ? runDailyBackup(backupDirectory, backupController.signal, (message) => {
    const complete = message.startsWith('backup_complete:');
    void diagnostics.record({ stage: 'backup', kind: complete ? 'stage_completed' : 'stage_failed', severity: complete ? 'info' : 'error', code: complete ? 'backup_complete' : 'backup_failed' });
    options.onStatus?.('running', complete ? 'backup_complete' : 'backup_failed');
  }) : Promise.resolve();
  if (!backupDirectory) {
    await diagnostics.record({ stage: 'preflight', kind: 'notice', severity: 'info', code: 'backup_not_configured' });
    options.onStatus?.('running', `${detail};backup_deferred:READER_BACKUP_DIRECTORY_not_set`);
  }
  try { await runSupervisor(client, handlers, { signal: options.signal, onStatus: options.onStatus, wait: options.wait, initialDetail: detail, diagnostics }); }
  finally { backupController.abort('processor_stopped'); options.signal.removeEventListener('abort', stopBackup); await backupLoop; await diagnostics.flush(); }
}
