import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { JSDOM } from 'jsdom';
import type { SourceCapture } from '../shared/contracts.ts';
import type { ArticleDocument } from '../shared/document.ts';
import { imageSignature } from '../shared/images.ts';
import { isRelevantArticleImage, selectArticleHtml, sourceForImage } from './content.ts';
import { extractXArticle } from './x-article.ts';
const HTML_LIMIT = 5 * 1024 * 1024;
const IMAGE_LIMIT = 10 * 1024 * 1024;
const MEDIA_WIRE_LIMIT = 28 * 1024 * 1024;
const MAX_IMAGES = 30;
const TIMEOUT = 20_000;
const REDIRECTS = 5;

export class FetchError extends Error {
  constructor(readonly code: string, message = code) { super(message); this.name = 'FetchError'; }
}

function publicAddress(ip: string): boolean {
  if (ip.includes(':')) {
    const value = ip.toLowerCase();
    if (value === '::1' || value === '::' || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe8') || value.startsWith('fe9') || value.startsWith('fea') || value.startsWith('feb') || value.startsWith('ff') || value.startsWith('2001:db8:') || !(value.startsWith('2') || value.startsWith('3'))) return false;
    if (value.startsWith('::ffff:')) return publicAddress(value.slice(7));
    return true;
  }
  const octets = ip.split('.').map(Number);
  if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = octets;
  const c = octets[2]; const d = octets[3];
  return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2) || (b === 88 && c === 99))) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113) || (a === 255 && b === 255 && c === 255 && d === 255));
}

export type ResolvedAddress = { address: string; family: 4 | 6 };
export type ResolveHost = (hostname: string) => Promise<ResolvedAddress[]>;
export type RequestBytes = (url: URL, address: ResolvedAddress, limit: number, signal?: AbortSignal, deadlineAt?: number) => Promise<{ status: number; headers: Record<string, string | undefined>; bytes: Uint8Array }>;
type NodeRequester = (url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;

const systemResolve: ResolveHost = async (hostname) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((item) => ({ address: item.address, family: item.family as 4 | 6 }));
};

export const nodeRequest = (url: URL, address: ResolvedAddress, limit: number, signal?: AbortSignal, deadlineAt = Date.now() + TIMEOUT, requestImpl?: NodeRequester): ReturnType<RequestBytes> => new Promise((resolve, reject) => {
  const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const req = (requestImpl ?? transport)(url, { method: 'GET', family: address.family,
    headers: { 'user-agent': 'PersonalReader/1.0 (+private article fetch)', accept: 'text/html,application/xhtml+xml,image/avif,image/webp,image/png,image/jpeg,image/gif' },
    lookup: (_hostname, options, callback) => {
      const invoke = callback as (...values: unknown[]) => void;
      if (options && typeof options === 'object' && 'all' in options && options.all) invoke(null, [{ address: address.address, family: address.family }]);
      else invoke(null, address.address, address.family);
    } }, (res) => {
      const chunks: Uint8Array[] = []; let size = 0;
      res.on('data', (chunk: Uint8Array) => { size += chunk.byteLength; if (size > limit) { req.destroy(new FetchError('response_too_large')); return; } chunks.push(chunk); });
      res.on('end', () => {
        const headers: Record<string, string | undefined> = {};
        for (const [key, value] of Object.entries(res.headers)) headers[key] = Array.isArray(value) ? value.join(', ') : value;
        resolve({ status: res.statusCode ?? 0, headers, bytes: join(chunks, size) });
      });
    });
  let finished = false;
  const cleanup = () => { if (finished) return; finished = true; clearTimeout(timer); signal?.removeEventListener('abort', abort); };
  const abort = () => req.destroy(new FetchError('request_aborted'));
  const timer = setTimeout(() => req.destroy(new FetchError('request_timeout')), Math.max(1, deadlineAt - Date.now()));
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  req.on('close', cleanup);
  req.on('error', (error) => { cleanup(); reject(error); });
  req.end();
});

