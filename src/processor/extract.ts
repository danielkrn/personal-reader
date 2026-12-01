import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import type { ArticleBlock, ArticleDocument, ArticleLink, SourceCapture } from '../shared/contracts.ts';
import { isLinkedInSourceUrl, isRelevantArticleImage, isXSourceUrl, selectArticleHtml, sourceForImage } from './content.ts';
import { isGitHubHostUrl, isGitHubRepositoryUrl, selectGitHubRepository, withGitHubRepository } from './github.ts';
import { imageDimensions } from './image-dimensions.ts';

type ReadabilityResult = { title?: string; byline?: string | null; siteName?: string | null; publishedTime?: string | null; content?: string } | null;
type ReadabilityClass = new (doc: Document, options?: Record<string, unknown>) => { parse(): ReadabilityResult };
const require = createRequire(import.meta.url);
const Readability = require('./vendor/readability/Readability.js') as ReadabilityClass;

function safeLink(anchor: Element, baseUrl: string): ArticleLink | null {
  const label = anchor.textContent ?? ''; const href = anchor.getAttribute('href');
  if (!label || !href) return null;
  try { const url = new URL(href, baseUrl); return ['http:', 'https:'].includes(url.protocol) ? { exactText: label, url: url.href } : null; }
  catch { return null; }
}

function rangedTextNodes(nodes: Node[], baseUrl: string): { text: string; links: ArticleLink[] } {
  let text = ''; const links: ArticleLink[] = [];
  const visit = (node: Node) => {
    if (node.nodeType === 3) { text += node.nodeValue ?? ''; return; }
    if (node.nodeType !== 1) return;
    const current = node as Element; const start = text.length;
    current.childNodes.forEach(visit);
    if (current.tagName.toLowerCase() === 'a') {
      const link = safeLink(current, baseUrl);
      if (link && text.length > start) links.push({ ...link, start, end: text.length });
    }
  };
  nodes.forEach(visit);
  return { text, links };
}
function rangedText(element: Element, baseUrl: string): { text: string; links: ArticleLink[] } { return rangedTextNodes([element], baseUrl); }

function trimRanges(value: { text: string; links: ArticleLink[] }): { text: string; links: ArticleLink[] } {
  const start = value.text.length - value.text.trimStart().length;
  const end = start + value.text.trim().length;
  return { text: value.text.slice(start, end), links: value.links.flatMap((link) => {
    if (link.start === undefined || link.end === undefined) return [];
    const clippedStart = Math.max(start, link.start); const clippedEnd = Math.min(end, link.end);
    if (clippedEnd <= clippedStart) return [];
    return [{ ...link, exactText: value.text.slice(clippedStart, clippedEnd), start: clippedStart - start, end: clippedEnd - start }];
  }) };
}

function linkedInPostMetadata(document: Document, selectedHtml: string): { title: string | null; author: string | null; publishedAt: string | null } | null {
  const selectedDom = new JSDOM(selectedHtml);
  let postText = '';
  try { postText = selectedDom.window.document.querySelector('[data-test-id="main-feed-activity-card__commentary"], .attributed-text-segment-list__content')?.textContent ?? ''; }
  finally { selectedDom.window.close(); }
  if (!postText) return null;
  const candidates: Record<string, unknown>[] = [];
  for (const script of [...document.querySelectorAll('script[type="application/ld+json"]')]) {
    try {
      const parsed: unknown = JSON.parse(script.textContent ?? '');
      const collect = (value: unknown) => {
        if (Array.isArray(value)) value.forEach(collect);
        else if (value && typeof value === 'object') {
          const item = value as Record<string, unknown>;
          const type = Array.isArray(item['@type']) ? item['@type'] : [item['@type']];
          if (type.includes('DiscussionForumPosting')) candidates.push(item);
          if (Array.isArray(item['@graph'])) collect(item['@graph']);
        }
      };
      collect(parsed);
    } catch { /* malformed structured metadata is ignored */ }
  }
  const source = candidates.find((candidate) => candidate.articleBody === postText);
  if (!source) return null;
  const authorValue = source.author && typeof source.author === 'object' ? source.author as Record<string, unknown> : null;
  const author = typeof authorValue?.name === 'string' ? authorValue.name : typeof source.author === 'string' ? source.author : null;
  const date = typeof source.datePublished === 'string' && Number.isFinite(Date.parse(source.datePublished)) ? new Date(source.datePublished).toISOString() : null;
  return { title: typeof source.headline === 'string' && source.headline.trim() ? source.headline : null, author, publishedAt: date };
}

