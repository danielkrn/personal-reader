import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

async function runCli(file: string, diagnosticsDirectory: string, argument: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, READER_DIAGNOSTICS_DIRECTORY: diagnosticsDirectory };
  for (const key of ['READER_DIAGNOSTICS_URL', 'READER_DIAGNOSTICS_TOKEN', 'READER_PROCESSOR_URL', 'READER_PROCESSOR_TOKEN',
    'READER_BACKUP_ACCOUNT_ID', 'READER_RESTORE_ACCOUNT_ID', 'READER_RESTORE_BUCKET', 'READER_RESTORE_DATABASE_ID', 'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) delete env[key];
  return spawnSync(process.execPath, [resolve('node_modules/vite-node/vite-node.mjs'), resolve(file), argument], { cwd: process.cwd(), env, encoding: 'utf8' });
}

async function readEvents(directory: string) {
  const files = (await readdir(directory)).filter((name) => name.endsWith('.json'));
  return Promise.all(files.map(async (name) => JSON.parse(await readFile(join(directory, name), 'utf8')) as Record<string, unknown>));
}

describe('backup and restore CLI diagnostics', () => {
  it('spools only generic backup stage metadata when a known preflight fails offline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reader-backup-cli-diagnostics-')); roots.push(root);
    const result = await runCli('scripts/backup-cli.ts', join(root, 'diagnostics'), join(root, 'backup-output'));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Set READER_BACKUP_ACCOUNT_ID');
    const events = (await readEvents(join(root, 'diagnostics'))).sort((a, b) => Number(b.kind === 'stage_started') - Number(a.kind === 'stage_started'));
    expect(events.map(({ stage, kind, severity, code }) => ({ stage, kind, severity, code }))).toEqual([
      { stage: 'backup', kind: 'stage_started', severity: 'info', code: 'backup_started' },
      { stage: 'backup', kind: 'stage_failed', severity: 'error', code: 'backup_failed' },
    ]);
    expect(events.every((event) => Object.keys(event).every((key) => ['id', 'eventAt', 'stage', 'kind', 'severity', 'code', 'usageStatus', 'durationMs'].includes(key)))).toBe(true);
    expect(JSON.stringify(events)).not.toContain('Set READER_BACKUP_ACCOUNT_ID');
  });

  it('spools only generic restore stage metadata when credentials are missing offline', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reader-restore-cli-diagnostics-')); roots.push(root);
    const result = await runCli('scripts/restore-cli.ts', join(root, 'diagnostics'), join(root, 'restore-input'));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Set READER_RESTORE_ACCOUNT_ID');
    const events = (await readEvents(join(root, 'diagnostics'))).sort((a, b) => Number(b.kind === 'stage_started') - Number(a.kind === 'stage_started'));
    expect(events.map(({ stage, kind, severity, code }) => ({ stage, kind, severity, code }))).toEqual([
      { stage: 'restore', kind: 'stage_started', severity: 'info', code: 'restore_started' },
      { stage: 'restore', kind: 'stage_failed', severity: 'error', code: 'restore_failed' },
    ]);
    expect(JSON.stringify(events)).not.toContain('Set READER_RESTORE_ACCOUNT_ID');
  });
});
