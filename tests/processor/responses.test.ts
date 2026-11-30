import { describe, expect, it, vi } from 'vitest';
import type { JobLease } from '../../src/shared/contracts.ts';
import type { ArticleModelInput } from '../../src/shared/analysis.ts';
import { runResponsesCleanup } from '../../src/processor/responses.ts';

const input: ArticleModelInput = { articleId: 'article-a', revisionId: 'revision-a', stage: 'cleanup', inputHash: 'source-hash', policyVersion: 'policy-v1', policy: { promptHash: 'ca1efb384b21297266d925377a9fcbfd8283a76ba3b555d215e1f3f8e7df6389', categories: [], preferences: [] }, promptVersion: 'cleanup-v1', packetHash: 'packet-hash', model: 'unselected',
  metadata: { title: 'Title' }, document: { blocks: [{ id: 'p1', type: 'paragraph', text: 'Useful story.' }] } };
const lease: JobLease = { id: 'job-a', captureId: null, articleId: 'article-a', revisionId: 'revision-a', stage: 'cleanup', attempt: 1, leaseToken: 'a'.repeat(24), leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), inputHash: 'source-hash' };

describe('stateless Responses cleanup adapter', () => {
  it('sends a fresh tool-free non-stored structured request and validates the response envelope', async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ tools: [], tool_choice: 'none', store: false, text: { format: { type: 'json_schema', strict: true, name: 'reader_cleanup' } } });
      expect(body).not.toHaveProperty('previous_response_id');
      expect(body).not.toHaveProperty('conversation');
      expect(body.model).toBe('owner-selected-model');
      expect(body.input).toContain('Useful story.');
      expect(body.input).not.toContain('OTHER-ARTICLE-CANARY');
      expect(body.input).not.toContain('operator-key');
      expect(init?.headers).toMatchObject({ authorization: 'Bearer operator-key', 'content-type': 'application/json' });
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [] }) }] }] });
    });
    const result = await runResponsesCleanup(input, lease, { apiKey: 'operator-key', model: 'owner-selected-model', fetcher: fetcher as unknown as typeof fetch });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(result.model).toBe('owner-selected-model');
    expect(result.result.decisions).toEqual([]);
  });

  it('rejects a stale revision before the request and does not retry or fall back', async () => {
    const fetcher = vi.fn();
    await expect(runResponsesCleanup(input, { ...lease, revisionId: 'stale' }, { apiKey: 'operator-key', model: 'model', fetcher: fetcher as unknown as typeof fetch })).rejects.toThrow('analysis_envelope_mismatch');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects incomplete or invalid API output without publishing an empty success', async () => {
    const fetcher = vi.fn(async () => Response.json({ status: 'incomplete', output: [] }));
    await expect(runResponsesCleanup(input, lease, { apiKey: 'operator-key', model: 'model', fetcher: fetcher as unknown as typeof fetch })).rejects.toThrow('responses_incomplete');
  });

  it('rejects unknown or missing fields in the original Responses output before normalizing it', async () => {
    const unknown = vi.fn(async () => Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], articleText: 'replacement prose' }) }] }] }));
    await expect(runResponsesCleanup(input, lease, { apiKey: 'operator-key', model: 'model', fetcher: unknown as unknown as typeof fetch })).rejects.toThrow('analysis_invalid');

    const missing = vi.fn(async () => Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ decisions: [], assessments: [], categorySuggestions: [] }) }] }] }));
    await expect(runResponsesCleanup(input, lease, { apiKey: 'operator-key', model: 'model', fetcher: missing as unknown as typeof fetch })).rejects.toThrow('analysis_invalid');
  });

  it('does not call fetch for a lease already aborted', async () => {
    const controller = new AbortController();
    controller.abort('lease_lost');
    const fetcher = vi.fn();
    await expect(runResponsesCleanup(input, lease, { apiKey: 'operator-key', model: 'model', fetcher: fetcher as unknown as typeof fetch, signal: controller.signal })).rejects.toBe('lease_lost');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not start another chunk request after the lease is aborted during the first request', async () => {
    const controller = new AbortController();
    const manyBlocks: ArticleModelInput = { ...input, document: { blocks: [
      { id: 'p1', type: 'paragraph', text: 'A'.repeat(25_000) },
      { id: 'p2', type: 'paragraph', text: 'B'.repeat(25_000) },
    ] } };
    const fetcher = vi.fn(async () => {
      controller.abort('lease_lost');
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [] }) }] }] });
    });
    await expect(runResponsesCleanup(manyBlocks, lease, { apiKey: 'operator-key', model: 'model', fetcher: fetcher as unknown as typeof fetch, signal: controller.signal })).rejects.toBe('lease_lost');
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
