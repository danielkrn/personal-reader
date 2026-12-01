import type { ArticleBlock, ArticleDocument, RepositorySource } from '../shared/document.ts';
import { canonicalGitHubRepositoryUrl, normalizedSafeHttpUrl } from '../shared/repository.ts';
import { isRepositoryOverviewTextAllowed } from '../shared/analysis.ts';
import { JSDOM } from 'jsdom';

export function isGitHubRepositoryUrl(value: string): boolean { return canonicalGitHubRepositoryUrl(value) !== null; }
export function isGitHubHostUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password && !parsed.port && ['github.com', 'www.github.com'].includes(parsed.hostname.toLowerCase());
  } catch { return false; }
}
export function githubRepositoryIdentity(value: string): { name: string; url: string; owner: string } | null {
  const parsed = canonicalGitHubRepositoryUrl(value);
  return parsed ? { ...parsed, owner: parsed.name.split('/')[0] } : null;
}

const genericDescriptions = /^(?:github is where|contribute to .{1,160} development by creating an account|join github today|github: let\s+.+ build|a platform for building and shipping software)/i;
const ignored = 'script,style,noscript,template,svg,iframe,object,embed,form,nav,[hidden],[aria-hidden="true"],[data-ad],[data-ad-slot],[data-advertisement],[aria-label*="advertisement" i],.ad-slot,.advertisement';
const noisyImage = (image: Element) => {
  const src = image.getAttribute('src') ?? image.getAttribute('data-src') ?? '';
  const alt = image.getAttribute('alt') ?? '';
  const context = [src, alt, image.getAttribute('data-canonical-src') ?? '', image.getAttribute('title') ?? '', image.parentElement?.getAttribute('href') ?? '', image.parentElement?.getAttribute('class') ?? ''].join(' ');
  return /(?:img\.shields\.io|shields\.io|badge|github\.com\/.*\/actions\/workflows\/.*\/badge|\/badge\/|sponsor|avatar|profile|gravatar|opencollective|buymeacoffee)/i.test(context) || /\blogo(?:\s+(?:mark|icon))?$/i.test(alt.trim()) || /^(?:build|license|coverage|npm version|downloads|sponsor)(?:\s|:|$)/i.test(alt.trim());
};

export interface GitHubSelection { html: string; name: string; title: string; url: string; owner: string; description: string | null; submittedUrl?: string }

