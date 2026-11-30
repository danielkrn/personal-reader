import { describe, expect, it } from 'vitest';
import type { JobLease } from '../../src/shared/contracts.ts';
import { exactQuoteCount, validateAnalysis, type ArticleModelInput } from '../../src/shared/analysis.ts';

const input: ArticleModelInput = { articleId: 'a1', revisionId: 'r1', stage: 'cleanup', inputHash: 'source-hash', policyVersion: 'p1', policy: { promptHash: 'prompt-hash', categories: [], preferences: [] }, promptVersion: 'cleanup-v1', packetHash: 'packet-hash', model: 'gpt-6-luna', document: { blocks: [
  { id: 'p1', type: 'paragraph', text: 'This is a promotional sentence.' }, { id: 'p2', type: 'paragraph', text: 'A useful story from the field.' },
] } };
const lease: JobLease = { id: 'j1', captureId: null, articleId: 'a1', revisionId: 'r1', stage: 'cleanup', attempt: 1, leaseToken: 'a'.repeat(24), leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), inputHash: 'source-hash' };

describe('cleanup output validation', () => {
  it('counts overlapping quote occurrences as ambiguous for cleanup and fact anchors',()=>{
    expect(exactQuoteCount('aaaa','aaa')).toBe(2);
    const repeated={...input,document:{blocks:[{id:'p1',type:'paragraph' as const,text:'aaaa'}]}};
    const result=validateAnalysis(repeated,{decisions:[{blockId:'p1',hide:true,reason:'filler',confidence:0.99,quote:'aaa'}],assessments:[],categorySuggestions:[],topicSuggestions:[]});
    expect(result.decisions[0].hide).toBe(false);expect(result.retainedReasons).toContain('ambiguous_quote');
  });
  it('accepts exact block-ID decisions and preserves source document', () => {
    const result = validateAnalysis(input, { decisions: [{ blockId: 'p1', hide: true, reason: 'promotion', confidence: 0.96 }], assessments: [], categorySuggestions: [], topicSuggestions: [] }, lease);
    expect(result.decisions).toEqual([{ blockId: 'p1', hide: true, reason: 'promotion', confidence: 0.96 }]);
    expect('text' in input.document.blocks[0] && input.document.blocks[0].text).toBe('This is a promotional sentence.');
  });

  it('rejects invented block IDs, wrong revision/hash and unknown envelope edits', () => {
    expect(() => validateAnalysis(input, { decisions: [{ blockId: 'invented', hide: true, reason: 'x', confidence: 1 }], assessments: [], categorySuggestions: [], topicSuggestions: [] }, lease)).toThrow('analysis_invalid');
    expect(() => validateAnalysis({ ...input, revisionId: 'r2' }, { decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [] }, lease)).toThrow('analysis_envelope_mismatch');
    expect(() => validateAnalysis(input, { decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], articleText: 'rewritten' }, lease)).toThrow('analysis_invalid');
  });

  it('retains ambiguous exact quotes and low-confidence hide proposals', () => {
    const output = { decisions: [
      { blockId: 'p1', quote: ' ', hide: true, reason: 'promotion', confidence: 0.99 },
      { blockId: 'p2', hide: true, reason: 'possibly promotional', confidence: 0.51 },
    ], assessments: [], categorySuggestions: [], topicSuggestions: [] };
    const result = validateAnalysis(input, output, lease);
    expect(result.decisions.every((decision) => !decision.hide)).toBe(true);
    expect(result.retainedReasons).toHaveLength(2);
  });

  it('requires exact quote to occur once in its target block', () => {
    const repeated = { ...input, document: { blocks: [{ id: 'p1', type: 'paragraph' as const, text: 'Claim. Claim.' }] } };
    const result = validateAnalysis(repeated, { decisions: [{ blockId: 'p1', quote: 'Claim.', hide: true, reason: 'promotion', confidence: 1 }], assessments: [], categorySuggestions: [], topicSuggestions: [] }, lease);
    expect(result.decisions[0].hide).toBe(false);
  });

  it('keeps text visible when overlapping chunk decisions disagree', () => {
    const result = validateAnalysis(input, { decisions: [
      { blockId: 'p1', hide: true, reason: 'promotion', confidence: 0.99, chunkId: 'c1' },
      { blockId: 'p1', hide: false, reason: 'story context', confidence: 0.9, chunkId: 'c2' },
    ], assessments: [], categorySuggestions: [], topicSuggestions: [] }, lease);
    expect(result.decisions[0].hide).toBe(false);
    expect(result.retainedReasons).toContain('chunk_disagreement');
  });
});
