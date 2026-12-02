import type { ArticleDocument } from '../shared/document.ts';
import type { JobLease } from '../shared/contracts.ts';
import type { ArticleModelInput } from '../shared/analysis.ts';
import { isRepositoryDocument } from '../shared/repository.ts';
import { createHash } from 'node:crypto';

export interface ReaderPolicy { version: string; promptVersion: string; promptHash: string; categories: string[]; preferences?: string[]; model?: string }
const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** Builds a single-revision allowlisted packet. Retry token/attempt are intentionally excluded. */
export function buildArticleInput(lease: JobLease, document: ArticleDocument, policy: ReaderPolicy, metadata?: ArticleModelInput['metadata']): ArticleModelInput {
  if (lease.stage !== 'cleanup' || !lease.articleId || !lease.revisionId || !lease.inputHash || !policy.version || !policy.promptVersion || !policy.promptHash) throw new Error('invalid_cleanup_lease');
  if (!document || !Array.isArray(document.blocks) || document.blocks.length > 50_000 || document.blocks.some((block) => !block.id || ('text' in block && block.text.length > 1_000_000) || (block.type === 'list' && block.items.some((item) => item.length > 1_000_000)))) throw new Error('invalid_article_document');
  const trustedPolicy: ReaderPolicy = { version: policy.version, promptVersion: policy.promptVersion, promptHash: policy.promptHash,
    categories: [...policy.categories].slice(0, 100), ...(policy.preferences ? { preferences: [...policy.preferences].slice(0, 100) } : {}) };
  let packetDocument = document;
  let packetMetadata = metadata ? cloneJson(metadata) : undefined;
  if ((policy.promptVersion === 'cleanup-v4' || policy.promptVersion === 'cleanup-v5') && document.repository && isRepositoryDocument(document, metadata?.sourceUrl, metadata?.canonicalUrl)) {
    const repository = document.repository;
    const selectedIds = new Set([...repository.evidenceBlockIds, ...repository.imageBlockIds]);
    const blocks = document.blocks.filter((block) => selectedIds.has(block.id)).map((block) => {
      if (block.type === 'image') return { id: block.id, type: 'image' as const, objectKey: 'repository-image', alt: block.alt, caption: block.caption };
      if ('links' in block) { const { links: _links, ...withoutLinks } = block; return withoutLinks; }
      return block;
    });
    const selected = new Set(blocks.map((block) => block.id));
    packetDocument = { captureKind: 'fetched_link', blocks, repository: { kind: 'github', name: repository.name, url: repository.url,
      evidenceBlockIds: repository.evidenceBlockIds.filter((id) => selected.has(id)), fallbackBlockIds: [], imageBlockIds: repository.imageBlockIds.filter((id) => selected.has(id)) } };
    packetMetadata = metadata ? {
      ...(typeof metadata.title === 'string' ? { title: metadata.title } : {}), ...(typeof metadata.generatedTitle === 'boolean' ? { generatedTitle: metadata.generatedTitle } : {}),
      ...(typeof metadata.sourceName === 'string' ? { sourceName: metadata.sourceName } : {}), ...(typeof metadata.author === 'string' || metadata.author === null ? { author: metadata.author } : {}),
      ...(typeof metadata.publishedAt === 'string' || metadata.publishedAt === null ? { publishedAt: metadata.publishedAt } : {}), sourceUrl: repository.url, canonicalUrl: repository.url,
    } : { sourceUrl: repository.url, canonicalUrl: repository.url };
  }
  const modelPacket = { articleId: lease.articleId, revisionId: lease.revisionId, stage: 'cleanup' as const, inputHash: lease.inputHash,
    policy: trustedPolicy, metadata: packetMetadata ?? {}, document: cloneJson(packetDocument) };
  if (document.repository && packetDocument !== document && Buffer.byteLength(JSON.stringify(modelPacket), 'utf8') > 24_000) throw new Error('repository_context_too_large');
  // The lease source hash remains authoritative; this separate packet digest binds selected policy and metadata.
  const packetHash = createHash('sha256').update(JSON.stringify(modelPacket)).digest('hex');
  return { articleId: modelPacket.articleId, revisionId: modelPacket.revisionId, stage: modelPacket.stage, inputHash: modelPacket.inputHash,
    policyVersion: trustedPolicy.version, policy: { promptHash: trustedPolicy.promptHash, categories: trustedPolicy.categories, preferences: trustedPolicy.preferences ?? [] }, promptVersion: trustedPolicy.promptVersion, packetHash,
    model: policy.model ?? '', ...(packetMetadata ? { metadata: cloneJson(packetMetadata) } : {}), document: modelPacket.document };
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
