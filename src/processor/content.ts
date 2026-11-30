import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const Readability = require('./vendor/readability/Readability.js') as new (doc: Document, options?: Record<string, unknown>) => { parse(): { content?: string } | null };
const removedContent = 'script,style,noscript,template,svg,iframe,object,embed,form,nav,[hidden],[aria-hidden="true"]';

/** The exact inert article subtree used by both image retrieval and typed extraction. */
export function selectArticleHtml(rawHtml: string, url: string): string | null {
  const dom = new JSDOM(rawHtml, { url, runScripts: 'outside-only' });
  try {
    const source = dom.window.document.querySelector('article, main');
    if (source) {
      const copy = source.cloneNode(true) as Element;
      copy.querySelectorAll(removedContent).forEach((node) => node.remove());
      return copy.outerHTML;
    }
    return new Readability(dom.window.document, { charThreshold: 1 }).parse()?.content ?? null;
  } finally { dom.window.close(); }
}