/** Select only GitHub's About description and rendered README. The repo file table is never a fallback. */
export function selectGitHubRepository(rawHtml: string, url: string, submittedUrl?: string): GitHubSelection | null {
  const identity = githubRepositoryIdentity(url);
  if (!identity) return null;
  const submitted = submittedUrl ? githubRepositoryIdentity(submittedUrl) : null;
  const submittedNormalized = submittedUrl ? normalizedSafeHttpUrl(submittedUrl) : null;
  if (submittedUrl && !submittedNormalized) return null;
  const dom = new JSDOM(rawHtml, { url, runScripts: 'outside-only' });
  try {
    const doc = dom.window.document;
    // GitHub's React sidebar uses hashed classes; its heading and adjacent paragraph are stable.
    const aboutSibling = [...doc.querySelectorAll('h2')].find((heading) => heading.textContent?.trim() === 'About' && !heading.closest('#readme, article.markdown-body'))?.nextElementSibling;
    const candidates = [
      doc.querySelector('[data-testid="about-description"]'),
      doc.querySelector('#repository-container-header p.f4'),
      doc.querySelector('#repository-container-header [itemprop="about"]'),
      doc.querySelector('#repo-content-pjax-container [itemprop="about"]'),
      doc.querySelector('[itemprop="about"]'),
      aboutSibling?.matches('p') ? aboutSibling : null,
    ];
    let description: string | null = null;
    for (const candidate of candidates) {
      const text = candidate?.textContent?.trim().replace(/\s+/g, ' ');
      if (text && text.length <= 1_000 && !genericDescriptions.test(text)) { description = text; break; }
    }
    if (!description) {
      const meta = doc.querySelector('meta[property="og:description"], meta[name="description"]')?.getAttribute('content')?.trim().replace(/\s+/g, ' ');
      if (meta && meta.length <= 1_000 && !genericDescriptions.test(meta)) description = meta;
    }
    const readme = doc.querySelector('#readme article.markdown-body') ?? doc.querySelector('#readme .markdown-body') ?? doc.querySelector('#readme') ?? doc.querySelector('article.markdown-body');
    const readmeTitle = readme?.querySelector('h1')?.textContent?.trim().replace(/\s+/g, ' ');
    const title = readmeTitle && Array.from(readmeTitle).length <= 120 && !/^(?:readme|introduction|overview|about)$/i.test(readmeTitle) && isRepositoryOverviewTextAllowed(readmeTitle) ? readmeTitle : identity.name;
    const headingText = (doc.querySelector('#repository-container-header h1, [data-testid="repository-name"], main h1')?.textContent ?? '').trim().replace(/\b(?:Public|Private)\b/gi, '').replace(/\s+/g, '').replace(/·.*/, '').toLowerCase();
    const headingProof = headingText === identity.name.replace(/\s+/g, '').toLowerCase();
    const nwo = doc.querySelector('meta[name="octolytics-dimension-repository_nwo"]')?.getAttribute('content')?.trim();
    const metadataProof = nwo?.toLowerCase() === identity.name.toLowerCase();
    const aboutProof = candidates.some((candidate) => candidate && (candidate.matches('[data-testid="about-description"], #repository-container-header p.f4, [itemprop="about"]')));
    if (!readme && !((headingProof || metadataProof) && (description || aboutProof))) return null;
    if (!description && !readme) return null;
    const wrapper = doc.createElement('article');
    wrapper.setAttribute('data-github-repository', 'true');
    const heading = doc.createElement('h1'); heading.textContent = title; wrapper.append(heading);
    if (description) { const p = doc.createElement('p'); p.setAttribute('data-repository-description', 'true'); p.textContent = description; wrapper.append(p); }
    if (readme) {
      const copy = readme.cloneNode(true) as Element;
      copy.querySelectorAll(ignored).forEach((node) => node.remove());
      copy.querySelectorAll('img').forEach((image) => {
        if (!noisyImage(image)) return;
        const anchor = image.closest('a');
        image.remove();
        if (anchor && !anchor.textContent?.trim() && !anchor.querySelector('img')) anchor.remove();
      });
      // Remove empty badge-only paragraphs after their images are stripped.
      copy.querySelectorAll('p').forEach((p) => { if (!p.textContent?.trim() && !p.querySelector('img')) p.remove(); });
      const readmeText = copy.textContent?.trim().replace(/\s+/g, ' ') ?? '';
      const hasUsefulImage = [...copy.querySelectorAll('img')].some((image) => (image.getAttribute('alt') ?? '').trim().length >= 8);
      if (readmeText.length >= 24 || hasUsefulImage) wrapper.append(copy);
    }
    if (!description && !wrapper.querySelector('.markdown-body, #readme')) return null;
    const sourceProvenance = submitted ? (submitted.url !== identity.url ? submitted.url : undefined) : submittedNormalized;
    return { html: wrapper.outerHTML, ...identity, title, description, ...(sourceProvenance ? { submittedUrl: sourceProvenance } : {}) };
  } finally { dom.window.close(); }
}

const excludedSection = /\b(?:install(?:ation)?|getting started|quick start|setup|configuration|parameters?|options?|flags?|settings?|api reference|usage|how to use|dev containers?|update|commands?|license|licence|contribut(?:e|ing)|code of conduct|security policy|table of contents|changelog|release notes|file list|repository structure|project structure|directory tree)\b/i;
const contentNoise = /\b(?:sponsor(?:s|ed|ship|ships)?|advertis(?:e|ement|ing)|promotions?|promo code|affiliate|referral|coupon|discount|donate|buy now|subscribe|star this repo|follow us|sign up|support the project)\b|\b\d{1,3}%\s+off\b/i;
const commandSyntax = /(?:^|\s)(?:npm\s+(?:install|run)|npx\s|yarn\s+(?:add|install)|pnpm\s+(?:add|install)|pip\s+install|cargo\s+(?:add|install)|git\s+clone|--[a-z][\w-]*(?:=|\s)|\$\s)/i;
const operationalConfig = /^\s*(?:configure|set the|pass the|provide the|add the|enter the|choose the)\s+(?:(?:api|access|service|request|environment|endpoint|token|parameter|option|flag|setting|variable)\b)/i;
const directInstruction = /^\s*(?:install|configure|set|pass|provide|add|enter|choose)\s+(?:the\s+)?(?:package|dependency|api|access|service|request|environment|endpoint|token|parameter|option|flag|setting|variable|command|configuration)\b/i;
const hype = /\b(?:revolutionary|game changing|best in class|world class|ultimate|unleash|unlock|supercharge|amazing|incredible|seamlessly|cutting edge|next generation)\b/i;
const companyPromotion = /\b(?:consultanc(?:y|ies)|consulting (?:firm|agency)|design and engineering (?:agency|studio)|hire us|our clients)\b/i;
const pathLike = /^(?:[\w.-]+\/)+[\w./-]+(?:\.[A-Za-z0-9]{1,8})?$|^(?:package\.json|Cargo\.toml|pyproject\.toml|README(?:\.md)?|LICENSE(?:\.md)?)$/i;
const useful = (value: string) => value.trim().length >= 24 && value.trim().length <= 1_000 && isRepositoryOverviewTextAllowed(value.replace(/\s+/g, ' ')) && !contentNoise.test(value) && !hype.test(value) && !companyPromotion.test(value) && !pathLike.test(value.trim()) && !commandSyntax.test(value) && !operationalConfig.test(value) && !directInstruction.test(value) && !/^\s*(?:https?:\/\/|\[[^\]]+\]:)/i.test(value);

