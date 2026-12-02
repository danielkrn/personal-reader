import type { ArticleDocument } from './document.ts';
import type { JobLease } from './contracts.ts';
import { isRepositoryDocument } from './repository.ts';

export interface ArticleModelInput {
  articleId: string;
  revisionId: string;
  stage: 'cleanup';
  inputHash: string;
  policyVersion: string;
  policy: { promptHash: string; categories: string[]; preferences: string[] };
  promptVersion: string;
  packetHash: string;
  model: string;
  metadata?: { title?: string; generatedTitle?: boolean; sourceName?: string; author?: string | null; publishedAt?: string | null; sourceUrl?: string | null; canonicalUrl?: string | null };
  document: ArticleDocument;
}
export interface CleanupDecision { blockId: string; hide: boolean; reason: string; confidence: number; quote?: string; chunkId?: string }
export interface RepositoryOverview { text: string; sourceBlockIds: string[]; imageBlockIds: string[] }
export interface ValidatedAnalysis { readerTitle: string | null; repositoryOverview?: RepositoryOverview | null; decisions: CleanupDecision[]; assessments: { kind: 'promotional'; reason: string; signals: string[] }[]; categorySuggestions: string[]; topicSuggestions: string[]; retainedReasons: string[] }

export type FactLabel = 'contradicted' | 'disputed' | 'unverified';
export interface FactEvidence { requestedUrl: string; finalUrl: string | null; title: string; quote: string; retrievalStatus: 'matched' | 'unavailable' | 'mismatch'; retrievedAt: string }
export interface FactClaim { blockId: string; quote: string; label: FactLabel; explanation: string; checkedAt: string; evidence: FactEvidence[] }
export interface FactCheckResult { revisionId: string; inputHash: string; status: 'complete' | 'unavailable'; claims: FactClaim[]; unavailableReason?: string }

/** Exact quote anchors are accepted only if unique; overlapping occurrences count as ambiguous. */
export function exactQuoteCount(text: string, quote: string): number {
  if (!quote) return 0;
  let count = 0, at = 0;
  while ((at = text.indexOf(quote, at)) >= 0) { count++; at += 1; if (count > 1) return count; }
  return count;
}

const invalid = () => new Error('analysis_invalid');
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const invalidTitleControls = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const repositoryPromotionText = /\b(?:sponsored|advertisement|subscribe|follow me|follow us|like and share|sign ?up|buy now|check out my|use (?:my )?(?:code|coupon)|limited time offer|join (?:my|our)|support (?:me|us)|donate|sponsor(?:ed|ship)?|patreon|kickstarter|click here|visit (?:my|our|the) (?:site|website)|check it out|start (?:your )?(?:free )?trial|get started today|register now|download now|try (?:it|this|our) today|join today|star (?:this|the) repo(?:sitory)?|ultimate|revolutionary|game[- ]changing|best[- ]in[- ]class|world[- ]class|unlock|supercharge|seamless|effortless|cutting[- ]edge|next[- ]generation)\b/i;
export function isRepositoryOverviewTextAllowed(text: string): boolean {
  return text.length > 0 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text) && !/<\/?[a-z][^>]*>/i.test(text) && !/(?:https?:\/\/|www\.)\S+/i.test(text) && !repositoryPromotionText.test(text);
}

/** Restore only an explicit author segment already present in the immutable source title. */
function preserveSourceTitleAttribution(input: ArticleModelInput, title: string | null): string | null {
  if (!['cleanup-v3', 'cleanup-v4'].includes(input.promptVersion) || title === null) return title;
  const sourceTitle = input.metadata?.title;
  const author = input.metadata?.author;
  if (!sourceTitle || !author || author.trim() !== author || invalidTitleControls.test(author)) return title;
  const attribution = [...sourceTitle.matchAll(/([|·])([^|·]+)/g)]
    .map((match) => ({ separator: match[1], text: match[2].trim() }))
    .find((segment) => segment.text.toLocaleLowerCase() === author.toLocaleLowerCase());
  if (!attribution) return title;
  const normalizeAuthor = (value: string) => value.normalize('NFKC').toLocaleLowerCase().replace(/\./g, '').replace(/\s+/g, ' ').trim();
  if (normalizeAuthor(title).includes(normalizeAuthor(attribution.text))) return title;
  const completed = `${title} ${attribution.separator} ${attribution.text}`;
  return Array.from(completed).length <= 120 && !invalidTitleControls.test(completed) ? completed : title;
}

