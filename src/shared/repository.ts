import type { ArticleBlock, ArticleDocument, RepositorySource } from './document.ts';

/** Parse a public GitHub repository root, accepting a submitted query/fragment only as provenance. */
export function canonicalGitHubRepositoryUrl(value: string): { name: string; url: string } | null {
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port) return null;
    if (!['github.com', 'www.github.com'].includes(parsed.hostname.toLowerCase())) return null;
    const match = parsed.pathname.match(/^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\.git)?\/?$/);
    if (!match || ['.', '..'].includes(match[1]) || ['.', '..'].includes(match[2])) return null;
    const reserved = new Set(['login','logout','join','signup','settings','search','notifications','organizations','orgs','features','enterprise','marketplace','sponsors','pricing','about','security','readme','topics','explore','apps','collections','users','site','new','account','contact','customer-stories','events','team','teams','repositories']);
    if (reserved.has(match[1].toLowerCase())) return null;
    const repository = match[2].replace(/\.git$/i, '');
    if (!repository) return null;
    return { name: `${match[1]}/${repository}`, url: `https://github.com/${match[1]}/${repository}` };
  } catch { return null; }
}

/** Safe absolute HTTP(S) URL, normalized by the platform URL parser. */
export function normalizedSafeHttpUrl(value: string): string | null {
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch { return null; }
}

function uniqueIds(value: unknown, maximum: number, blocks: Map<string, ArticleBlock>, allowed: ArticleBlock['type'][]): value is string[] {
  return Array.isArray(value) && value.length <= maximum && value.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 120 && allowed.includes(blocks.get(id)?.type as ArticleBlock['type']) && blocks.has(id)) && new Set(value).size === value.length;
}

/** Validate repository metadata before it can change an ordinary article's interpretation. */
export function isRepositoryDocument(document: ArticleDocument, sourceUrl?: string | null, resolvedUrl?: string | null): boolean {
  if (document.captureKind !== 'fetched_link') return false;
  const repository = (document as ArticleDocument & { repository?: RepositorySource }).repository;
  if (!repository || repository.kind !== 'github' || typeof repository.name !== 'string' || typeof repository.url !== 'string') return false;
  const canonical = canonicalGitHubRepositoryUrl(repository.url);
  if (!canonical || canonical.url !== repository.url || canonical.name !== repository.name) return false;
  if (repository.submittedUrl !== undefined) {
    if (typeof repository.submittedUrl !== 'string') return false;
    const submitted = canonicalGitHubRepositoryUrl(repository.submittedUrl);
    if (!submitted && !normalizedSafeHttpUrl(repository.submittedUrl)) return false;
    if (submitted && submitted.url === canonical.url) return false;
  }
  if (sourceUrl !== undefined && sourceUrl !== null) {
    const source = canonicalGitHubRepositoryUrl(sourceUrl);
    if (source) {
      const submitted = repository.submittedUrl ? canonicalGitHubRepositoryUrl(repository.submittedUrl) : null;
      if (repository.submittedUrl && !submitted) return false;
      if (source.url !== (submitted?.url ?? canonical.url)) return false;
    } else {
      const normalizedSource = normalizedSafeHttpUrl(sourceUrl);
      if (!normalizedSource || !repository.submittedUrl || normalizedSafeHttpUrl(repository.submittedUrl) !== normalizedSource) return false;
    }
  }
  if (resolvedUrl !== undefined && resolvedUrl !== null) {
    const resolved = canonicalGitHubRepositoryUrl(resolvedUrl);
    if (!resolved || resolved.url !== canonical.url) return false;
  }
  if (!Array.isArray(document.blocks) || document.blocks.length > 20_000) return false;
  const blocks = new Map<string, ArticleBlock>();
  for (const block of document.blocks) {
    if (!block || typeof block.id !== 'string' || !block.id || blocks.has(block.id)) return false;
    blocks.set(block.id, block);
  }
  return uniqueIds(repository.evidenceBlockIds, 12, blocks, ['paragraph','quote','heading','list']) &&
    uniqueIds(repository.fallbackBlockIds, 5, blocks, ['paragraph','quote','list']) &&
    uniqueIds(repository.imageBlockIds, 3, blocks, ['image']);
}