function blockText(block: ArticleBlock): string {
  if (block.type === 'list') return block.items.join(' ');
  return 'text' in block ? block.text : '';
}

/** Build conservative, block-addressed model evidence and a short pre-AI fallback. */
export function repositorySourceForBlocks(selection: GitHubSelection, blocks: ArticleBlock[]): RepositorySource {
  const candidates: { id: string; text: string; type: ArticleBlock['type']; feature?: boolean }[] = [];
  const cleanImages: string[] = [];
  let sectionLevel2 = '';
  let sectionLevel3 = '';
  const excludedCurrentSection = () => [sectionLevel2, sectionLevel3].some((heading) => excludedSection.test(heading) || contentNoise.test(heading));
  for (const block of blocks) {
    if (block.type === 'heading') {
      if (block.level === 2) { sectionLevel2 = block.text; sectionLevel3 = ''; }
      else sectionLevel3 = block.text;
      continue;
    }
    if (block.type === 'image') {
      const source = block.sourceUrl ?? '';
      if (cleanImages.length < 3 && !excludedCurrentSection() && !contentNoise.test(`${source} ${block.alt ?? ''} ${block.caption ?? ''}`) && !/(?:img\.shields\.io|shields\.io|badge|\/badge\/|avatar|profile|gravatar|opencollective|buymeacoffee)/i.test(`${source} ${block.alt ?? ''} ${block.caption ?? ''}`)) cleanImages.push(block.id);
      continue;
    }
    const text = blockText(block).trim();
    if (!text || excludedCurrentSection() || !useful(text)) continue;
    if (block.type === 'paragraph' || block.type === 'quote') candidates.push({ id: block.id, text, type: block.type });
    else if (block.type === 'list') {
      // The evidence pointer addresses the immutable whole list, so reject mixed/noisy lists.
      if (block.items.length > 0 && block.items.every((item) => useful(item))) candidates.push({ id: block.id, text, type: block.type, feature: true });
    }
  }
  // Avoid repeated descriptions and keep evidence concise even for very long READMEs.
  const evidence: string[] = []; let evidenceChars = 0;
  for (const candidate of candidates) {
    if (evidence.length >= 12) break;
    if (evidenceChars + candidate.text.length > 12_000) continue;
    evidence.push(candidate.id); evidenceChars += candidate.text.length;
  }
  const fallback: string[] = [];
  let fallbackChars = 0;
  // A useful About description already stands alone. Do not append a slogan or an orphan list introduction.
  const descriptionCandidate = candidates.find(candidate => candidate.type === 'paragraph' && candidate.text === selection.description);
  const fallbackCandidates = descriptionCandidate ? [descriptionCandidate] : candidates.filter(candidate => candidate.type === 'paragraph' && !/[：:]$/.test(candidate.text));
  for (const candidate of fallbackCandidates.length ? fallbackCandidates : candidates.filter(candidate => candidate.type === 'list')) {
    if (fallback.length >= 3 || fallbackChars + candidate.text.length > 1_000) continue;
    if (candidate.feature ? fallback.filter((id) => candidates.find((item) => item.id === id)?.feature).length >= 3 : fallback.filter((id) => !candidates.find((item) => item.id === id)?.feature).length >= 2) continue;
    fallback.push(candidate.id); fallbackChars += candidate.text.length;
  }
  return { kind: 'github', name: selection.name, url: selection.url, ...(selection.submittedUrl && selection.submittedUrl !== selection.url ? { submittedUrl: selection.submittedUrl } : {}), evidenceBlockIds: evidence, fallbackBlockIds: fallback, imageBlockIds: cleanImages };
}

export function withGitHubRepository(document: ArticleDocument, selection: GitHubSelection): ArticleDocument {
  return {
    ...document,
    captureKind: 'fetched_link',
    sourceMetadata: { title: selection.title, author: selection.owner, siteName: 'GitHub', publishedAt: null },
    repository: repositorySourceForBlocks({ ...selection, submittedUrl: selection.submittedUrl }, document.blocks),
  };
}
