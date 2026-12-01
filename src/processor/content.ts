import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import { isGitHubRepositoryUrl, selectGitHubRepository } from './github.ts';

const require = createRequire(import.meta.url);
const Readability = require('./vendor/readability/Readability.js') as new (doc: Document, options?: Record<string, unknown>) => { parse(): { content?: string } | null };
const removedContent = 'script,style,noscript,template,svg,iframe,object,embed,form,nav,[hidden],[aria-hidden="true"]';

export function isXSourceUrl(value: string): boolean {
  try { const host = new URL(value).hostname.toLowerCase(); return ['x.com','www.x.com','twitter.com','www.twitter.com'].includes(host); }
  catch { return false; }
}

export function isLinkedInSourceUrl(value: string): boolean {
  try { const host = new URL(value).hostname.toLowerCase(); return ['linkedin.com', 'www.linkedin.com', 'm.linkedin.com'].includes(host); }
  catch { return false; }
}

function linkedInPostHtml(document: Document, url: string): string | null {
  let postId: string | null = null;
  try { postId = new URL(url).pathname.match(/-(\d{10,})(?:-[A-Za-z0-9]+)?\/?$/)?.[1] ?? null; } catch { /* malformed URL */ }
  const cards = [...document.querySelectorAll('article[data-attributed-urn], article[data-activity-urn], article.main-feed-activity-card')];
  const matches = (card: Element) => {
    if (postId) {
      const urns = ['data-attributed-urn', 'data-activity-urn'].map((name) => card.getAttribute(name) ?? '').join(' ');
      if (new RegExp(`urn:li:(?:activity|share):${postId}(?:$|\\s)`).test(urns)) return true;
      return [...card.querySelectorAll('a[href]')].some((anchor) => {
        try {
          const target = new URL(anchor.getAttribute('href') ?? '', url);
          if (!['linkedin.com', 'www.linkedin.com', 'm.linkedin.com'].includes(target.hostname.toLowerCase())) return false;
          return target.pathname.match(/(?:^|[-:])(\d{10,})(?:-[A-Za-z0-9]+)?\/?$/)?.[1] === postId;
        } catch { return false; }
      });
    }
    return cards.length === 1;
  };
  const card = cards.find(matches);
  if (!card) return null;
  const commentary = [...card.querySelectorAll('[data-test-id="main-feed-activity-card__commentary"], .attributed-text-segment-list__content')]
    .find((element) => !element.closest('.comment')) ?? null;
  const media = [...card.querySelectorAll('[data-test-id="feed-images-content"], .feed-images-content')]
    .filter((element) => !element.closest('.comment'));
  if (!commentary && !media.length) return null;
  const content = [ ...(commentary ? [commentary] : []), ...media ]
    .sort((a, b) => a.compareDocumentPosition(b) & 2 ? 1 : -1);
  const wrapper = document.createElement('article');
  for (const element of content) wrapper.append(element.cloneNode(true));
  wrapper.querySelectorAll(removedContent).forEach((node) => node.remove());
  return wrapper.outerHTML;
}

function xPostRoot(document: Document, url: string): Element | null {
  let id: string | null = null; try { id = new URL(url).pathname.match(/\/status\/(\d+)/)?.[1] ?? null; } catch { /* malformed URL */ }
  const articles = [...document.querySelectorAll('article[data-testid="tweet"], article')].filter((article) => article.querySelector('[data-testid="tweetText"]'));
  if (id) {
    const exact = articles.find((article) => [...article.querySelectorAll('a[href]')].some((anchor) => {
      try { return new URL(anchor.getAttribute('href') ?? '', url).pathname.match(/\/status\/(\d+)/)?.[1] === id; } catch { return false; }
    }));
    if (exact) return exact;
  }
  return articles.length === 1 ? articles[0] : null;
}

/** Avoid capturing social-page chrome; only the target post container is source content. */
export function selectXPostHtml(rawHtml: string, url: string): string | null {
  const dom = new JSDOM(rawHtml, { url, runScripts: 'outside-only' });
  try {
    const root = xPostRoot(dom.window.document, url); if (!root) return null;
    const copy = root.cloneNode(true) as Element;
    copy.querySelectorAll(removedContent).forEach((node) => node.remove());
    return copy.outerHTML;
  } finally { dom.window.close(); }
}

