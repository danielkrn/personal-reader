import { createCaptureHandler } from './capture.ts';
import { createHttpProcessorClient, runSupervisor, type JobHandler } from './main.ts';
import { cleanupAvailability } from './codex.ts';
import { createCleanupHandler } from './cleanup.ts';
import { createFactCheckHandler } from './fact-check-handler.ts';
import { runDailyBackup } from './daily-backup.ts';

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
  const handlers: Record<string, JobHandler> = { capture: createCaptureHandler(client) };
  const cleanupCapability = await cleanupAvailability();
  if (cleanupCapability.enabled) handlers.cleanup = createCleanupHandler(client);
  const factEnabled = process.env.READER_FACT_CHECK_ENABLED === 'true' && !!process.env.READER_FACT_CHECK_MODEL && !!process.env.OPENAI_API_KEY;
  if (factEnabled) handlers.fact_check = createFactCheckHandler(client);
  const detail = `${cleanupCapability.enabled ? 'cleanup_enabled' : `cleanup_deferred:${cleanupCapability.reason}`};${factEnabled ? 'fact_check_enabled' : 'fact_check_deferred:owner_feature_model_key_required'}`;
  const backupDirectory = process.env.READER_BACKUP_DIRECTORY?.trim();
  const backupController = new AbortController();
  const stopBackup = () => backupController.abort('processor_shutdown');
  options.signal.addEventListener('abort', stopBackup, { once: true });
  const backupLoop = backupDirectory ? runDailyBackup(backupDirectory, backupController.signal, (message) => options.onStatus?.('running', message)) : Promise.resolve();
  if (!backupDirectory) options.onStatus?.('running', `${detail};backup_deferred:READER_BACKUP_DIRECTORY_not_set`);
  try { await runSupervisor(client, handlers, { signal: options.signal, onStatus: options.onStatus, wait: options.wait, initialDetail: detail }); }
  finally { backupController.abort('processor_stopped'); options.signal.removeEventListener('abort', stopBackup); await backupLoop; }
}
