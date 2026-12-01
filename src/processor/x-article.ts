import type { ArticleBlock, ArticleDocument, ArticleLink } from '../shared/document.ts';

type JsonRecord = Record<string, unknown>;

function object(value: unknown): JsonRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

function publicImage(value: unknown): { url: string; width: number | null; height: number | null } | null {
  const info = object(value);
  if (!info || typeof info.original_img_url !== 'string') return null;
  try {
    const url = new URL(info.original_img_url);
    if (url.protocol !== 'https:' || url.hostname !== 'pbs.twimg.com' || url.username || url.password) return null;
    return {
      url: url.href,
      width: dimension(info.original_img_width),
      height: dimension(info.original_img_height),
    };
  } catch { return null; }
}

function dimension(value: unknown): number | null {
  return Number.isInteger(value) && Number(value) > 0 && Number(value) <= 10000 ? Number(value) : null;
}

function safeLink(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const candidate = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}(?::\d+)?(?:[/?#][^\s]*)?$/.test(value)
      ? `https://${value}` : value;
    const url = new URL(candidate);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function entityEntries(value: unknown): Map<string, JsonRecord> {
  const entries = new Map<string, JsonRecord>();
  if (Array.isArray(value)) {
    for (const raw of value) {
      const entry = object(raw); const key = entry?.key; const body = object(entry?.value);
      if (typeof key === 'string' && body) entries.set(key, body);
    }
  } else {
    const record = object(value);
    for (const [key, raw] of Object.entries(record ?? {})) {
      const body = object(raw);
      if (body) entries.set(key, body);
    }
  }
  return entries;
}

function jsRange(text: string, startValue: unknown, endValue: unknown): { start: number; end: number } | null {
  if (!Number.isSafeInteger(startValue) || !Number.isSafeInteger(endValue)) return null;
  const characters = Array.from(text); const startPoint = Number(startValue); const endPoint = Number(endValue);
  if (startPoint < 0 || endPoint <= startPoint || endPoint > characters.length) return null;
  return { start: characters.slice(0, startPoint).join('').length, end: characters.slice(0, endPoint).join('').length };
}

function blockLinks(text: string, ranges: unknown, entities: Map<string, JsonRecord>, data: unknown): ArticleLink[] {
  const links: ArticleLink[] = [];
  for (const raw of Array.isArray(ranges) ? ranges : []) {
    const range = object(raw);
    const key = range?.key; const offset = range?.offset; const length = range?.length;
    if (!Number.isSafeInteger(key) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length)) continue;
    const entity = entities.get(String(key));
    if (entity?.type !== 'LINK') continue;
    const data = object(entity.data);
    const target = safeLink(data?.url ?? data?.expanded_url);
    // DraftJS article offsets are Unicode code points; the reader's ranges use
    // JavaScript UTF-16 offsets. Convert the boundary without touching text.
    const position = jsRange(text, offset, Number(offset) + Number(length));
    if (!target || !position) continue;
    links.push({ exactText: text.slice(position.start, position.end), url: target, ...position });
  }
  const dataUrls = object(data)?.urls;
  if (Array.isArray(dataUrls)) for (const raw of dataUrls) {
    const entry = object(raw);
    const position = jsRange(text, entry?.fromIndex, entry?.toIndex);
    const target = safeLink(entry?.url ?? entry?.expanded_url ?? entry?.target ?? entry?.text);
    if (!entry || !position || !target) continue;
    const exactText = text.slice(position.start, position.end);
    if (typeof entry.text === 'string' && entry.text !== exactText) continue;
    links.push({ exactText, url: target, ...position });
  }
  return links;
}

/** Convert the public FxEmbed representation of an X Article without rewriting its source text. */
export function extractXArticle(bytes: Uint8Array, wrapperId: string, expectedArticleId?: string): { document: ArticleDocument; articleUrl: string; publishedAt: string | null } | null {
  let root: JsonRecord | null;
  try { root = object(JSON.parse(new TextDecoder().decode(bytes))); } catch { return null; }
  if (root?.code !== 200) return null;
  const tweet = object(root.tweet);
  if (!tweet || String(tweet.id ?? '') !== wrapperId) return null;
  try {
    const tweetUrl = new URL(String(tweet.url ?? ''));
    if (!['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'].includes(tweetUrl.hostname.toLowerCase()) || !new RegExp(`(?:^|/)status/${wrapperId}/?$`).test(tweetUrl.pathname)) return null;
  } catch { return null; }

  const article = object(tweet.article);
  if (!article) return null;
  const articleId = typeof article.id === 'string' ? article.id
    : typeof article.id === 'number' && Number.isSafeInteger(article.id) ? String(article.id) : '';
  const title = typeof article?.title === 'string' ? article.title : '';
  const content = object(article?.content);
  if (!/^\d{10,30}$/.test(articleId) || (expectedArticleId && articleId !== expectedArticleId) || !title.trim() || title.length > 500 || !content || !Array.isArray(content.blocks)) return null;

  const articleUrl = `https://x.com/i/article/${articleId}`;
  const entities = entityEntries(content.entityMap);
  const mediaEntities = Array.isArray(article.media_entities) ? article.media_entities : [];
  const mediaById = new Map<string, JsonRecord>();
  for (const raw of mediaEntities) {
    const media = object(raw);
    if (typeof media?.media_id === 'string') mediaById.set(media.media_id, media);
  }

  const blocks: ArticleBlock[] = [];
  const warnings = new Set<string>();
  let imageSequence = 0;
  let hasBodyContent = false;
  let pendingList: { ordered: boolean; items: string[]; links: ArticleLink[] } | null = null;
  const flushList = () => {
    if (pendingList?.items.length) blocks.push({ id: `x-article-list-${blocks.length + 1}`, type: 'list', ordered: pendingList.ordered, items: pendingList.items, ...(pendingList.links.length ? { links: pendingList.links } : {}) });
    pendingList = null;
  };
  const pushImage = (mediaId: string | null, rawInfo: unknown, alt: string | null = null) => {
    const match = mediaId ? mediaById.get(mediaId) : null;
    const source = publicImage(rawInfo ?? match?.media_info);
    const id = `x-article-image-${++imageSequence}`;
    if (!source) warnings.add('one_or_more_images_unavailable');
    blocks.push({ id, type: 'image', objectKey: '', alt, caption: null, sourceUrl: source?.url ?? null, width: source?.width, height: source?.height });
  };

  const cover = object(article.cover_media);
  if (cover) {
    const info = object(cover.media_info);
    pushImage(typeof cover.media_id === 'string' ? cover.media_id : null, info, typeof info?.alt_text === 'string' ? info.alt_text : null);
  }

  const blockList = content.blocks.slice(0, 1000);
  if (content.blocks.length > blockList.length) warnings.add('article_block_limit_reached');
  for (const [index, raw] of blockList.entries()) {
    const block = object(raw);
    if (!block) { flushList(); warnings.add('article_block_unavailable'); continue; }
    const type = typeof block.type === 'string' ? block.type : '';
    const data = object(block.data);
    const text = typeof block.text === 'string' ? block.text : typeof data?.text === 'string' ? data.text : '';
    const ranges = block.entityRanges;

    if (type === 'atomic') {
      flushList();
      const referenced = Array.isArray(ranges) ? ranges.map((entry) => object(entry)?.key).filter(Number.isSafeInteger).map(String) : [];
      let recognized = false;
      for (const key of referenced) {
        const entity = entities.get(key);
        if (!entity) { warnings.add('article_block_unavailable'); continue; }
        if (entity?.type === 'DIVIDER' || entity?.type === 'TWEMOJI') { recognized = true; continue; }
        if (entity.type !== 'MEDIA') { warnings.add('article_block_unavailable'); continue; }
        recognized = true;
        const data = object(entity.data);
        const mediaItems = Array.isArray(data?.mediaItems) ? data.mediaItems : [];
        if (!mediaItems.length) warnings.add('one_or_more_images_unavailable');
        for (const rawItem of mediaItems) {
          const item = object(rawItem);
          const mediaId = typeof item?.mediaId === 'string' ? item.mediaId : null;
          const media = mediaId ? mediaById.get(mediaId) : null;
          if (!mediaId || !media) warnings.add('one_or_more_images_unavailable');
          const info = object(media?.media_info);
          const alt = typeof info?.alt_text === 'string' ? info.alt_text : typeof item?.altText === 'string' ? item.altText : null;
          pushImage(mediaId, info, alt);
          hasBodyContent = true;
        }
      }
      if (!recognized) warnings.add('article_block_unavailable');
      // X's DIVIDER and TWEMOJI entities are layout/decorative data. Their visual
      // whitespace is already represented by adjacent source blocks and Unicode.
      if (text.trim()) { blocks.push({ id: `x-article-block-${index + 1}`, type: 'paragraph', text }); hasBodyContent = true; }
      continue;
    }

    if (typeof block.text !== 'string' && typeof data?.text !== 'string') { flushList(); warnings.add('article_block_unavailable'); continue; }
    if (!text.trim()) { flushList(); continue; }
    hasBodyContent = true;
    const links = blockLinks(text, ranges, entities, data);
    const id = `x-article-block-${index + 1}`;
    if (type === 'unordered-list-item' || type === 'ordered-list-item') {
      const ordered = type === 'ordered-list-item';
      if (pendingList && pendingList.ordered !== ordered) flushList();
      pendingList ??= { ordered, items: [], links: [] };
      const itemIndex = pendingList.items.length;
      pendingList.items.push(text);
      pendingList.links.push(...links.map((link) => ({ ...link, itemIndex })));
    } else {
      flushList();
      if (type === 'blockquote') blocks.push({ id, type: 'quote', text, ...(links.length ? { links } : {}) });
      else if (type === 'header-one' || type === 'header-two' || type === 'header-three') blocks.push({ id, type: 'heading', level: type === 'header-three' ? 3 : 2, text, ...(links.length ? { links } : {}) });
      else {
        if (type !== 'unstyled') warnings.add('article_block_unavailable');
        blocks.push({ id, type: 'paragraph', text, ...(links.length ? { links } : {}) });
      }
    }
  }
  flushList();
  if (!hasBodyContent) warnings.add('article_body_not_found');

  const author = object(tweet.author);
  const publishedAt = typeof article.created_at === 'string' && Number.isFinite(Date.parse(article.created_at))
    ? new Date(article.created_at).toISOString()
    : typeof tweet.created_at === 'string' && Number.isFinite(Date.parse(tweet.created_at)) ? new Date(tweet.created_at).toISOString() : null;
  const authorName = typeof author?.name === 'string' ? author.name : null;
  const handle = typeof author?.screen_name === 'string' ? author.screen_name : null;
  return {
    articleUrl,
    publishedAt,
    document: {
      blocks,
      captureKind: 'fetched_link',
      completeness: warnings.size ? 'incomplete' : 'complete',
      ...(warnings.size ? { warnings: [...warnings] } : {}),
      sourceMetadata: { title, author: authorName && handle ? `${authorName} @${handle}` : authorName ?? (handle ? `@${handle}` : null), siteName: 'X', publishedAt },
    },
  };
}
