import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInitialProcessor } from '../../src/processor/initial.ts';

describe('processor stage availability', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('claims capture only when cleanup backend is not explicitly configured', async () => {
    vi.stubEnv('READER_CLEANUP_BACKEND', '');
    vi.stubEnv('READER_CLEANUP_MODEL', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    const controller = new AbortController();
    const claimed: string[][] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      claimed.push((JSON.parse(String(init?.body)) as { stages: string[] }).stages);
      return Response.json(null);
    });
    const statuses: string[] = [];
    await runInitialProcessor({ serviceUrl: 'https://reader.test', token: 'service-token', signal: controller.signal, fetcher: fetcher as typeof fetch,
      onStatus: (_status, detail) => { if (detail) statuses.push(detail); },
      wait: async () => { controller.abort('test_stop'); throw 'test_stop'; },
    });
    expect(claimed).toEqual([['capture']]);
    expect(statuses.some((detail) => detail.startsWith('cleanup_deferred:'))).toBe(true);
  });

  it('registers cleanup only when the Responses backend, model, and key are explicitly configured', async () => {
    vi.stubEnv('READER_CLEANUP_BACKEND', 'responses');
    vi.stubEnv('READER_CLEANUP_MODEL', 'owner-selected-model');
    vi.stubEnv('OPENAI_API_KEY', 'test-only-key');
    const controller = new AbortController();
    const claimed: string[][] = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      claimed.push((JSON.parse(String(init?.body)) as { stages: string[] }).stages);
      return Response.json(null);
    });
    await runInitialProcessor({ serviceUrl: 'https://reader.test', token: 'service-token', signal: controller.signal, fetcher: fetcher as typeof fetch,
      wait: async () => { controller.abort('test_stop'); throw 'test_stop'; },
    });
    expect(claimed).toEqual([['capture', 'cleanup']]);
    expect(fetcher).not.toHaveBeenCalledWith('https://api.openai.com/v1/responses', expect.anything());
  });
});
