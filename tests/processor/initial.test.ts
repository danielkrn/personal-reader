import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInitialProcessor } from '../../src/processor/initial.ts';
const scratch: string[] = [];

function processorFetcher(claimed: string[][]) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = JSON.parse(String(init?.body)) as { stages?: string[]; events?: unknown[] };
    if (url.pathname === '/api/processor/claim') { claimed.push(body.stages ?? []); return Response.json(null); }
    if (url.pathname === '/api/processor/diagnostics') return Response.json({ accepted: body.events?.length ?? 0 });
    return Response.json(null);
  });
}

describe('processor stage availability', () => {
  afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(scratch.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

  it('claims capture only when cleanup backend is not explicitly configured', async () => {
    const diagnosticsDirectory = await mkdtemp(join(tmpdir(), 'reader-initial-diagnostics-')); scratch.push(diagnosticsDirectory);
    vi.stubEnv('READER_DIAGNOSTICS_DIRECTORY', diagnosticsDirectory);
    vi.stubEnv('READER_CLEANUP_BACKEND', '');
    vi.stubEnv('READER_CLEANUP_MODEL', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    const controller = new AbortController();
    const claimed: string[][] = [];
    const fetcher = processorFetcher(claimed);
    const statuses: string[] = [];
    await runInitialProcessor({ serviceUrl: 'https://reader.test', token: 'service-token', signal: controller.signal, fetcher: fetcher as typeof fetch,
      onStatus: (_status, detail) => { if (detail) statuses.push(detail); },
      wait: async () => { controller.abort('test_stop'); throw 'test_stop'; },
    });
    expect(claimed).toEqual([['capture']]);
    expect(statuses.some((detail) => detail.startsWith('cleanup_deferred:'))).toBe(true);
  });

  it('registers cleanup only when the Responses backend, model, and key are explicitly configured', async () => {
    const diagnosticsDirectory = await mkdtemp(join(tmpdir(), 'reader-initial-diagnostics-')); scratch.push(diagnosticsDirectory);
    vi.stubEnv('READER_DIAGNOSTICS_DIRECTORY', diagnosticsDirectory);
    vi.stubEnv('READER_CLEANUP_BACKEND', 'responses');
    vi.stubEnv('READER_CLEANUP_MODEL', 'owner-selected-model');
    vi.stubEnv('OPENAI_API_KEY', 'test-only-key');
    const controller = new AbortController();
    const claimed: string[][] = [];
    const fetcher = processorFetcher(claimed);
    await runInitialProcessor({ serviceUrl: 'https://reader.test', token: 'service-token', signal: controller.signal, fetcher: fetcher as typeof fetch,
      wait: async () => { controller.abort('test_stop'); throw 'test_stop'; },
    });
    expect(claimed).toEqual([['capture', 'cleanup']]);
    expect(fetcher).not.toHaveBeenCalledWith('https://api.openai.com/v1/responses', expect.anything());
  });
});
