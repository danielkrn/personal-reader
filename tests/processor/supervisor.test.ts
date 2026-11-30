import { describe, expect, it, vi } from 'vitest';
import type { JobLease } from '../../src/shared/contracts.ts';
import { createHttpProcessorClient, ProcessorHttpError, runSupervisor } from '../../src/processor/main.ts';

const lease: JobLease = { id: 'job-1', captureId: 'capture-1', articleId: 'article-1', revisionId: 'revision-1', stage: 'test', attempt: 1,
  leaseToken: 'lease-token-12345678901234567890', leaseExpiresAt: '2026-11-30T00:10:00.000Z', inputHash: 'hash-1' };
const result = { revisionId: 'revision-1', inputHash: 'hash-1', runId: 'run-1', result: { ok: true } };
const handlerMap = (handler: (job: JobLease, signal: AbortSignal) => Promise<typeof result>) => ({ test: handler });

describe('serial processor supervisor', () => {
  it('aborts work and visibly pauses when a heartbeat loses authentication', async () => {
    const statuses: string[] = [];
    const fail = vi.fn(async () => true);
    const client = { claim: vi.fn(async () => lease), heartbeat: vi.fn(async () => { throw new ProcessorHttpError(503, 'configuration_error'); }), complete: vi.fn(async () => true), fail };
    await runSupervisor(client, handlerMap((_job, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))), {
      signal: new AbortController().signal, onStatus: (status) => statuses.push(status),
      wait: async (ms) => { if (ms === 30_000) await Promise.resolve(); },
    });
    expect(client.heartbeat).toHaveBeenCalledOnce();
    expect(fail).not.toHaveBeenCalled();
    expect(statuses).toContain('paused');
  });

  it('continues polling after a stale heartbeat lease without trying to report failure on that lease', async () => {
    const controller = new AbortController();
    let claims = 0;
    const fail = vi.fn(async () => true);
    const client = { claim: vi.fn(async () => { claims++; if (claims === 1) return lease; controller.abort('test_stop'); return null; }),
      heartbeat: vi.fn(async () => false), complete: vi.fn(async () => true), fail };
    await runSupervisor(client, handlerMap((_job, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))), {
      signal: controller.signal, wait: async (ms, signal) => { if (ms === 30_000 && !signal.aborted) await Promise.resolve(); else throw signal.reason; },
    });
    expect(claims).toBe(2);
    expect(fail).not.toHaveBeenCalled();
  });

  it('pauses only cleanup after provider authentication failure and keeps capture polling enabled', async () => {
    const controller = new AbortController();
    const claimed: string[][] = [];
    let calls = 0;
    const cleanupLease = { ...lease, stage: 'cleanup' };
    const client = {
      claim: vi.fn(async (_signal: AbortSignal, stages?: string[]) => {
        claimed.push(stages ?? []); calls++;
        if (calls === 1) return cleanupLease;
        controller.abort('stop'); return null;
      }),
      heartbeat: vi.fn(async () => true), complete: vi.fn(async () => true), fail: vi.fn(async () => true),
    };
    const statuses: string[] = [];
    await runSupervisor(client, { capture: async () => result, cleanup: async () => { throw new Error('responses_authentication_failed'); } }, {
      signal: controller.signal, onStatus: (status, detail) => statuses.push(`${status}:${detail ?? ''}`),
      wait: async (_milliseconds, signal) => { if (signal.aborted) throw signal.reason; await Promise.resolve(); },
    });
    expect(client.fail).toHaveBeenCalledWith(cleanupLease, 'responses_authentication_failed', undefined, controller.signal);
    expect(claimed).toEqual([['capture', 'cleanup'], ['capture']]);
    expect(statuses).toContain('running:cleanup_paused:responses_authentication_failed');
  });

  it.each(['fact_check_backend_configuration_required','fact_check_policy_snapshot_unavailable'])('pauses the fact-check stage for %s and continues capture', async (code) => {
    const controller = new AbortController(); const claimed: string[][] = []; let calls = 0;
    const factLease = { ...lease, stage: 'fact_check' };
    const client = {
      claim: vi.fn(async (_signal: AbortSignal, stages?: string[]) => { claimed.push(stages ?? []); calls++; if (calls === 1) return factLease; controller.abort('stop'); return null; }),
      heartbeat: vi.fn(async () => true), complete: vi.fn(async () => true), fail: vi.fn(async () => true),
    };
    const statuses: string[] = [];
    await runSupervisor(client, { capture: async () => result, fact_check: async () => { throw new Error(code); } }, {
      signal: controller.signal, onStatus: (status, detail) => statuses.push(`${status}:${detail ?? ''}`),
      wait: async (_milliseconds, signal) => { if (signal.aborted) throw signal.reason; await Promise.resolve(); },
    });
    expect(client.fail).toHaveBeenCalledWith(factLease, code, undefined, controller.signal);
    expect(claimed).toEqual([['capture', 'fact_check'], ['capture']]);
    expect(statuses).toContain(`running:fact_check_paused:${code}`);
  });

  it('passes a handler Retry-After to fail and waits that long before another claim', async () => {
    const controller = new AbortController();
    const recorded: number[] = [];
    const seconds: number[] = [];
    const client = { claim: vi.fn(async () => lease), heartbeat: vi.fn(async () => true), complete: vi.fn(async () => true),
      fail: vi.fn(async (_job: JobLease, _code: string, retry?: number) => { if (retry !== undefined) seconds.push(retry); return true; }) };
    await runSupervisor(client, handlerMap(async () => { throw new ProcessorHttpError(429, 'rate_limited', 600); }), {
      signal: controller.signal, wait: async (ms) => { if (ms === 30_000) return; recorded.push(ms); controller.abort('done'); throw 'done'; },
    });
    expect(seconds).toEqual([600]);
    expect(recorded).toContain(600_000);
    expect(client.claim).toHaveBeenCalledOnce();
  });

  it('retains status and Retry-After from HTTP responses', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: 'upstream_busy' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '600' } }));
    const client = createHttpProcessorClient('https://reader.test', 'machine-token', fetcher as unknown as typeof fetch);
    let caught: unknown;
    try { await client.claim(new AbortController().signal, ['test']); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ProcessorHttpError);
    expect(caught).toMatchObject({ status: 429, errorCode: 'upstream_busy', retryAfterSeconds: 600 });
  });

  it('waits for a long Retry-After on claim before polling again', async () => {
    const controller = new AbortController();
    const recorded: number[] = [];
    let calls = 0;
    const client = { claim: vi.fn(async () => { calls++; throw new ProcessorHttpError(429, 'rate_limited', 600); }), heartbeat: vi.fn(async () => true), complete: vi.fn(async () => true), fail: vi.fn(async () => true) };
    await runSupervisor(client, handlerMap(async () => result), { signal: controller.signal,
      wait: async (ms) => { recorded.push(ms); controller.abort('done'); throw 'done'; } });
    expect(calls).toBe(1);
    expect(recorded).toEqual([600_000]);
  });

  it('retries temporary 503 claim outages after Retry-After instead of pausing', async () => {
    const controller = new AbortController();
    const statuses: string[] = [];
    const waits: number[] = [];
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: 'temporarily_unavailable' }), {
      status: 503, headers: { 'content-type': 'application/json', 'retry-after': '600' },
    }));
    const client = createHttpProcessorClient('https://reader.test', 'machine-token', fetcher as unknown as typeof fetch);
    await runSupervisor(client, handlerMap(async () => result), { signal: controller.signal,
      onStatus: (status, detail) => statuses.push(`${status}:${detail ?? ''}`),
      wait: async (ms) => { waits.push(ms); controller.abort('stop'); throw 'stop'; },
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(waits).toEqual([600_000]);
    expect(statuses).toContain('failed:service_unavailable');
    expect(statuses).not.toContain('paused:service_unavailable');
  });

  it('pauses on an explicit processor configuration error returned as 503', async () => {
    const statuses: string[] = [];
    const wait = vi.fn(async () => {});
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: 'Processor access is not configured' }), {
      status: 503, headers: { 'content-type': 'application/json', 'retry-after': '600' },
    }));
    const client = createHttpProcessorClient('https://reader.test', 'machine-token', fetcher as unknown as typeof fetch);
    await runSupervisor(client, handlerMap(async () => result), { signal: new AbortController().signal,
      onStatus: (status, detail) => statuses.push(`${status}:${detail ?? ''}`), wait,
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(wait).not.toHaveBeenCalled();
    expect(statuses).toContain('paused:configuration_error');
  });

  it('contains a stale failure-reporting response and continues the loop', async () => {
    const controller = new AbortController();
    let claims = 0;
    const client = { claim: vi.fn(async () => { claims++; if (claims === 1) return lease; controller.abort('stop'); return null; }), heartbeat: vi.fn(async () => true), complete: vi.fn(async () => true),
      fail: vi.fn(async () => { throw new ProcessorHttpError(409, 'lease_lost'); }) };
    await runSupervisor(client, handlerMap(async () => { throw new Error('transient'); }), {
      signal: controller.signal, wait: async (_ms, signal) => { if (signal.aborted) throw signal.reason; await Promise.resolve(); },
    });
    expect(client.fail).toHaveBeenCalledOnce();
    expect(claims).toBe(2);
  });
});
