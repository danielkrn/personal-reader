import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/api';
import { ingestDiagnostics } from '../../src/api/diagnostics.ts';
import { baseEnv } from './sqlite-d1';
import { authorizedRequest } from './helpers';

const environments: ReturnType<typeof baseEnv>[] = [];
function makeEnv() {
  const env = baseEnv() as ReturnType<typeof baseEnv> & { ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string; ACCESS_ALLOWED_EMAIL?: string };
  env.ACCESS_TEAM_DOMAIN = 'reader.cloudflareaccess.com'; env.ACCESS_AUD = 'test-audience'; env.ACCESS_ALLOWED_EMAIL = 'owner@example.test';
  environments.push(env); return env;
}

const event = (overrides: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(), eventAt: '2026-12-01T12:00:00.000Z', stage: 'cleanup', kind: 'model_run_started',
  severity: 'info', code: 'model_run_started', jobId: 'job-1', articleId: 'article-1', revisionId: 'revision-1',
  runId: 'run-1', attempt: 1, model: 'gpt-6-luna', backend: 'codex', usageStatus: 'unknown', ...overrides,
});

async function post(env: ReturnType<typeof baseEnv>, events: unknown[], authorized = true) {
  const headers = { 'content-type': 'application/json', authorization: 'Bearer processor-secret' };
  return app.fetch(new Request('https://reader.test/api/processor/diagnostics', { method: 'POST', headers: authorized ? headers : { 'content-type': 'application/json' }, body: JSON.stringify({ events }) }), env);
}

describe('technical diagnostics API', () => {
  afterEach(() => { for (const env of environments.splice(0)) env.DB.close(); });
  it('keeps diagnostic reads behind owner authorization and ingestion behind processor auth', async () => {
    const env = makeEnv();
    expect((await app.fetch(new Request('https://reader.test/api/diagnostics'), env)).status).toBe(401);
    expect((await post(env, [event()], false)).status).toBe(401);
  });

  it('validates metadata, replays idempotently, and reports unknown usage explicitly', async () => {
    const env = makeEnv();
    const started = event();
    expect((await post(env, [started])).status).toBe(200);
    expect((await post(env, [started])).status).toBe(200);
    const bad = await post(env, [event({ id: 'bad', runId: 'bad-run', code: 'https://secret.test/article?token=x' })]);
    expect(bad.status).toBe(400);
    const response = await app.fetch(authorizedRequest('https://reader.test/api/diagnostics'), env);
    const data = await response.json() as { events: unknown[]; summary: { unknownRuns: number; legacyUnknownRuns: number; totalTokens: number | null } };
    expect(response.status).toBe(200);
    expect(data.events).toHaveLength(1);
    expect(data.summary.unknownRuns).toBe(1);
    expect(data.summary.legacyUnknownRuns).toBe(0);
    expect(data.summary.totalTokens).toBeNull();
  });

  it('ingests in a Worker-compatible environment and marks bounded exports as truncated', async () => {
    const env = makeEnv();
    const originalBuffer = globalThis.Buffer;
    vi.stubGlobal('Buffer', undefined);
    const request = { headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ events: [event({ id: 'no-node-buffer', runId: 'no-node-buffer' })] }) } as Request;
    try { expect((await ingestDiagnostics(request, env)).status).toBe(200); }
    finally { vi.stubGlobal('Buffer', originalBuffer); }
    env.DB.exec(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<4999)
      INSERT INTO diagnostic_events (id,event_at,stage,kind,severity,code)
      SELECT 'event-'||i,'2026-12-01T12:00:00.000Z','capture','stage_failed','error','capture_test_failure' FROM n`);
    const response = await app.fetch(authorizedRequest('https://reader.test/api/diagnostics/export'), env);
    const data = await response.json() as { events: unknown[]; truncated: boolean; limit: number; totalEvents: number };
    expect(data).toMatchObject({ truncated: true, limit: 5000, totalEvents: 5001 });
    expect(data.events).toHaveLength(5000);
  });

  it('counts exact usage for completed and failed runs without counting cached tokens twice', async () => {
    const env = makeEnv();
    const started = event({ id: 'start-known', runId: 'failed-known', kind: 'model_run_started', articleId: 'article-k', code: 'model_run_started' });
    const usage = event({ id: 'usage-known', runId: 'failed-known', kind: 'model_usage', articleId: 'article-k', code: 'model_usage_reported', usageStatus: 'reported', inputTokens: 100, outputTokens: 20, cachedInputTokens: 30 });
    const failed = event({ id: 'failed-known-event', runId: 'failed-known', kind: 'model_run_failed', articleId: 'article-k', severity: 'error', code: 'cleanup_output_invalid' });
    const partialStart = event({ id: 'partial-start', runId: 'partial-known', kind: 'model_run_started', articleId: 'article-k', code: 'model_run_started' });
    const partialUsage = event({ id: 'partial-usage', runId: 'partial-known', kind: 'model_usage', articleId: 'article-k', code: 'model_usage_reported', usageStatus: 'partial', inputTokens: 15, outputTokens: 5 });
    await post(env, [failed, usage, started, partialUsage, partialStart]);
    const response = await app.fetch(authorizedRequest('https://reader.test/api/diagnostics?articleId=article-k'), env);
    const data = await response.json() as { summary: { inputTokens: number | null; outputTokens: number | null; cachedInputTokens: number | null; totalTokens: number | null; recordedInputTokens:number; recordedOutputTokens:number; recordedCachedInputTokens:number; recordedTotalTokens:number; failedRuns: number; reportedRuns: number; partialRuns:number } };
    expect(data.summary).toMatchObject({ inputTokens: null, outputTokens: null, cachedInputTokens: null, totalTokens: null,
      recordedInputTokens: 115, recordedOutputTokens: 25, recordedCachedInputTokens: 30, recordedTotalTokens: 140, failedRuns: 1, reportedRuns: 1, partialRuns: 1 });
  });
});