function telegramTextBlocks(capture: SourceCapture): ArticleBlock[] {
  const text = capture.text ?? ''; const blocks: ArticleBlock[] = [];
  const pattern = /\n\s*\n/g; let start = 0; let sequence = 0;
  const push = (end: number) => {
    if (end <= start) return;
    const links = (capture.links ?? []).filter((link) => link.start < end && link.end > start && link.start >= start && link.end <= end)
      .map(({ exactText, url, start: linkStart, end: linkEnd }) => ({ exactText, url, start: linkStart - start, end: linkEnd - start }));
    blocks.push({ id: `p-${++sequence}`, type: 'paragraph', text: text.slice(start, end), ...(links.length ? { links } : {}) });
  };
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0; push(index); start = index + match[0].length;
  }
  push(text.length);
  return blocks;
}

export function extractDocument(capture: SourceCapture): ArticleDocument {
  if (capture.document) {
    const document = { ...capture.document, blocks: [...capture.document.blocks] };
    if (capture.incompleteReason) { document.completeness = 'incomplete'; document.warnings = [...new Set([...(document.warnings ?? []), capture.incompleteReason])]; }
    return document;
  }
  if (capture.text !== null) {
    const blocks = telegramTextBlocks(capture);
    for (const media of capture.media) blocks.push({ id: media.id, type: 'image', objectKey: media.bytes.byteLength ? media.id : '', alt: media.alt, caption: media.caption, sourceUrl: media.sourceUrl });
    return { blocks, completeness: capture.incompleteReason || !blocks.length ? 'incomplete' : 'complete', ...(capture.incompleteReason ? { warnings: [capture.incompleteReason] } : !blocks.length ? { warnings: ['empty_capture'] } : {}) };
  }
  if (!capture.rawHtml || capture.incompleteReason === 'source_blocked' || capture.incompleteReason === 'source_unavailable') return { blocks: [], completeness: 'incomplete', warnings: [capture.incompleteReason ?? 'missing_body'] };
  const url = capture.finalUrl ?? capture.submittedUrl ?? 'https://invalid.local/';
  const submittedUrl = capture.submittedUrl ?? url;
  const submittedIsGitHub = isGitHubRepositoryUrl(submittedUrl);
  const submittedIsGitHubHost = isGitHubHostUrl(submittedUrl);
  const finalIsGitHubRepository = isGitHubRepositoryUrl(url);
  const originalGitHubPathUnsupported = submittedIsGitHubHost && !submittedIsGitHub;
  const redirectedAwayFromGitHub = submittedIsGitHub && !finalIsGitHubRepository;
  const github = finalIsGitHubRepository && !originalGitHubPathUnsupported
    ? selectGitHubRepository(capture.rawHtml, url, submittedUrl)
    : null;
  if ((originalGitHubPathUnsupported || redirectedAwayFromGitHub || finalIsGitHubRepository) && !github) return { blocks: [], captureKind: 'fetched_link', completeness: 'incomplete', warnings: [capture.incompleteReason ?? 'article_body_not_found'] };
  const dom = new JSDOM(capture.rawHtml, { url, runScripts: 'outside-only' });
  try {
    const doc = dom.window.document;
    const linkedIn = isLinkedInSourceUrl(url);
    const semanticSource = doc.querySelector('article, main, [role="main"]');
    const originalTitle = github?.name ?? (linkedIn
      ? doc.querySelector('article.main-feed-activity-card h1')?.textContent?.trim() || doc.title || ''
      : semanticSource?.querySelector('h1')?.textContent?.trim() || doc.querySelector('h1')?.textContent?.trim() || doc.title || '');
    const semanticHtml = selectArticleHtml(capture.rawHtml, url);
    if (linkedIn && !semanticHtml) {
      const shell = /sign in|join linkedin|log in to linkedin/i.test(doc.body.textContent ?? '');
      return { blocks: [], completeness: 'incomplete', warnings: [shell ? 'source_blocked' : 'article_body_not_found'] };
    }
    const linkedInMetadata = linkedIn && semanticHtml ? linkedInPostMetadata(doc, semanticHtml) : null;
    if (isXSourceUrl(url) && !semanticHtml) {
      const shell = /sign in|log in|sign up|cookies? settings|accept all cookies|create an account/i.test(doc.body.textContent ?? '');
      return { blocks: [], completeness: 'incomplete', warnings: [shell ? 'source_blocked' : 'article_body_not_found'] };
    }
    const parsed = new Readability(doc, { keepClasses: true, charThreshold: 1 }).parse();
    if (!semanticHtml && !parsed?.content && capture.media.length) {
      const title = doc.querySelector('article h1, main h1, [role="main"] h1, h1')?.textContent?.trim() || doc.title || '';
      const blocks: ArticleBlock[] = title ? [{ id: 'title', type: 'heading', level: 2, text: title }] : [];
      for (const media of capture.media) blocks.push({ id: media.id, type: 'image', objectKey: media.bytes.byteLength ? media.id : '', alt: media.alt, caption: media.caption, sourceUrl: media.sourceUrl });
      return { blocks, completeness: capture.incompleteReason || capture.media.some(media => !media.bytes.byteLength) ? 'incomplete' : 'complete', ...((capture.incompleteReason || capture.media.some(media => !media.bytes.byteLength)) ? { warnings: [capture.incompleteReason ?? 'one_or_more_images_unavailable'] } : {}), sourceMetadata: { title: title || null, author: null, siteName: null, publishedAt: null } };
    }
    if (!semanticHtml && !parsed?.content) return { blocks: [], completeness: 'incomplete', warnings: ['article_body_not_found'] };
    const articleDom = new JSDOM(semanticHtml ?? parsed!.content!, { url, runScripts: 'outside-only' });
    try {
      const article = semanticHtml ? (articleDom.window.document.body.firstElementChild ?? articleDom.window.document.body) : articleDom.window.document.body;
      const blocks: ArticleBlock[] = []; let sequence = 0;
      const title = github?.title || linkedInMetadata?.title || originalTitle || parsed?.title?.trim() || '';
      if (title) {
        const titleNode = article.querySelector('h1');
        const titleLinks = titleNode ? trimRanges(rangedText(titleNode, url)).links : [];
        blocks.push({ id: 'title', type: 'heading', level: 2, text: title, ...(titleLinks.length ? { links: titleLinks } : {}) });
      }
      const pushImage = (image: Element, caption: string | null) => {
        if (!isRelevantArticleImage(image)) return;
        const sourceUrl = sourceForImage(image, url);
        const associated = capture.media.find((media) => media.sourceUrl === sourceUrl);
        const dimension = (name: 'width'|'height') => { const value = Number(image.getAttribute(name)); return Number.isInteger(value) && value > 0 && value <= 10000 ? value : null; };
        const intrinsic = associated ? imageDimensions(associated.bytes) : null;
        blocks.push({ id: `image-${++sequence}`, type: 'image', objectKey: associated?.bytes.byteLength ? associated.id : '', alt: image.getAttribute('alt'), caption: caption ?? associated?.caption ?? null, sourceUrl, width: intrinsic?.width ?? dimension('width'), height: intrinsic?.height ?? dimension('height') });
      };
      const pushInline = (nodes: Node[], type: 'paragraph' | 'quote' | 'code') => {
        let text = ''; const links: ArticleLink[] = [];
        const flush = () => {
          if (!text.trim()) { text = ''; links.length = 0; return; }
          blocks.push({ id: `block-${++sequence}`, type, text, ...(links.length ? { links: [...links] } : {}) });
          text = ''; links.length = 0;
        };
        const visit = (node: Node) => {
          if (node.nodeType === 3) { text += node.nodeValue ?? ''; return; }
          if (node.nodeType !== 1) return;
          const element = node as Element; const tag = element.tagName.toLowerCase();
          if (tag === 'img') { flush(); pushImage(element, null); return; }
          if (tag === 'br') { text += '\n'; return; }
          const linkStart = text.length;
          element.childNodes.forEach(visit);
          if (tag === 'a') { const link = safeLink(element, url); if (link && text.length > linkStart) links.push({ ...link, start: linkStart, end: text.length }); }
        };
        nodes.forEach(visit); flush();
      };
      const emitFigure = (figure: Element) => {
        const caption = figure.querySelector('figcaption')?.textContent ?? null;
        let inline: Node[] = [];
        const flush = () => { if (inline.length) pushInline(inline, 'paragraph'); inline = []; };
        const appendInline = (node: Node, anchors: Element[]) => {
          let wrapped = node.cloneNode(true);
          for (const anchor of [...anchors].reverse()) { const clone = anchor.cloneNode(false) as Element; clone.append(wrapped); wrapped = clone; }
          inline.push(wrapped);
        };
        const visit = (node: Node, anchors: Element[] = []) => {
          if (node.nodeType === 3) { appendInline(node, anchors); return; }
          if (node.nodeType !== 1) return;
          const element = node as Element; const tag = element.tagName.toLowerCase();
          if (tag === 'figcaption') return;
          if (tag === 'img') { flush(); pushImage(element, caption); return; }
          if (element.querySelector('img')) element.childNodes.forEach((child) => visit(child, tag === 'a' ? [...anchors, element] : anchors));
          else appendInline(node, anchors);
        };
        figure.childNodes.forEach((node) => visit(node)); flush();
      };
      const emitList = (list: Element) => {
        const ordered = list.tagName.toLowerCase() === 'ol';
        const validOrdinal = (raw: string | null) => {
          if (raw === null || !/^[+-]?\d+$/.test(raw.trim())) return undefined;
          const value = Number(raw); return Number.isSafeInteger(value) && value >= -1_000_000 && value <= 1_000_000 ? value : undefined;
        };
        let nextOrdinal = ordered ? validOrdinal(list.getAttribute('start')) ?? 1 : 1;
        let items: string[] = []; let links: ArticleLink[] = []; let itemValues: (number|null)[] = []; let listStart: number | undefined;
        const flushList = () => {
          if (items.length) blocks.push({ id: `list-${++sequence}`, type: 'list', ordered, items, ...(ordered && listStart !== undefined ? { start: listStart } : {}), ...(itemValues.some(value => value !== null) ? { itemValues } : {}), ...(links.length ? { links } : {}) });
          items = []; links = []; itemValues = []; listStart = undefined;
        };
        for (const item of Array.from(list.querySelectorAll(':scope > li'))) {
          const explicitOrdinal = ordered ? validOrdinal(item.getAttribute('value')) : undefined;
          const itemOrdinal = ordered ? explicitOrdinal ?? nextOrdinal : undefined;
          if (ordered) nextOrdinal = (itemOrdinal ?? 0) + 1;
          if (!item.querySelector('img')) {
            const ranged = trimRanges(rangedText(item, url));
            if (!ranged.text) continue;
            if (listStart === undefined) listStart = itemOrdinal;
            const itemIndex = items.length; items.push(ranged.text);
            itemValues.push(explicitOrdinal ?? null);
            links.push(...ranged.links.map(link => ({ ...link, itemIndex })));
            continue;
          }
          flushList();
          let inline: Node[] = [];
          let continuation = false;
          const appendInline = (node: Node, anchors: Element[]) => {
            let wrapped = node.cloneNode(true);
            for (const anchor of [...anchors].reverse()) { const clone = anchor.cloneNode(false) as Element; clone.append(wrapped); wrapped = clone; }
            inline.push(wrapped);
          };
          const flush = () => {
            if (!inline.length) return;
            const ranged = trimRanges(rangedTextNodes(inline, url)); inline = [];
            if (ranged.text) blocks.push({ id: `list-${++sequence}`, type: 'list', ordered, items: [ranged.text], ...(ordered && itemOrdinal !== undefined ? { start: itemOrdinal } : {}), ...(explicitOrdinal !== undefined ? { itemValues: [explicitOrdinal] } : {}), ...(continuation ? { continuation: true } : {}), ...(ranged.links.length ? { links: ranged.links.map(link => ({ ...link, itemIndex: 0 })) } : {}) });
            if (ranged.text) continuation = true;
          };
          const visit = (node: Node, anchors: Element[] = []) => {
            if (node.nodeType === 3) { appendInline(node, anchors); return; }
            if (node.nodeType !== 1) return;
            const element = node as Element; const tag = element.tagName.toLowerCase();
            if (tag === 'img') { flush(); pushImage(element, element.closest('figure')?.querySelector('figcaption')?.textContent ?? null); return; }
            if (element.querySelector('img')) element.childNodes.forEach((child) => visit(child, tag === 'a' ? [...anchors, element] : anchors));
            else appendInline(node, anchors);
          };
          item.childNodes.forEach((node) => visit(node)); flush();
        }
        flushList();
      };
      const isBlock = (element: Element) => /^(h[1-6]|p|blockquote|pre|ul|ol|figure|table|div|section|article|main|header|aside|footer)$/.test(element.tagName.toLowerCase());
      const emitElement = (element: Element): void => {
        const tag = element.tagName.toLowerCase();
        if (tag === 'figure') { emitFigure(element); return; }
        if (tag === 'img') { pushImage(element, null); return; }
        if (tag === 'ul' || tag === 'ol') { emitList(element); return; }
        if (/^h[1-6]$/.test(tag)) {
          const ranged = rangedText(element, url); const text = ranged.text; if (!text.trim() || (tag === 'h1' && text.trim() === title)) return;
          const links = ranged.links;
          const level: 2 | 3 = tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6' ? 3 : 2;
          blocks.push({ id: `heading-${++sequence}`, type: 'heading', level, text, ...(links.length ? { links } : {}) }); return;
        }
        if (tag === 'p' || tag === 'blockquote' || tag === 'pre') { pushInline(Array.from(element.childNodes), tag === 'blockquote' ? 'quote' : tag === 'pre' ? 'code' : 'paragraph'); return; }
        if (tag === 'table') { element.querySelectorAll('tr').forEach((row) => pushInline([row], 'paragraph')); return; }
        emitSequence(element);
      };
      const emitSequence = (parent: Element): void => {
        let inline: Node[] = [];
        const flush = () => { if (inline.length) pushInline(inline, 'paragraph'); inline = []; };
        for (const node of Array.from(parent.childNodes)) {
          if (node.nodeType === 3) { inline.push(node); continue; }
          if (node.nodeType !== 1) continue;
          const element = node as Element;
          if (isBlock(element) || element.tagName.toLowerCase() === 'img') { flush(); emitElement(element); }
          else inline.push(element);
        }
        flush();
      };
      emitSequence(article);
      const hasBody = blocks.some((block) => block.type === 'paragraph' || block.type === 'quote' || block.type === 'code' || block.type === 'list');
      const hasImages = blocks.some((block) => block.type === 'image');
      if (!hasBody && !hasImages) return { blocks: [], completeness: 'incomplete', warnings: ['article_body_not_found'] };
      const document: ArticleDocument = { blocks, captureKind: 'fetched_link', completeness: capture.incompleteReason ? 'incomplete' : 'complete', ...(capture.incompleteReason ? { warnings: [capture.incompleteReason] } : {}), sourceMetadata: github
        ? { title: github.name, author: github.owner, siteName: 'GitHub', publishedAt: null }
        : { title: title || null, author: linkedInMetadata?.author ?? parsed?.byline ?? null, siteName: linkedIn ? 'LinkedIn' : parsed?.siteName ?? null, publishedAt: linkedInMetadata?.publishedAt ?? parsed?.publishedTime ?? null } };
      return github ? withGitHubRepository(document, github) : document;
    } finally { articleDom.window.close(); }
  } finally { dom.window.close(); }
}
