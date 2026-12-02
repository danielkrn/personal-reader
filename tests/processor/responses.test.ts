import { describe, expect, it, vi } from 'vitest';
import type { JobLease } from '../../src/shared/contracts.ts';
import type { ArticleModelInput } from '../../src/shared/analysis.ts';
import { runResponsesCleanup } from '../../src/processor/responses.ts';
import { CLEANUP_PROMPT_HASH } from '../../src/shared/reader-policy.ts';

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

  it('requires the v2 title field and keeps the first full-article title decision across chunks', async () => {
    const v2: ArticleModelInput = { ...input, promptVersion: 'cleanup-v2', policyVersion: 'reader-policy-v2', policy: { ...input.policy, promptHash: 'da2af22c2253f7361e87158bfb14bc241000268ac2dc43ea7c1297d927d77647' }, metadata: { title: 'HOLY F*CK, try my course and follow me' }, document: { blocks: [
      { id: 'p1', type: 'paragraph', text: 'A'.repeat(25_000) }, { id: 'p2', type: 'paragraph', text: 'B'.repeat(25_000) },
    ] } };
    let call = 0;
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.text.format.schema.required).toContain('readerTitle');
      expect(body.text.format.schema.properties.readerTitle).toMatchObject({ type: ['string', 'null'], maxLength: 120 });
      expect(body.instructions).toContain(call === 0 ? 'Set readerTitle for this full article' : 'Set readerTitle to null; only the first chunk may decide');
      const readerTitle = call++ === 0 ? 'Concise article title' : 'A later partial chunk title';
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle }) }] }] });
    });
    const result = await runResponsesCleanup(v2, lease, { apiKey: 'operator-key', model: 'owner-selected-model', fetcher: fetcher as unknown as typeof fetch });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.result.readerTitle).toBe('Concise article title');
  });

  it('uses the v3 title schema and frozen title policy', async () => {
    const v3: ArticleModelInput = { ...input, promptVersion: 'cleanup-v3', policyVersion: 'reader-policy-v3', policy: { ...input.policy, promptHash: 'ece06b81cfa591ec23a2367838cccab1d22f1855080df6f0d16dbe3bf0092e53' } };
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.text.format.schema.required).toContain('readerTitle');
      expect(body.instructions).toContain('Set readerTitle for this full article');
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle: '12 free open-source skills for Atlas 3.2' }) }] }] });
    });
    const result = await runResponsesCleanup(v3, lease, { apiKey: 'operator-key', model: 'owner-selected-model', fetcher: fetcher as unknown as typeof fetch });
    expect(result.result.readerTitle).toBe('12 free open-source skills for Atlas 3.2');
  });

  it('uses the v5 title and repository overview schema with the current frozen hash', async () => {
    const v5: ArticleModelInput = { ...input, policyVersion: 'reader-policy-v5', promptVersion: 'cleanup-v5', policy: { ...input.policy, promptHash: CLEANUP_PROMPT_HASH }, metadata: { title: 'The 10 popular systems on palette.example ranked by install frequency', sourceUrl: 'https://palette.example/article' } };
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.text.format.schema.required).toContain('readerTitle');
      expect(body.text.format.schema.required).toContain('repositoryOverview');
      expect(body.text.format.schema.properties.readerTitle).toMatchObject({ type: ['string', 'null'], maxLength: 120 });
      expect(body.instructions).toContain('use null when the candidate meets every criterion or the evidence is insufficient');
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle: '10 popular systems on palette.example', repositoryOverview: null }) }] }] });
    });
    const result = await runResponsesCleanup(v5, { ...lease, inputHash: v5.inputHash }, { apiKey: 'operator-key', model: 'owner-selected-model', fetcher: fetcher as unknown as typeof fetch });
    expect(result.result.readerTitle).toBe('10 popular systems on palette.example');
    expect(result.result.repositoryOverview).toBeNull();
  });

  it('sends one complete bounded repository packet with overview schema in a single request', async () => {
    const repositoryInput: ArticleModelInput = { ...input, policyVersion: 'reader-policy-v4', promptVersion: 'cleanup-v4', policy: { ...input.policy, promptHash: 'ca2b334044a69b67500ea63ce85b7173c38df9bdeec2b12ff7a7748543afd82f' },
      metadata: { sourceUrl: 'https://github.com/acme/widget' }, document: { captureKind: 'fetched_link', blocks: [
        { id: 'readme', type: 'paragraph', text: `Widget converts research notes into diagrams. ${'evidence '.repeat(2_500)}` },
        { id: 'shot', type: 'image', objectKey: 'image-placeholder', alt: 'Example diagram', caption: 'Example output' },
      ], repository: { kind: 'github', name: 'acme/widget', url: 'https://github.com/acme/widget', evidenceBlockIds: ['readme'], fallbackBlockIds: [], imageBlockIds: ['shot'] } } };
    const repositoryLease = { ...lease, inputHash: repositoryInput.inputHash };
    const overview = { text: 'Widget turns research notes into diagrams.', sourceBlockIds: ['readme'], imageBlockIds: ['shot'] };
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const packet = JSON.parse(body.input);
      expect(packet.chunkId).toBe('repository-complete');
      expect(packet.repository).toMatchObject({ name: 'acme/widget', evidenceBlockIds: ['readme'], imageBlockIds: ['shot'] });
      expect(packet.assignedBlocks.map((block: { id: string }) => block.id)).toEqual(['readme', 'shot']);
      expect(body.text.format.schema.required).toContain('repositoryOverview');
      expect(JSON.stringify(body.text.format.schema)).not.toContain('uniqueItems');
      expect(body.instructions).toContain('Set readerTitle for this full article');
      return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle: null, repositoryOverview: overview }) }] }] });
    });
    const result = await runResponsesCleanup(repositoryInput, repositoryLease, { apiKey: 'operator-key', model: 'owner-selected-model', fetcher: fetcher as unknown as typeof fetch });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(result.result.repositoryOverview).toEqual(overview);
  });
});
