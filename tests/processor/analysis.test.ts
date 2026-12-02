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

  it('requires and validates nullable v2/v3 reader titles while v1 results remain readable', () => {
    const v2 = { ...input, promptVersion: 'cleanup-v2' };
    const v3 = { ...input, promptVersion: 'cleanup-v3' };
    const v5 = { ...input, promptVersion: 'cleanup-v5' };
    expect(validateAnalysis(input, { decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [] }).readerTitle).toBeNull();
    expect(validateAnalysis(v2, { decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle: null }).readerTitle).toBeNull();
    expect(validateAnalysis(v2, { decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle: 'Useful concise title' }).readerTitle).toBe('Useful concise title');
    expect(validateAnalysis(v3, { decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle: 'Useful concise title' }).readerTitle).toBe('Useful concise title');
    expect(validateAnalysis(v5, { decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle: 'Useful concise title', repositoryOverview: null }).readerTitle).toBe('Useful concise title');
    expect(() => validateAnalysis(v2, { decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [] })).toThrow('analysis_invalid');
    expect(validateAnalysis(v3, { decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle: '😀'.repeat(120) }).readerTitle).toBe('😀'.repeat(120));
    for (const readerTitle of ['', ' title ', 'line one\nline two', 'x'.repeat(121), '😀'.repeat(121), 'bad\u0001title']) {
      expect(() => validateAnalysis(v3, { decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle })).toThrow('analysis_invalid');
    }
  });

  it('restores exact source-title author segments for v3/v4 while v5 leaves attribution to title selection', () => {
    const v3: ArticleModelInput = { ...input, promptVersion: 'cleanup-v3', metadata: { title: 'Source title | Dr. example Author · 29 comments', author: 'Dr. Example Author' } };
    const output = { decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle: 'AI terms every product manager should know' };
    const result = validateAnalysis(v3, output);
    expect(result.readerTitle).toBe('AI terms every product manager should know | Dr. example Author');
    const v5 = { ...v3, promptVersion: 'cleanup-v5' };
    expect(validateAnalysis(v5, { ...output, repositoryOverview: null }).readerTitle).toBe(output.readerTitle);

    const repeated = validateAnalysis(v3, { ...output, readerTitle: result.readerTitle });
    expect(repeated.readerTitle).toBe(result.readerTitle);
    expect(validateAnalysis(v3, { ...output, readerTitle: 'AI terms every product manager should know | Dr example Author' }).readerTitle).toBe('AI terms every product manager should know | Dr example Author');
    expect(validateAnalysis({ ...v3, metadata: { ...v3.metadata, title: 'Source title without author suffix' } }, output).readerTitle).toBe(output.readerTitle);
    expect(validateAnalysis({ ...v3, promptVersion: 'cleanup-v2' }, output).readerTitle).toBe(output.readerTitle);
    expect(validateAnalysis(v3, { ...output, readerTitle: 'AI terms | Dr. Example Author' }).readerTitle).toBe('AI terms | Dr. Example Author');

    const longTitle = 'x'.repeat(110);
    expect(validateAnalysis(v3, { ...output, readerTitle: longTitle }).readerTitle).toBe(longTitle);
    expect(validateAnalysis({ ...v3, metadata: { ...v3.metadata, author: 'Dr. Example\nAuthor' } }, output).readerTitle).toBe(output.readerTitle);
  });

  it('accepts repository overview only when its text and source IDs fit the bounded repository evidence', () => {
    const repository = { ...input, promptVersion: 'cleanup-v4', metadata: { sourceUrl: 'https://github.com/acme/widget?tab=readme-ov-file' }, document: {
      blocks: [
        { id: 'description', type: 'paragraph' as const, text: 'A tool for turning notes into diagrams.' },
        { id: 'image', type: 'image' as const, objectKey: 'repo.png', alt: 'Diagram', caption: 'Example diagram' },
        { id: 'unrelated', type: 'paragraph' as const, text: 'Support us!' },
      ], repository: { kind: 'github' as const, name: 'acme/widget', url: 'https://github.com/acme/widget', evidenceBlockIds: ['description'], fallbackBlockIds: [], imageBlockIds: ['image'] },
      captureKind: 'fetched_link' as const,
    } };
    const payload = { readerTitle: null, decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [], repositoryOverview: {
      text: 'Widget turns notes into diagrams.', sourceBlockIds: ['description'], imageBlockIds: ['image'],
    } };
    expect(validateAnalysis(repository, payload).repositoryOverview).toEqual(payload.repositoryOverview);
    expect(validateAnalysis({ ...repository, promptVersion: 'cleanup-v5' }, payload).repositoryOverview).toEqual(payload.repositoryOverview);
    for (const bad of [
      { ...payload, repositoryOverview: { ...payload.repositoryOverview, sourceBlockIds: ['unrelated'] } },
      { ...payload, repositoryOverview: { ...payload.repositoryOverview, imageBlockIds: ['description'] } },
      { ...payload, repositoryOverview: { ...payload.repositoryOverview, text: '<p>Widget</p>' } },
      { ...payload, repositoryOverview: { ...payload.repositoryOverview, text: 'Widget at https://example.test' } },
      { ...payload, repositoryOverview: { ...payload.repositoryOverview, text: 'Support us: Widget does diagrams.' } },
      { ...payload, repositoryOverview: { ...payload.repositoryOverview, text: 'Widget is a charting library. Click here to get started today.' } },
      { ...payload, repositoryOverview: { ...payload.repositoryOverview, text: 'Widget gives teams seamless, world-class charts.' } },
      { ...payload, repositoryOverview: { ...payload.repositoryOverview, text: 'x'.repeat(1201) } },
      { ...payload, repositoryOverview: { ...payload.repositoryOverview, sourceBlockIds: ['invented'] } },
      { ...payload, repositoryOverview: { ...payload.repositoryOverview, sourceBlockIds: ['description', 'description'] } },
    ]) expect(() => validateAnalysis(repository, bad)).toThrow('analysis_invalid');
    expect(() => validateAnalysis({ ...repository, metadata: { sourceUrl: 'https://github.com/other/project' } }, payload)).toThrow('analysis_invalid');
    expect(() => validateAnalysis({ ...repository, metadata: { sourceUrl: 'https://github.com/acme/widget', canonicalUrl: 'https://github.com/other/project' } }, payload)).toThrow('analysis_invalid');
    const ordinary = { ...repository, document: { blocks: repository.document.blocks.slice(0, 1) }, metadata: { sourceUrl: 'https://example.test/page' } };
    expect(validateAnalysis(ordinary, { ...payload, repositoryOverview: null }).repositoryOverview).toBeNull();
    expect(() => validateAnalysis(ordinary, payload)).toThrow('analysis_invalid');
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