/** Fail closed on envelope drift and schema changes. Ambiguous content decisions become visible. */
export function validateAnalysis(input: ArticleModelInput, output: unknown, lease?: JobLease): ValidatedAnalysis {
  if (lease && (lease.stage !== 'cleanup' || lease.articleId !== input.articleId || lease.revisionId !== input.revisionId || lease.inputHash !== input.inputHash)) throw new Error('analysis_envelope_mismatch');
  const legacyPrompt = input.promptVersion === 'cleanup-v1';
  const repositoryPrompt = input.promptVersion === 'cleanup-v4' || input.promptVersion === 'cleanup-v5';
  const requiredFields = ['decisions', 'assessments', 'categorySuggestions', 'topicSuggestions', ...(legacyPrompt ? [] : ['readerTitle']), ...(repositoryPrompt ? ['repositoryOverview'] : [])];
  if (!object(output) || Object.keys(output).length !== requiredFields.length || requiredFields.some((key) => !Object.hasOwn(output, key)) ||
    Object.keys(output).some((key) => !requiredFields.includes(key)) || !Array.isArray(output.decisions) || !Array.isArray(output.assessments) ||
    !Array.isArray(output.categorySuggestions) || !Array.isArray(output.topicSuggestions)) throw invalid();
  const rawReaderTitle = legacyPrompt ? null : output.readerTitle;
  if (!legacyPrompt && rawReaderTitle !== null && (typeof rawReaderTitle !== 'string' || Array.from(rawReaderTitle).length < 1 || Array.from(rawReaderTitle).length > 120 || rawReaderTitle.trim() !== rawReaderTitle || invalidTitleControls.test(rawReaderTitle))) throw invalid();
  const readerTitle = preserveSourceTitleAttribution(input, rawReaderTitle as string | null);
  let repositoryOverview: RepositoryOverview | null | undefined;
  if (repositoryPrompt) {
    const repository = input.document.repository;
    const isRepoDocument = isRepositoryDocument(input.document, input.metadata?.sourceUrl, input.metadata?.canonicalUrl);
    if (output.repositoryOverview !== null && !isRepoDocument) throw invalid();
    if (output.repositoryOverview === null) repositoryOverview = null;
    else {
      const overview = output.repositoryOverview;
      if (!object(overview) || Object.keys(overview).length !== 3 || !['text', 'sourceBlockIds', 'imageBlockIds'].every((key) => Object.hasOwn(overview, key)) ||
        typeof overview.text !== 'string' || Array.from(overview.text).length < 1 || Array.from(overview.text).length > 1200 || overview.text.trim() !== overview.text ||
        !isRepositoryOverviewTextAllowed(overview.text) ||
        !Array.isArray(overview.sourceBlockIds) || overview.sourceBlockIds.length < 1 || overview.sourceBlockIds.length > 12 ||
        !Array.isArray(overview.imageBlockIds) || overview.imageBlockIds.length > 3 ||
        !overview.sourceBlockIds.every((id) => typeof id === 'string') || !overview.imageBlockIds.every((id) => typeof id === 'string') ||
        new Set([...overview.sourceBlockIds, ...overview.imageBlockIds]).size !== overview.sourceBlockIds.length + overview.imageBlockIds.length) throw invalid();
      const evidenceIds: string[] = repository!.evidenceBlockIds ?? [];
      const imageIds: string[] = repository!.imageBlockIds ?? [];
      const blocksById = new Map(input.document.blocks.map((block) => [block.id, block]));
      if (!overview.sourceBlockIds.every((id) => evidenceIds.includes(id) && blocksById.has(id) && blocksById.get(id)!.type !== 'image') ||
        !overview.imageBlockIds.every((id) => imageIds.includes(id) && blocksById.get(id)?.type === 'image')) throw invalid();
      repositoryOverview = { text: overview.text, sourceBlockIds: [...overview.sourceBlockIds], imageBlockIds: [...overview.imageBlockIds] };
    }
  }
  if (!repositoryPrompt && Object.hasOwn(output, 'repositoryOverview')) throw invalid();
  const blocks = new Map(input.document.blocks.map((block) => [block.id, block]));
  const proposed: CleanupDecision[] = [];
  const retainedReasons: string[] = [];
  for (const item of output.decisions) {
    if (!object(item) || Object.keys(item).some((key) => !['blockId', 'hide', 'reason', 'confidence', 'quote', 'chunkId'].includes(key))) throw invalid();
    if (typeof item.blockId !== 'string' || !blocks.has(item.blockId) || typeof item.hide !== 'boolean' || typeof item.reason !== 'string' || item.reason.length > 240) throw invalid();
    if (item.confidence !== undefined && (typeof item.confidence !== 'number' || item.confidence < 0 || item.confidence > 1)) throw invalid();
    if (item.quote !== undefined && typeof item.quote !== 'string') throw invalid();
    if (item.chunkId !== undefined && typeof item.chunkId !== 'string') throw invalid();
    const block = blocks.get(item.blockId)!;
    let hide = item.hide;
    let retained: string | undefined;
    if (hide && item.quote !== undefined) {
      const text = block.type === 'image' ? '' : block.type === 'list' ? block.items.join('\n') : block.text;
      if (block.type === 'image' || exactQuoteCount(text, item.quote) !== 1) { hide = false; retained = 'ambiguous_quote'; }
    }
    if (hide && (typeof item.confidence !== 'number' || item.confidence < 0.8)) { hide = false; retained = 'uncertain_decision'; }
    if (retained) retainedReasons.push(retained);
    proposed.push({ blockId: item.blockId, hide, reason: item.reason, confidence: typeof item.confidence === 'number' ? item.confidence : 0, ...(typeof item.quote === 'string' ? { quote: item.quote } : {}), ...(typeof item.chunkId === 'string' ? { chunkId: item.chunkId } : {}) });
  }
  const byBlock = new Map<string, CleanupDecision[]>();
  for (const decision of proposed) byBlock.set(decision.blockId, [...(byBlock.get(decision.blockId) ?? []), decision]);
  const decisions = [...byBlock].map(([blockId, items]) => {
    const hideValues = new Set(items.map((item) => item.hide));
    if (hideValues.size > 1) { retainedReasons.push('chunk_disagreement'); return { ...items[0], blockId, hide: false }; }
    return items[0];
  });
  const assessments: ValidatedAnalysis['assessments'] = [];
  for (const item of output.assessments) {
    if (!object(item) || Object.keys(item).some((key) => !['kind', 'reason', 'signals'].includes(key)) || item.kind !== 'promotional' || typeof item.reason !== 'string' || item.reason.length > 500 || !Array.isArray(item.signals) || item.signals.length > 10 || !item.signals.every((signal) => typeof signal === 'string' && signal.length <= 160)) throw invalid();
    assessments.push({ kind: 'promotional', reason: item.reason, signals: item.signals as string[] });
  }
  const categorySuggestions = output.categorySuggestions;
  const topicSuggestions = output.topicSuggestions;
  if (!Array.isArray(categorySuggestions) || categorySuggestions.length > 20 || !categorySuggestions.every((name) => typeof name === 'string' && input.policy.categories.includes(name))) throw invalid();
  if (!Array.isArray(topicSuggestions) || topicSuggestions.length > 50 || !topicSuggestions.every((name) => typeof name === 'string' && name.trim().length > 0 && name.length <= 120)) throw invalid();
  return { readerTitle: readerTitle as string | null, ...(repositoryPrompt ? { repositoryOverview: repositoryOverview ?? null } : {}), decisions, assessments, categorySuggestions: [...new Set(categorySuggestions as string[])], topicSuggestions: [...new Set(topicSuggestions as string[])], retainedReasons };
}
