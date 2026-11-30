import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';
import type { ArticleBlock, ArticleDocument, ArticleLink, SourceCapture } from '../shared/contracts.ts';
import { selectArticleHtml } from './content.ts';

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

function rangedText(element: Element, baseUrl: string): { text: string; links: ArticleLink[] } {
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
  visit(element);
  return { text, links };
}

function trimRanges(value: { text: string; links: ArticleLink[] }): { text: string; links: ArticleLink[] } {
  const start = value.text.length - value.text.trimStart().length;
  const end = start + value.text.trim().length;
  return { text: value.text.slice(start, end), links: value.links.flatMap((link) => {
    if (link.start === undefined || link.end === undefined || link.start < start || link.end > end) return [];
    return [{ ...link, start: link.start - start, end: link.end - start }];
  }) };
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
  if (capture.text !== null) {
    const blocks = telegramTextBlocks(capture);
    for (const media of capture.media) blocks.push({ id: media.id, type: 'image', objectKey: media.bytes.byteLength ? media.id : '', alt: media.alt, caption: media.caption, sourceUrl: media.sourceUrl });
    return { blocks, completeness: capture.incompleteReason || !blocks.length ? 'incomplete' : 'complete', ...(capture.incompleteReason ? { warnings: [capture.incompleteReason] } : !blocks.length ? { warnings: ['empty_capture'] } : {}) };
  }
  if (!capture.rawHtml || capture.incompleteReason === 'source_blocked' || capture.incompleteReason === 'source_unavailable') return { blocks: [], completeness: 'incomplete', warnings: [capture.incompleteReason ?? 'missing_body'] };
  const url = capture.finalUrl ?? capture.submittedUrl ?? 'https://invalid.local/';
  const dom = new JSDOM(capture.rawHtml, { url, runScripts: 'outside-only' });
  try {
    const doc = dom.window.document;
    const semanticSource = doc.querySelector('article, main');
    const originalTitle = semanticSource?.querySelector('h1')?.textContent?.trim() || doc.querySelector('h1')?.textContent?.trim() || doc.title || '';
    const linkedIn = /linkedin\.com/i.test(url) && /sign in|join linkedin|log in to linkedin/i.test(doc.body.textContent ?? '');
    if (linkedIn) return { blocks: [], completeness: 'incomplete', warnings: ['source_blocked'] };
    const semanticHtml = selectArticleHtml(capture.rawHtml, url);
    const parsed = new Readability(doc, { keepClasses: true, charThreshold: 1 }).parse();
    if (!parsed?.content) return { blocks: [], completeness: 'incomplete', warnings: ['article_body_not_found'] };
    const articleDom = new JSDOM(semanticHtml ?? parsed.content, { url, runScripts: 'outside-only' });
    try {
      const article = semanticHtml ? (articleDom.window.document.body.firstElementChild ?? articleDom.window.document.body) : articleDom.window.document.body;
      const blocks: ArticleBlock[] = []; let sequence = 0;
      const title = originalTitle || parsed.title?.trim() || '';
      if (title) {
        const titleNode = article.querySelector('h1');
        const titleLinks = titleNode ? trimRanges(rangedText(titleNode, url)).links : [];
        blocks.push({ id: 'title', type: 'heading', level: 2, text: title, ...(titleLinks.length ? { links: titleLinks } : {}) });
      }
      const pushImage = (image: Element, caption: string | null) => {
        let sourceUrl: string | null = null;
        try { const resolved = new URL(image.getAttribute('src') ?? '', url); if (['http:', 'https:'].includes(resolved.protocol)) sourceUrl = resolved.href; } catch { /* missing or non-HTTP image source */ }
        const associated = capture.media.find((media) => media.sourceUrl === sourceUrl);
        const dimension = (name: 'width'|'height') => { const value = Number(image.getAttribute(name)); return Number.isInteger(value) && value > 0 && value <= 10000 ? value : null; };
        blocks.push({ id: `image-${++sequence}`, type: 'image', objectKey: associated?.id ?? '', alt: image.getAttribute('alt'), caption: caption ?? associated?.caption ?? null, sourceUrl, width: dimension('width'), height: dimension('height') });
      };
      const pushInline = (nodes: Node[], type: 'paragraph' | 'quote' | 'code') => {
        let text = ''; const links: ArticleLink[] = [];
        const flush = () => {
          if (!text) return;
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
        const images = Array.from(figure.querySelectorAll('img'));
        for (const image of images) pushImage(image, caption);
      };
      const emitList = (list: Element) => {
        const items: string[] = []; const links: ArticleLink[] = [];
        for (const [itemIndex, item] of Array.from(list.querySelectorAll(':scope > li')).entries()) {
          const ranged = rangedText(item, url); items.push(ranged.text);
          for (const link of ranged.links) links.push({ ...link, itemIndex });
        }
        if (items.length) blocks.push({ id: `list-${++sequence}`, type: list.tagName.toLowerCase() === 'ol' ? 'list' : 'list', ordered: list.tagName.toLowerCase() === 'ol', items, ...(links.length ? { links } : {}) });
      };
      const isBlock = (element: Element) => /^(h[1-6]|p|blockquote|pre|ul|ol|figure|table|div|section|article|main|header|aside|footer)$/.test(element.tagName.toLowerCase());
      const emitElement = (element: Element): void => {
        const tag = element.tagName.toLowerCase();
        if (tag === 'figure') { emitFigure(element); return; }
        if (tag === 'img') { pushImage(element, null); return; }
        if (tag === 'ul' || tag === 'ol') { emitList(element); return; }
        if (/^h[1-6]$/.test(tag)) {
          const ranged = rangedText(element, url); const text = ranged.text; if (!text || (tag === 'h1' && text === title)) return;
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
      if (!hasBody) return { blocks: [], completeness: 'incomplete', warnings: ['article_body_not_found'] };
      return { blocks, completeness: capture.incompleteReason ? 'incomplete' : 'complete', ...(capture.incompleteReason ? { warnings: [capture.incompleteReason] } : {}), sourceMetadata: { title: title || null, author: parsed.byline ?? null, siteName: parsed.siteName ?? null, publishedAt: parsed.publishedTime ?? null } };
    } finally { articleDom.window.close(); }
  } finally { dom.window.close(); }
}
