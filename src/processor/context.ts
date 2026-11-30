import type { ArticleDocument } from '../shared/document.ts';
import type { JobLease } from '../shared/contracts.ts';
import type { ArticleModelInput } from '../shared/analysis.ts';

export interface ReaderPolicy { version: string; promptVersion: string; promptHash: string; categories: string[]; preferences?: string[]; model?: string }
const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** Builds a single-revision allowlisted packet. Retry token/attempt are intentionally excluded. */
export function buildArticleInput(lease: JobLease, document: ArticleDocument, policy: ReaderPolicy, metadata?: ArticleModelInput['metadata']): ArticleModelInput {
  if (lease.stage !== 'cleanup' || !lease.articleId || !lease.revisionId || !lease.inputHash || !policy.version || !policy.promptVersion || !policy.promptHash) throw new Error('invalid_cleanup_lease');
  if (!document || !Array.isArray(document.blocks) || document.blocks.length > 50_000 || document.blocks.some((block) => !block.id || ('text' in block && block.text.length > 1_000_000) || (block.type === 'list' && block.items.some((item) => item.length > 1_000_000)))) throw new Error('invalid_article_document');
  const trustedPolicy: ReaderPolicy = { version: policy.version, promptVersion: policy.promptVersion, promptHash: policy.promptHash,
    categories: [...policy.categories].slice(0, 100), ...(policy.preferences ? { preferences: [...policy.preferences].slice(0, 100) } : {}) };
  const packet = { articleId: lease.articleId, revisionId: lease.revisionId, stage: 'cleanup' as const, inputHash: lease.inputHash,
    policy: trustedPolicy, metadata: metadata ? cloneJson(metadata) : {}, document: cloneJson(document) };
  // The lease source hash remains authoritative; this separate packet digest binds selected policy and metadata.
  const packetHash = createHash('sha256').update(JSON.stringify(packet)).digest('hex');
  return { articleId: packet.articleId, revisionId: packet.revisionId, stage: packet.stage, inputHash: packet.inputHash,
    policyVersion: trustedPolicy.version, policy: { promptHash: trustedPolicy.promptHash, categories: trustedPolicy.categories, preferences: trustedPolicy.preferences ?? [] }, promptVersion: trustedPolicy.promptVersion, packetHash: packetHash,
    model: policy.model ?? '', ...(metadata ? { metadata: cloneJson(metadata) } : {}), document: packet.document };
}

export interface ArticleChunk { chunkId: string; assignedBlocks: ArticleDocument['blocks']; contextBlocks: ArticleDocument['blocks'] }
/** Deterministic boundary-only chunking; never truncates a block or replaces source with a summary. */
export function chunkArticle(document: ArticleDocument, maxCharacters = 24_000): ArticleChunk[] {
  if (!Number.isSafeInteger(maxCharacters) || maxCharacters < 1) throw new Error('invalid_chunk_limit');
  const groups: ArticleDocument['blocks'][] = [];
  let group: ArticleDocument['blocks'] = [], size = 0;
  for (const block of document.blocks) {
    const blockSize = JSON.stringify(block).length;
    if (group.length && size + blockSize > maxCharacters) { groups.push(group); group = []; size = 0; }
    group.push(block); size += blockSize;
    if (blockSize > maxCharacters) { groups.push(group); group = []; size = 0; }
  }
  if (group.length) groups.push(group);
  return groups.map((assignedBlocks, index) => ({ chunkId: `chunk-${index + 1}`, assignedBlocks,
    contextBlocks: [groups[index - 1]?.at(-1), groups[index + 1]?.[0]].filter((block): block is NonNullable<typeof block> => !!block) }));
}
import { createHash } from 'node:crypto';