function join(chunks: Uint8Array[], size: number): Uint8Array {
  const bytes = new Uint8Array(size); let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  return bytes;
}

function charset(headers: Record<string, string | undefined>, bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  const declared = headers['content-type']?.match(/charset\s*=\s*["']?([^;"'\s]+)/i)?.[1];
  if (declared) return declared.toLowerCase();
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 8192));
  return head.match(/<meta[^>]+charset\s*=\s*["']?([^\s"'/>]+)/i)?.[1]?.toLowerCase() ?? 'utf-8';
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number, code: string, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new FetchError(code)), milliseconds); });
  const aborted = new Promise<never>((_, reject) => {
    if (!signal) return;
    onAbort = () => reject(new FetchError('request_aborted'));
    if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, timeout, aborted]).finally(() => { clearTimeout(timer); if (onAbort) signal?.removeEventListener('abort', onAbort); });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function noteBody(payload: Record<string, unknown>): { text: string; range?: unknown; urls?: unknown[] } | null {
  const note = record(payload.note_tweet);
  const result = record(record(note?.note_tweet_results)?.result) ?? record(record(note?.result));
  const extended = record(payload.extended_tweet);
  const previewLength = typeof payload.text === 'string' ? payload.text.length : 0;
  for (const candidate of [result, record(result?.note_tweet), record(note?.note_tweet), note, extended, payload]) {
    const text = typeof candidate?.full_text === 'string' ? candidate.full_text : candidate && typeof candidate.text === 'string' && candidate !== payload && candidate.text.length > previewLength ? candidate.text : null;
    if (candidate && text) {
      const entities = record(candidate.entities) ?? record(candidate.entity_set);
      return { text, range: candidate.display_text_range ?? candidate.display_range, urls: Array.isArray(entities?.urls) ? entities.urls : [] };
    }
  }
  if (typeof payload.full_text === 'string' && payload.full_text.length) return { text: payload.full_text, range: payload.display_text_range, urls: Array.isArray(record(payload.entities)?.urls) ? record(payload.entities)?.urls as unknown[] : [] };
  return null;
}

