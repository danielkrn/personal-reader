import { resolve } from 'node:path';
import { createDiagnosticSink } from '../src/processor/diagnostic-log.ts';
import { runRestore } from './restore.ts';
import { withWranglerConfig, restoreTransport } from './wrangler-transport.ts';

const diagnostics = createDiagnosticSink({
  url: process.env.READER_DIAGNOSTICS_URL ?? process.env.READER_PROCESSOR_URL,
  token: process.env.READER_DIAGNOSTICS_TOKEN ?? process.env.READER_PROCESSOR_TOKEN,
  spoolDirectory: process.env.READER_DIAGNOSTICS_DIRECTORY ?? resolve('.reader-data/diagnostics'),
});
const startedAt = Date.now();
await diagnostics.record({ stage: 'restore', kind: 'stage_started', severity: 'info', code: 'restore_started' });

try {
  const directory = process.argv[2];
  if (!directory) throw new Error('Usage: npm run restore -- <directory>');
  const accountId = process.env.READER_RESTORE_ACCOUNT_ID;
  const bucket = process.env.READER_RESTORE_BUCKET;
  const databaseId = process.env.READER_RESTORE_DATABASE_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !bucket || !databaseId || !token) throw new Error('Set READER_RESTORE_ACCOUNT_ID, READER_RESTORE_BUCKET, READER_RESTORE_DATABASE_ID and CLOUDFLARE_API_TOKEN locally');
  if (process.env.CLOUDFLARE_ACCOUNT_ID !== accountId) throw new Error('CLOUDFLARE_ACCOUNT_ID must match READER_RESTORE_ACCOUNT_ID');
  await withWranglerConfig(accountId, bucket, async (configPath) => {
    const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;
    const query = async (sql: string, params: unknown[]) => {
      const response = await fetch(endpoint, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ sql, params }) });
      if (!response.ok) throw new Error(`D1 request failed: HTTP ${response.status}`);
      const result = await response.json() as { success: boolean; errors?: { message: string }[]; result?: { results?: unknown[] }[] };
      if (!result.success) throw new Error(`D1 query failed: ${result.errors?.[0]?.message ?? 'unknown error'}`);
      return result.result?.[0]?.results ?? [];
    };
    const verifyBucket = async () => {
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/r2/buckets`, { headers: { authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error(`R2 bucket preflight failed: HTTP ${response.status}`);
      const result = await response.json() as { success: boolean; errors?: { message: string }[]; result?: { buckets?: { name: string }[] } };
      if (!result.success) throw new Error(`R2 bucket preflight failed: ${result.errors?.[0]?.message ?? 'unknown error'}`);
      if (!result.result?.buckets?.some((item) => item.name === bucket)) throw new Error(`R2 bucket does not exist in the selected account: ${bucket}`);
    };
    const transport = await restoreTransport(configPath, bucket, query, verifyBucket);
    const result = await runRestore({ directory, accountId, bucket, databaseId, transport });
    console.log(`Restore completed (${result.records} rows, ${result.objects} objects).`);
  }, { includeD1: false });
  await diagnostics.record({ stage: 'restore', kind: 'stage_completed', severity: 'info', code: 'restore_completed', durationMs: Date.now() - startedAt });
} catch (error) {
  await diagnostics.record({ stage: 'restore', kind: 'stage_failed', severity: 'error', code: 'restore_failed', durationMs: Date.now() - startedAt });
  throw error;
} finally {
  await diagnostics.flush().catch(() => undefined);
}
