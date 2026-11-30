import { describe, expect, it } from 'vitest';
import type { ArticleModelInput } from '../../src/shared/analysis.ts';
import type { JobLease } from '../../src/shared/contracts.ts';
import { validateAnalysis } from '../../src/shared/analysis.ts';
import { cleanupEval } from './cleanup-eval.ts';

describe('offline 20-capture cleanup evaluation harness', () => {
  it('validates the expected reversible hide labels and retains every useful story/reference', () => {
    const rows = cleanupEval.map((capture) => {
      const blockTexts = capture.text.split(' || ');
      const input: ArticleModelInput = { articleId: capture.id, revisionId: `rev-${capture.id}`, stage: 'cleanup', inputHash: `hash-${capture.id}`,
        policyVersion: 'reader-policy-v1', policy: { promptHash: 'dataset', categories: [], preferences: [] }, promptVersion: 'cleanup-v1', packetHash: `packet-${capture.id}`, model: 'offline-oracle',
        document: { blocks: blockTexts.map((text, index) => ({ id: `b${index + 1}`, type: 'paragraph' as const, text })) } };
      const lease: JobLease = { id: `job-${capture.id}`, captureId: null, articleId: capture.id, revisionId: input.revisionId, stage: 'cleanup', attempt: 1,
        leaseToken: 'a'.repeat(24), leaseExpiresAt: '2026-11-30T01:00:00.000Z', inputHash: input.inputHash };
      const decisions = capture.expectedHide.map((blockId) => ({ blockId, hide: true, reason: 'fixture label', confidence: 0.99 }));
      return { capture, result: validateAnalysis(input, { decisions, assessments: [], categorySuggestions: [], topicSuggestions: [] }, lease) };
    });
    expect(rows).toHaveLength(20);
    expect(rows.flatMap(({ result }) => result.decisions.filter((decision) => decision.hide)).length).toBe(8);
    expect(rows.filter(({ capture }) => capture.label.toLowerCase().includes('story') || capture.label.toLowerCase().includes('reference'))
      .every(({ capture }) => capture.text.includes(' || ') ? capture.expectedHide.every((id) => id === 'b1') : capture.expectedHide.length === 0)).toBe(true);
  });
});