/** Resolve the same lazy/responsive image URL in both download and block extraction. */
export function sourceForImage(image: Element, baseUrl: string): string | null {
  const srcset = (value: string | null) => {
    if (!value) return null;
    const candidates = value.split(',').map((part) => {
      const [rawUrl, descriptor] = part.trim().split(/\s+/);
      const width = descriptor?.endsWith('w') ? Number.parseInt(descriptor, 10) : descriptor?.endsWith('x') ? Number.parseFloat(descriptor) * 1000 : 1;
      return { rawUrl, width: Number.isFinite(width) ? width : 0 };
    }).filter((candidate) => candidate.rawUrl);
    return candidates.sort((a, b) => b.width - a.width)[0]?.rawUrl ?? null;
  };
  const candidates = [image.getAttribute('data-src'), image.getAttribute('data-lazy-src'), image.getAttribute('data-delayed-url'), image.getAttribute('data-original'),
    srcset(image.getAttribute('srcset')), srcset(image.parentElement?.querySelector('source[srcset]')?.getAttribute('srcset') ?? null), image.getAttribute('src')];
  for (const raw of candidates) {
    if (!raw) continue;
    try { const url = new URL(raw, baseUrl); if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href; }
    catch { /* try the next lazy/responsive candidate */ }
  }
  return null;
}

/** Conservative contextual filtering keeps authored figures while dropping interface assets. */
export function isRelevantArticleImage(image: Element): boolean {
  if (image.getAttribute('aria-hidden') === 'true' || image.getAttribute('role') === 'presentation' || image.getAttribute('role') === 'none') return false;
  if (image.closest('[data-ad], [data-ad-slot], [data-advertisement], [aria-label*="advertisement" i], .ad-slot, .advertisement')) return false;
  const alt = (image.getAttribute('alt') ?? '').trim();
  const width = Number(image.getAttribute('width')); const height = Number(image.getAttribute('height'));
  const small = Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 && width <= 64 && height <= 64;
  const interfaceToken = /(^|[\s_-])(avatar|profile-(?:pic|photo|image|picture)|user-(?:pic|photo|avatar|profile-picture)|author(?:-avatar|-photo)|byline|site-logo|brand-logo|logo|social-icon|icon|ad-slot|advertisement)(?:$|[\s_-])/i;
  let context: Element | null = image;
  while (context) {
    const label = ['class','id','data-testid','role'].map((name) => context?.getAttribute(name) ?? '').join(' ');
    if (interfaceToken.test(label)) {
      const token = label.toLowerCase().match(interfaceToken)?.[2] ?? '';
      const authoredLogo = token.includes('logo') && !image.closest('header,nav,footer') && (image.closest('figure') || alt || !small);
      const contextualIcon = (token === 'icon' || token === 'social-icon') && !image.closest('button,[role="button"]');
      if (authoredLogo || contextualIcon) { context = context.parentElement; continue; }
      return false;
    }
    context = context.parentElement;
  }
  const tinyUnlabelled = !alt && small && width <= 32 && height <= 32;
  if (tinyUnlabelled && image.closest('button,[role="button"]')) return false;
  return true;
}

/** The exact inert article subtree used by both image retrieval and typed extraction. */
export function selectArticleHtml(rawHtml: string, url: string): string | null {
  const dom = new JSDOM(rawHtml, { url, runScripts: 'outside-only' });
  try {
    if (isGitHubRepositoryUrl(url)) return selectGitHubRepository(rawHtml, url)?.html ?? null;
    if (isLinkedInSourceUrl(url)) return linkedInPostHtml(dom.window.document, url);
    const source = isXSourceUrl(url) ? xPostRoot(dom.window.document, url) : dom.window.document.querySelector('article, main, [role="main"]');
    if (isXSourceUrl(url) && !source) return null;
    if (source) {
      const copy = source.cloneNode(true) as Element;
      copy.querySelectorAll(removedContent).forEach((node) => node.remove());
      return copy.outerHTML;
    }
    return new Readability(dom.window.document, { charThreshold: 1 }).parse()?.content ?? null;
  } finally { dom.window.close(); }
}