function fxNotePayload(bytes: Uint8Array, id: string, previewLength: number): { payload: Record<string, unknown>; text: string; completeRange: boolean; relatedReference?: { text: string; url: string } } | null {
  let root: Record<string, unknown> | null;
  try { root = record(JSON.parse(new TextDecoder().decode(bytes))); } catch { return null; }
  if (root?.code !== 200) return null;
  const tweet = record(root.tweet);
  if (!tweet || String(tweet.id ?? '') !== id || tweet.is_note_tweet !== true) return null;
  try {
    const sourceUrl = new URL(String(tweet.url ?? ''));
    if (!['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(sourceUrl.hostname.toLowerCase()) || !new RegExp(`(?:^|/)status/${id}/?$`).test(sourceUrl.pathname)) return null;
  } catch { return null; }
  const rawText = record(tweet.raw_text);
  if (typeof rawText?.text !== 'string' || rawText.text.length <= previewLength || rawText.text.length > 100_000) return null;
  const text = rawText.text;
  const range = rawText.display_text_range;
  const completeRange = Array.isArray(range) && range.length === 2 && range[0] === 0 && range[1] === text.length;
  const facets = Array.isArray(rawText.facets) ? rawText.facets.slice(0, 1000) : [];
  const links: Record<string, unknown>[] = [];
  for (const rawFacet of facets) {
    const facet = record(rawFacet); const indices = facet?.indices;
    if (!Array.isArray(indices) || indices.length !== 2 || !indices.every(Number.isSafeInteger)) continue;
    const [start, end] = indices as number[];
    if (start < 0 || end <= start || end > text.length || typeof facet?.original !== 'string' || text.slice(start, end) !== facet.original) continue;
    if (typeof facet.replacement !== 'string') continue;
    try {
      const target = new URL(facet.replacement);
      if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) continue;
      links.push({ url: facet.original, expanded_url: target.href, indices: [start, end] });
    } catch { /* malformed facet destination is ignored without changing text */ }
  }
  const author = record(tweet.author) ?? {};
  const payload: Record<string, unknown> = {
    id_str: id, text,
    // Keep source text verbatim. Facets are metadata only; they never rewrite it.
    display_text_range: completeRange ? range : [0, text.length],
    entities: { urls: links },
    created_at: typeof tweet.created_at === 'string' ? tweet.created_at : null,
    user: { name: author.name, screen_name: author.screen_name },
    photos: [], mediaDetails: [],
  };
  let relatedReference: { text: string; url: string } | undefined;
  const quote = record(tweet.quote); const article = record(quote?.article);
  if (typeof article?.title === 'string' && article.title.trim() && article.title.length <= 500 && typeof quote?.url === 'string') {
    try {
      const quoteUrl = new URL(quote.url);
      if (['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(quoteUrl.hostname.toLowerCase()) && /\/status\/\d+\/?$/.test(quoteUrl.pathname)) relatedReference = { text: article.title, url: quoteUrl.href };
    } catch { /* malformed onward reference is omitted */ }
  }
  if (relatedReference) payload.relatedReference = relatedReference;
  return { payload, text, completeRange, ...(relatedReference ? { relatedReference } : {}) };
}

async function safeRequest(url: URL, limit: number, resolver: ResolveHost, transport: RequestBytes, signal?: AbortSignal) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new FetchError('unsafe_url');
  if (signal?.aborted) throw new FetchError('request_aborted');
  const deadlineAt = Date.now() + TIMEOUT;
  let addresses: ResolvedAddress[];
  try { addresses = await withTimeout(resolver(url.hostname), TIMEOUT, 'request_timeout', signal); }
  catch (error) { if (error instanceof FetchError) throw error; throw new FetchError('source_unavailable'); }
  if (!addresses.length || addresses.some(({ address }) => !publicAddress(address))) throw new FetchError('unsafe_destination');
  // Pin a vetted address into the socket lookup so validation and connection use one resolution.
  if (Date.now() >= deadlineAt) throw new FetchError('request_timeout');
  try { return await transport(url, addresses[0], limit, signal, deadlineAt); }
  catch (error) { if (error instanceof FetchError) throw error; throw new FetchError('source_unavailable'); }
}

async function fetchXArticleCapture(fxArticleUrl: URL, wrapperId: string, expectedArticleId: string | undefined, submittedUrl: string,
  capturedAt: string, resolver: ResolveHost, transport: RequestBytes, signal?: AbortSignal, includeImages = true): Promise<SourceCapture | null> {
  const articleResult = await safeRequest(fxArticleUrl, HTML_LIMIT, resolver, transport, signal);
  const articleType = articleResult.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? '';
  const extracted = articleResult.status >= 200 && articleResult.status < 300 && articleType === 'application/json'
    ? extractXArticle(articleResult.bytes, wrapperId, expectedArticleId) : null;
  if (!extracted) return null;

  const media: SourceCapture['media'] = [];
  const warnings = new Set(extracted.document.warnings ?? []);
  let wireBytes = 0;
  const images = extracted.document.blocks.filter((block) => block.type === 'image');
  for (const [index, rawBlock] of images.entries()) {
    const block = rawBlock as Extract<ArticleDocument['blocks'][number], { type: 'image' }>;
    const id = block.id;
    const sourceUrl = block.sourceUrl;
    if (index >= MAX_IMAGES || wireBytes >= MEDIA_WIRE_LIMIT) { warnings.add('image_payload_limit_reached'); continue; }
    if (!sourceUrl) { warnings.add('one_or_more_images_unavailable'); continue; }
    if (!includeImages) { warnings.add('one_or_more_images_unavailable'); continue; }
    try {
      const imageUrl = new URL(sourceUrl); imageUrl.searchParams.set('name', '4096x4096');
      const image = await fetchPublicImage(imageUrl.href, { resolve: resolver, request: transport, signal });
      const size = Math.ceil(image.bytes.byteLength / 3) * 4;
      if (media.length >= MAX_IMAGES || wireBytes + size > MEDIA_WIRE_LIMIT) { warnings.add('image_payload_limit_reached'); continue; }
      wireBytes += size;
      media.push({ id, bytes: image.bytes, contentType: image.contentType, caption: block.caption, alt: block.alt, sourceUrl: imageUrl.href });
      block.objectKey = id;
      block.sourceUrl = imageUrl.href;
    } catch (error) {
      if (error instanceof FetchError && error.code === 'request_aborted') throw error;
      warnings.add('one_or_more_images_unavailable');
    }
  }
  if (!images.length && !extracted.document.blocks.length) warnings.add('article_body_not_found');
  extracted.document.completeness = warnings.size ? 'incomplete' : 'complete';
  if (warnings.size) extracted.document.warnings = [...warnings];
  return {
    submittedUrl, finalUrl: extracted.articleUrl, canonicalUrl: extracted.articleUrl,
    captureUrl: fxArticleUrl.href, status: articleResult.status, contentType: 'application/json',
    rawBytes: articleResult.bytes, rawHtml: null, text: null, document: extracted.document, media,
    capturedAt, ...(warnings.size ? { incompleteReason: [...warnings][0] } : {}),
  };
}

export async function fetchSource(url: string, options: { resolve?: ResolveHost; request?: RequestBytes; capturedAt?: string; signal?: AbortSignal; includeImages?: boolean } = {}): Promise<SourceCapture> {
  const resolver = options.resolve ?? systemResolve; const transport = options.request ?? nodeRequest;
  let current: URL;
  try { current = new URL(url); } catch { throw new FetchError('invalid_url'); }
  if (!['http:','https:'].includes(current.protocol) || current.username || current.password) throw new FetchError('unsafe_url');
  const submittedUrl = url;
  const isXHost = ['x.com','www.x.com','twitter.com','www.twitter.com'].includes(current.hostname.toLowerCase());
  const articleAliasMatch = isXHost ? current.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/article\/(\d+)\/?$/) : null;
  const xArticleAlias = articleAliasMatch && articleAliasMatch[1].toLowerCase() !== 'i' ? articleAliasMatch : null;
  const xStatus = isXHost ? current.pathname.match(/\/status\/(\d+)/) : null;
  const xWrapperId = xArticleAlias?.[2] ?? xStatus?.[1] ?? null;
  if (xArticleAlias && xWrapperId) {
    const fxArticleUrl = new URL(`https://api.fxtwitter.com/status/${xWrapperId}`);
    try {
      const articleCapture = await fetchXArticleCapture(fxArticleUrl, xWrapperId, undefined, submittedUrl,
        options.capturedAt ?? new Date().toISOString(), resolver, transport, options.signal, options.includeImages !== false);
      if (articleCapture) return articleCapture;
    } catch (error) { if (error instanceof FetchError && error.code === 'request_aborted') throw error; }
  }
  if (xWrapperId) {
    const id = xWrapperId;
    const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
    const widgetUrl = new URL('https://cdn.syndication.twimg.com/tweet-result');
    widgetUrl.searchParams.set('id', id); widgetUrl.searchParams.set('lang', 'en'); widgetUrl.searchParams.set('token', token);
    try {
      const result = await safeRequest(widgetUrl, HTML_LIMIT, resolver, transport, options.signal);
      const responseType = result.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? '';
      if (result.status >= 200 && result.status < 300 && responseType === 'application/json') {
        const rawHtml = null;
        const rawBytes = result.bytes;
        let payload: Record<string, unknown> | null = null;
        try { const parsed = JSON.parse(new TextDecoder().decode(rawBytes)); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>; } catch { /* malformed public embed JSON falls through to ordinary page capture */ }
        if (payload && String(payload.id_str ?? payload.id ?? '') === id && typeof payload.text === 'string') {
          const articlePointer = record(payload.article);
          const articleRestId = typeof articlePointer?.rest_id === 'string' ? articlePointer.rest_id
            : typeof articlePointer?.rest_id === 'number' && Number.isSafeInteger(articlePointer.rest_id) ? String(articlePointer.rest_id) : '';
          const shouldFetchArticle = !xArticleAlias && /^\d{10,30}$/.test(articleRestId);
          if (shouldFetchArticle) {
            const fxArticleUrl = new URL(`https://api.fxtwitter.com/status/${id}`);
            try {
              const articleCapture = await fetchXArticleCapture(fxArticleUrl, id, articleRestId, submittedUrl,
                options.capturedAt ?? new Date().toISOString(), resolver, transport, options.signal, options.includeImages !== false);
              if (articleCapture) return articleCapture;
            } catch (error) {
              if (error instanceof FetchError && error.code === 'request_aborted') throw error;
            }
          }
          // A wrapper that advertises an X Article must never be published as
          // a complete short post if the full article body cannot be fetched.
          if (articlePointer || xArticleAlias) {
            const warning = 'long_post_body_unavailable';
            const canonicalUrl = `https://x.com/i/status/${id}`;
            const user = record(payload.user) ?? {};
            const author = typeof user.name === 'string' && typeof user.screen_name === 'string' ? `${user.name} @${user.screen_name}` : null;
            const publishedAt = typeof payload.created_at === 'string' && Number.isFinite(Date.parse(payload.created_at)) ? new Date(payload.created_at).toISOString() : null;
            const document: ArticleDocument = { blocks: [{ id: 'post-text', type: 'paragraph', text: payload.text }], captureKind: 'fetched_link', completeness: 'incomplete', warnings: [warning], sourceMetadata: { title: null, author, siteName: 'X', publishedAt } };
            return { submittedUrl, finalUrl: canonicalUrl, canonicalUrl, captureUrl: widgetUrl.href, status: 200, contentType: 'application/json', rawBytes, rawHtml, text: null, document, media: [], capturedAt: options.capturedAt ?? new Date().toISOString(), incompleteReason: warning };
          }
          let selectedPayload = payload;
          let sourceBytes = rawBytes;
          let sourceUrl = widgetUrl.href;
          let longBodyUnavailable = false;
          let fxRangeUncertain = false;
          let relatedReference: { text: string; url: string } | undefined;
          const fullNote = noteBody(payload);
          let text = fullNote?.text ?? payload.text;
          let selectedRange = fullNote?.range ?? payload.display_text_range;
          if (fullNote) {
            const fullRange = Array.isArray(fullNote.range) && fullNote.range.length === 2 && fullNote.range[0] === 0 && fullNote.range[1] === text.length;
            selectedRange = [0, text.length]; fxRangeUncertain = !fullRange;
            selectedPayload = { ...payload, text: fullNote.text, display_text_range: selectedRange, entities: { ...record(payload.entities), urls: fullNote.urls ?? [] } };
          }
          if (record(payload.note_tweet) && !fullNote) {
            const pathParts = current.pathname.split('/').filter(Boolean);
            const handle = pathParts[0] && /^[A-Za-z0-9_]{1,15}$/.test(pathParts[0]) && pathParts[0] !== 'i' ? pathParts[0] : null;
            const fxUrl = new URL(`https://api.fxtwitter.com${handle ? `/${handle}` : ''}/status/${id}`);
            try {
              const fxResult = await safeRequest(fxUrl, HTML_LIMIT, resolver, transport, options.signal);
              const fxType = fxResult.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? '';
              if (fxResult.status >= 200 && fxResult.status < 300 && fxType === 'application/json') {
                const fx = fxNotePayload(fxResult.bytes, id, payload.text.length);
                if (fx) {
                  selectedPayload = fx.payload; sourceBytes = fxResult.bytes; sourceUrl = fxUrl.href;
                  text = fx.text; selectedRange = [0, text.length]; fxRangeUncertain = !fx.completeRange; relatedReference = fx.relatedReference;
                } else longBodyUnavailable = true;
              } else longBodyUnavailable = true;
            } catch (error) {
              if (error instanceof FetchError && error.code === 'request_aborted') throw error;
              longBodyUnavailable = true;
            }
          }
          const range = Array.isArray(selectedRange) && selectedRange.length === 2 ? selectedRange.map(Number) : [0, text.length];
          const start = Number.isInteger(range[0]) ? Math.max(0, Math.min(text.length, range[0])) : 0;
          const end = Number.isInteger(range[1]) ? Math.max(start, Math.min(text.length, range[1])) : text.length;
          const visibleText = text.slice(start, end);
          const entities = selectedPayload.entities && typeof selectedPayload.entities === 'object' ? selectedPayload.entities as Record<string, unknown> : {};
          const urls = Array.isArray(entities.urls) ? entities.urls : [];
          const links = urls.flatMap((entry) => {
            if (!entry || typeof entry !== 'object') return [];
            const item = entry as Record<string, unknown>; const indexes = Array.isArray(item.indices) ? item.indices.map(Number) : [];
            if (indexes.length !== 2 || !indexes.every(Number.isInteger)) return [];
            const linkStart = indexes[0] - start; const linkEnd = indexes[1] - start;
            if (linkStart < 0 || linkEnd > visibleText.length || linkEnd <= linkStart) return [];
            const expanded = typeof item.expanded_url === 'string' ? item.expanded_url : typeof item.url === 'string' ? item.url : null;
            if (!expanded) return [];
            try { const target = new URL(expanded); if (!['http:', 'https:'].includes(target.protocol)) return []; return [{ exactText: visibleText.slice(linkStart, linkEnd), url: target.href, start: linkStart, end: linkEnd }]; } catch { return []; }
          });
          const details = Array.isArray(payload.mediaDetails) ? payload.mediaDetails : [];
          const photos = Array.isArray(payload.photos) ? payload.photos : details.filter((item) => !!item && typeof item === 'object' && (item as Record<string, unknown>).type === 'photo');
          const media: SourceCapture['media'] = []; const blocks: ArticleDocument['blocks'] = [];
          if (visibleText) blocks.push({ id: 'post-text', type: 'paragraph', text: visibleText, ...(links.length ? { links } : {}) });
          if (relatedReference) blocks.push({ id: 'quoted-article-reference', type: 'paragraph', text: relatedReference.text, links: [{ exactText: relatedReference.text, url: relatedReference.url, start: 0, end: relatedReference.text.length }] });
          let incompleteReason: string | undefined = longBodyUnavailable ? 'long_post_body_unavailable' : fxRangeUncertain ? 'long_post_range_uncertain' : undefined; let wireBytes = 0;
          for (const [index, rawPhoto] of photos.entries()) {
            if (!rawPhoto || typeof rawPhoto !== 'object') { incompleteReason ??= 'one_or_more_images_unavailable'; continue; }
            const photo = rawPhoto as Record<string, unknown>;
            const matchingDetail = (details.find((item) => item && typeof item === 'object' && String((item as Record<string, unknown>).media_url_https ?? '').split('/').at(-1)?.split('.')[0] === String(photo.url ?? '').split('/').at(-1)?.split('.')[0])
              ?? details.filter((item) => item && typeof item === 'object' && (item as Record<string, unknown>).type === 'photo')[index]) as Record<string, unknown> | undefined;
            let imageUrl: URL | null = null;
            try {
              const candidate = new URL(typeof photo.url === 'string' ? photo.url : String(matchingDetail?.media_url_https ?? ''));
              if (candidate.hostname === 'pbs.twimg.com' && candidate.protocol === 'https:') { candidate.searchParams.set('name', '4096x4096'); imageUrl = candidate; }
            } catch { /* unsupported or malformed photo URL */ }
            const id = `x-image-${index + 1}`;
            let image: { bytes: Uint8Array; contentType: string } | null = null;
            if (!imageUrl) incompleteReason ??= 'one_or_more_images_unavailable';
            if (index >= MAX_IMAGES || media.length >= MAX_IMAGES || wireBytes >= MEDIA_WIRE_LIMIT) incompleteReason ??= 'image_payload_limit_reached';
            else if (imageUrl && options.includeImages !== false) {
              try { image = await fetchPublicImage(imageUrl.href, { resolve: resolver, request: transport, signal: options.signal }); }
              catch (error) { if (error instanceof FetchError && error.code === 'request_aborted') throw error; incompleteReason ??= 'one_or_more_images_unavailable'; }
            } else if (options.includeImages === false) incompleteReason ??= 'one_or_more_images_unavailable';
            if (image) {
              const size = Math.ceil(image.bytes.byteLength / 3) * 4;
              if (media.length >= MAX_IMAGES || wireBytes + size > MEDIA_WIRE_LIMIT) { incompleteReason ??= 'image_payload_limit_reached'; }
              else { wireBytes += size; media.push({ id, bytes: image.bytes, contentType: image.contentType, caption: null, alt: typeof matchingDetail?.ext_alt_text === 'string' ? matchingDetail.ext_alt_text : null, sourceUrl: imageUrl!.href }); }
            }
            const dimensions = photo.width && photo.height ? { width: Number(photo.width), height: Number(photo.height) } : {};
            blocks.push({ id, type: 'image', objectKey: media.some((asset) => asset.id === id) ? id : '', alt: typeof matchingDetail?.ext_alt_text === 'string' ? matchingDetail.ext_alt_text : null, caption: null, sourceUrl: imageUrl?.href ?? null, ...dimensions });
          }
          if (!visibleText && !photos.length) incompleteReason ??= 'article_body_not_found';
          const user = selectedPayload.user && typeof selectedPayload.user === 'object' ? selectedPayload.user as Record<string, unknown> : {};
          const publishedAt = typeof selectedPayload.created_at === 'string' && Number.isFinite(Date.parse(selectedPayload.created_at)) ? new Date(selectedPayload.created_at).toISOString() : null;
          const handle = typeof user.screen_name === 'string' ? user.screen_name : null;
          const authorName = typeof user.name === 'string' ? user.name : null;
          const canonicalUrl = handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/status/${id}`;
          const document: ArticleDocument = { blocks, captureKind: 'fetched_link', completeness: incompleteReason ? 'incomplete' : 'complete', ...(incompleteReason ? { warnings: [incompleteReason] } : {}), sourceMetadata: { title: null, author: authorName && handle ? `${authorName} @${handle}` : authorName ?? (handle ? `@${handle}` : null), siteName: 'X', publishedAt } };
          return { submittedUrl, finalUrl: canonicalUrl, canonicalUrl, captureUrl: sourceUrl, status: 200, contentType: 'application/json', rawBytes: sourceBytes, rawHtml, text: null, document, media, capturedAt: options.capturedAt ?? new Date().toISOString(), ...(incompleteReason ? { incompleteReason } : {}) };
        }
      }
    } catch (error) {
      if (error instanceof FetchError && error.code === 'request_aborted') throw error;
      // Public syndication access is best-effort; the ordinary public page path below remains available.
    }
  }
  for (let redirects = 0; redirects <= REDIRECTS; redirects++) {
    const result = await safeRequest(current, HTML_LIMIT, resolver, transport, options.signal);
    if ([301, 302, 303, 307, 308].includes(result.status)) {
      if (redirects === REDIRECTS) throw new FetchError('too_many_redirects');
      const location = result.headers.location;
      if (!location) throw new FetchError('redirect_without_location');
      current = new URL(location, current);
      continue;
    }
    const contentType = result.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? null;
    if (result.status < 200 || result.status >= 300 || !contentType?.includes('html')) return {
      submittedUrl, finalUrl: current.href, status: result.status, contentType, rawBytes: result.bytes, rawHtml: null, text: null, media: [], capturedAt: options.capturedAt ?? new Date().toISOString(), incompleteReason: result.status === 403 || result.status === 401 ? 'source_blocked' : 'source_unavailable',
    };
    let rawHtml: string;
    try { rawHtml = new TextDecoder(charset(result.headers, result.bytes), { fatal: false }).decode(result.bytes); }
    catch { throw new FetchError('unsupported_charset'); }
    const media: SourceCapture['media'] = [];
    let articleImageCount = 0;
    let mediaWireBytes = 0;
    let imageLimitReached = false;
    const dom = new JSDOM(rawHtml, { url: current.href, runScripts: 'outside-only' });
    try {
      const selectedHtml = selectArticleHtml(rawHtml, current.href);
      if (selectedHtml) {
        const articleDom = new JSDOM(selectedHtml, { url: current.href, runScripts: 'outside-only' });
        try {
          const images = [...articleDom.window.document.querySelectorAll('img')].filter(isRelevantArticleImage);
          articleImageCount = options.includeImages === false ? 0 : images.length;
          for (const [index, image] of images.entries()) {
            if (options.includeImages === false) continue;
            if (media.length >= MAX_IMAGES) { imageLimitReached = true; break; }
            const source = sourceForImage(image, current.href); if (!source) continue;
            let imageUrl: URL; try { imageUrl = new URL(source); } catch { continue; }
            const figure = image.closest('figure'); const caption = figure?.querySelector('figcaption')?.textContent ?? null;
            try {
              const result = await fetchPublicImage(imageUrl.href, { resolve: resolver, request: transport, signal: options.signal });
              const wireSize = Math.ceil(result.bytes.byteLength / 3) * 4;
              if (mediaWireBytes + wireSize > MEDIA_WIRE_LIMIT) { imageLimitReached = true; break; }
              mediaWireBytes += wireSize;
              media.push({ id: `image-${index + 1}`, bytes: result.bytes, contentType: result.contentType, caption, alt: image.getAttribute('alt'), sourceUrl: imageUrl.href });
            } catch (error) { if (error instanceof FetchError && error.code === 'request_aborted') throw error; /* blocked, oversized, or active image: mark the returned capture incomplete below */ }
          }
        } finally { articleDom.window.close(); }
      }
    } finally { dom.window.close(); }
    const incompleteReason = imageLimitReached ? 'image_payload_limit_reached' : articleImageCount > media.length ? 'one_or_more_images_unavailable' : undefined;
    let canonicalUrl: string | null = null;
    try {
      const metaDom = new JSDOM(rawHtml, { url: current.href, runScripts: 'outside-only' });
      const candidate = metaDom.window.document.querySelector('link[rel~="canonical"]')?.getAttribute('href') ?? metaDom.window.document.querySelector('meta[property="og:url"]')?.getAttribute('content');
      if (candidate) { const canonical = new URL(candidate, current); if (['http:', 'https:'].includes(canonical.protocol) && !canonical.username && !canonical.password) canonicalUrl = canonical.href; }
      metaDom.window.close();
    } catch { /* malformed metadata never changes the submitted source address */ }
    return { submittedUrl, finalUrl: current.href, canonicalUrl, status: result.status, contentType, rawBytes: result.bytes, rawHtml, text: null, media, capturedAt: options.capturedAt ?? new Date().toISOString(), ...(incompleteReason ? { incompleteReason } : {}) };
  }
  throw new FetchError('too_many_redirects');
}

export async function fetchPublicImage(url: string, options: { resolve?: ResolveHost; request?: RequestBytes; signal?: AbortSignal } = {}) {
  let parsed = new URL(url); const resolver = options.resolve ?? systemResolve; const transport = options.request ?? nodeRequest;
  let result: Awaited<ReturnType<RequestBytes>> | undefined;
  for (let redirects = 0; redirects <= REDIRECTS; redirects++) {
    result = await safeRequest(parsed, IMAGE_LIMIT, resolver, transport, options.signal);
    if (![301,302,303,307,308].includes(result.status)) break;
    if (redirects === REDIRECTS || !result.headers.location) throw new FetchError('too_many_redirects');
    parsed = new URL(result.headers.location, parsed);
  }
  if (!result) throw new FetchError('unsafe_image');
  const type = result.headers['content-type']?.split(';')[0].trim().toLowerCase() ?? '';
  if (result.status < 200 || result.status >= 300 || !imageSignature(type, result.bytes)) throw new FetchError('unsafe_image');
  return { bytes: result.bytes, contentType: type };
}
