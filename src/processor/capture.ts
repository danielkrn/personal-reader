import type { ArticleDocument, SourceCapture, SourceLink } from '../shared/contracts.ts';
import { extractDocument } from './extract.ts';
import { fetchSource, FetchError } from './fetch.ts';
import type { JobHandler, LeasedCaptureInput, ProcessorClient } from './main.ts';
import { ProcessorHttpError } from './main.ts';
import { imageSignature } from '../shared/images.ts';
import type { DiagnosticSink } from './diagnostic-log.ts';

const MAX_MEDIA = 30;
const MEDIA_WIRE_LIMIT = 28 * 1024 * 1024;
type TelegramImage = { fileId: string; kind: string; mimeType: string | null; fileUniqueId: string | null };
type OriginUser = { first_name?: string; last_name?: string; username?: string };
type TelegramOrigin = { type?: string; date?: number; sender_user?: OriginUser; sender_user_name?: string; sender_chat?: { title?: string; username?: string }; chat?: { title?: string; username?: string }; author_signature?: string };
type TelegramMessage = { forward_origin?: TelegramOrigin; text?: string; caption?: string; entities?: { type: string; offset: number; length: number; url?: string }[]; caption_entities?: { type: string; offset: number; length: number; url?: string }[]; author_signature?: string; chat?: { title?: string; username?: string; type?: string } };
function suppliedPostMessage(message: TelegramMessage): TelegramMessage | null {
  if (message.forward_origin) return null;
  const field = message.text !== undefined ? 'text' : message.caption !== undefined ? 'caption' : null;
  if (!field) return null;
  const original = message[field] ?? '';
  const command = /^\/post(?:@[A-Za-z0-9_]+)?(?=[ \t\r\n]|$)/.exec(original);
  if (!command) return null;
  let prefixLength = command[0].length;
  if (original[prefixLength] === '\r' && original[prefixLength + 1] === '\n') prefixLength += 2;
  else if (/^[ \t\r\n]$/.test(original[prefixLength] ?? '')) prefixLength++;
  const entityField = field === 'text' ? 'entities' : 'caption_entities';
  const entities = message[entityField]?.flatMap((entity) => {
    const start = entity.offset; const end = start + entity.length;
    if (!Number.isInteger(start) || !Number.isInteger(entity.length) || entity.length < 1 || start < prefixLength || end <= prefixLength) return [];
    return [{ ...entity, offset: start - prefixLength }];
  });
  return { ...message, [field]: original.slice(prefixLength), [entityField]: entities };
}
function messageFrom(raw: string): TelegramMessage {
  try { const update = JSON.parse(raw) as Record<string, unknown>; return (update.message ?? update.edited_message ?? update.channel_post ?? {}) as TelegramMessage; }
  catch { return {}; }
}
function mediaFrom(input: LeasedCaptureInput): TelegramImage[] {
  try { const media = JSON.parse(input.mediaJson) as TelegramImage[]; return Array.isArray(media) ? media : []; }
  catch { return []; }
}
function toBase64(bytes: Uint8Array): string {
  let binary = ''; const block = 0x8000;
  for (let i = 0; i < bytes.length; i += block) binary += String.fromCharCode(...bytes.subarray(i, i + block));
  return btoa(binary);
}
function entityLinks(message: TelegramMessage, text: string): SourceLink[] {
  const entities = message.text !== undefined ? message.entities : message.caption_entities;
  return (entities ?? []).flatMap((entity) => {
    if (!Number.isInteger(entity.offset) || !Number.isInteger(entity.length) || entity.offset < 0 || entity.length < 1) return [];
    const exactText = text.slice(entity.offset, entity.offset + entity.length);
    const candidate = entity.type === 'text_link' ? entity.url : entity.type === 'url' ? exactText : null;
    if (!candidate || !exactText) return [];
    try { const url = new URL(candidate); return ['http:', 'https:'].includes(url.protocol) ? [{ exactText, url: url.href, start: entity.offset, end: entity.offset + entity.length }] : []; } catch { return []; }
  });
}
function forwardedAttribution(message: TelegramMessage): { sourceName: string | null; author: string | null; publishedAt: string | null } {
  const origin = message.forward_origin;
  if (!origin) return { sourceName: message.chat?.type === 'channel' ? message.chat.title ?? message.chat.username ?? null : null, author: null, publishedAt: null };
  const names = (user?: OriginUser) => [user?.first_name, user?.last_name].filter(Boolean).join(' ') || (user?.username ? `@${user.username}` : null);
  const channel = origin.chat ?? origin.sender_chat;
  const sourceName = channel?.title ?? (channel?.username ? `@${channel.username}` : null);
  const author = origin.type === 'user' ? names(origin.sender_user) : origin.type === 'hidden_user' ? origin.sender_user_name ?? null : origin.author_signature ?? message.author_signature ?? null;
  return { sourceName, author, publishedAt: typeof origin.date === 'number' ? new Date(origin.date * 1000).toISOString() : null };
}
function base64Size(bytes: Uint8Array): number { return Math.ceil(bytes.byteLength / 3) * 4; }

export function createCaptureHandler(client: ProcessorClient, optionsOrDiagnostics: { fetchSource?: typeof fetchSource; extractDocument?: typeof extractDocument } | DiagnosticSink = {}, diagnosticsOverride?: DiagnosticSink): JobHandler {
  const diagnostics = 'record' in optionsOrDiagnostics ? optionsOrDiagnostics : diagnosticsOverride;
  const options = 'record' in optionsOrDiagnostics ? {} : optionsOrDiagnostics;
  return async (lease, signal) => {
    const record = async (stage: 'capture'|'source_fetch'|'extract'|'source_store', kind: 'stage_started'|'stage_completed'|'stage_failed', code: string, durationMs?: number) => {
      await diagnostics?.record({ stage, kind, severity: kind === 'stage_failed' ? 'warning' : 'info', code, jobId: lease.id, ...(lease.articleId ? { articleId: lease.articleId } : {}), ...(lease.revisionId ? { revisionId: lease.revisionId } : {}), attempt: lease.attempt, ...(durationMs === undefined ? {} : { durationMs }) });
    };
    const captureStartedAt = Date.now();
    await record('capture', 'stage_started', 'capture_started');
    try {
    if (!client.readCapture || !client.readTelegramMedia || !client.publishSource) throw new ProcessorHttpError(503, 'capture_client_not_configured');
    const input = await client.readCapture(lease, signal);
    const rawMessage = messageFrom(input.rawUpdateJson);
    const postMessage = suppliedPostMessage(rawMessage);
    const explicitPost = postMessage !== null;
    const message = postMessage ?? rawMessage;
    const forwardedPost = !!message.forward_origin;
    let source: SourceCapture;
    if (input.submittedUrl && !forwardedPost && !explicitPost) {
      const sourceStartedAt = Date.now(); await record('source_fetch', 'stage_started', 'source_fetch_started');
      try { source = await (options.fetchSource ?? fetchSource)(input.submittedUrl, { capturedAt: input.capturedAt, signal }); }
      catch (error) {
        await record('source_fetch', 'stage_failed', error instanceof FetchError ? ['unsafe_url','unsafe_destination','response_too_large','unsupported_charset','too_many_redirects','redirect_without_location','request_timeout','source_unavailable'].includes(error.code) ? error.code : 'source_fetch_failed' : 'source_fetch_failed', Date.now() - sourceStartedAt);
        if (!(error instanceof FetchError) || !['unsafe_url','unsafe_destination','response_too_large','unsupported_charset','too_many_redirects','redirect_without_location','request_timeout','source_unavailable'].includes(error.code)) throw error;
        source = { submittedUrl: input.submittedUrl, finalUrl: null, status: null, contentType: null, rawBytes: null, rawHtml: null, text: null,
          media: [], capturedAt: input.capturedAt, incompleteReason: error.code };
      }
      if (!source.incompleteReason) await record('source_fetch', 'stage_completed', 'source_fetch_completed', Date.now() - sourceStartedAt);
      else if (source.incompleteReason === 'source_blocked' || source.incompleteReason === 'source_unavailable') await record('source_fetch', 'stage_failed', source.incompleteReason, Date.now() - sourceStartedAt);
    } else {
      const text = explicitPost ? message.text ?? message.caption ?? '' : input.forwardedText ?? '';
      source = { submittedUrl: input.submittedUrl, finalUrl: null, status: null, contentType: null, rawBytes: null, rawHtml: null,
        text, links: entityLinks(message, text), media: [], capturedAt: input.capturedAt };
    }

    const mediaAssets: { id: string; bytes: Uint8Array; contentType: string; caption: string | null; alt: string | null; sourceUrl: string | null }[] = [...source.media];
    let wireBytes = mediaAssets.reduce((total, item) => total + base64Size(item.bytes), 0);
    const telegramMedia = mediaFrom(input);
    for (const [index, media] of telegramMedia.entries()) {
      if (media.kind !== 'photo' && !media.mimeType?.startsWith('image/')) continue;
      if (mediaAssets.length >= MAX_MEDIA) { source.incompleteReason ??= 'image_limit_reached'; break; }
      const id = `telegram-image-${index + 1}`;
      const result = await client.readTelegramMedia(lease, media.fileId, signal).catch((error) => {
        if (error instanceof ProcessorHttpError && error.status === 409) throw error;
        if (signal.aborted) throw new FetchError('request_aborted');
        source.incompleteReason ??= 'one_or_more_images_unavailable';
        return null;
      });
      if (!result || !imageSignature(result.contentType, result.bytes)) {
        source.incompleteReason ??= 'one_or_more_images_unavailable';
        source.media.push({ id, bytes: new Uint8Array(), contentType: 'image/jpeg', caption: message.caption ?? null, alt: null, sourceUrl: null });
        continue;
      }
      const wireSize = base64Size(result.bytes);
      if (wireBytes + wireSize > MEDIA_WIRE_LIMIT) {
        source.incompleteReason ??= 'image_payload_limit_reached';
        source.media.push({ id, bytes: new Uint8Array(), contentType: result.contentType, caption: message.caption ?? null, alt: null, sourceUrl: null });
        break;
      }
      wireBytes += wireSize;
      const asset = { id, bytes: result.bytes, contentType: result.contentType, caption: message.caption ?? null, alt: null, sourceUrl: null };
      mediaAssets.push(asset); source.media.push(asset);
    }
    const extractStartedAt = Date.now(); await record('extract', 'stage_started', 'extract_started');
    let extractedDocument: ArticleDocument | null = source.text === null ? (options.extractDocument ?? extractDocument)(source) : null;
    const fetchedBodyAvailable = !!extractedDocument?.blocks.some((block) => block.type === 'paragraph' || block.type === 'quote' || block.type === 'code' || block.type === 'list');
    const unavailableExtractedBody = extractedDocument?.warnings?.some((warning) => ['source_blocked', 'source_unavailable', 'article_body_not_found', 'missing_body'].includes(warning)) ?? false;
    if (input.submittedUrl && !forwardedPost && !explicitPost && !fetchedBodyAvailable && (source.incompleteReason || unavailableExtractedBody)) {
      if (!source.incompleteReason && unavailableExtractedBody) source.incompleteReason = extractedDocument?.warnings?.includes('source_blocked') ? 'source_blocked' : 'article_body_not_found';
      const suppliedText = (message.text ?? message.caption ?? '').trim();
      const meaningfulText = suppliedText.replace(/https?:\/\/[^\s<>]+/gi, '').trim().length > 0;
      const hasSuppliedImage = telegramMedia.some((item) => item.kind === 'photo' || item.mimeType?.startsWith('image/'));
      if (meaningfulText || hasSuppliedImage) {
        source.text = meaningfulText ? message.text ?? message.caption ?? '' : '';
        source.links = entityLinks(message, source.text);
        extractedDocument = (options.extractDocument ?? extractDocument)(source);
      }
    }
    if (mediaAssets.length > MAX_MEDIA) { mediaAssets.length = MAX_MEDIA; source.incompleteReason ??= 'image_limit_reached'; }
    // Convert into a deliberately small wire form: raw byte arrays never accompany base64.
    const mediaPayload = mediaAssets.map(({ bytes, ...metadata }) => ({ ...metadata, base64: toBase64(bytes) }));
    const document: ArticleDocument = extractedDocument ?? (options.extractDocument ?? extractDocument)(source);
    await record('extract', document.completeness === 'incomplete' ? 'stage_failed' : 'stage_completed', document.completeness === 'incomplete' ? 'capture_incomplete' : 'extract_completed', Date.now() - extractStartedAt);
    document.captureKind = input.submittedUrl && !forwardedPost && !explicitPost
      ? source.text !== null ? 'supplied_fallback' : (source.rawHtml || source.document) && document.blocks.length ? 'fetched_link' : 'blocked_link'
      : 'telegram_post';
    if (source.text === null) {
      const included = new Set(document.blocks.filter((block) => block.type === 'image').map((block) => block.objectKey));
      for (const media of source.media.filter((item) => item.id.startsWith('telegram-image-'))) {
        if (!included.has(media.id)) document.blocks.push({ id: media.id, type: 'image', objectKey: media.bytes.byteLength ? media.id : '', alt: media.alt, caption: media.caption, sourceUrl: media.sourceUrl });
      }
      if (source.incompleteReason) { document.completeness = 'incomplete'; document.warnings = [...new Set([...(document.warnings ?? []), source.incompleteReason])]; }
    }
    const telegram = forwardedAttribution(message);
    const linkedArticle = !!input.submittedUrl && !forwardedPost && !explicitPost;
    const storeStartedAt = Date.now(); await record('source_store', 'stage_started', 'source_store_started');
    let published: boolean;
    try { published = await client.publishSource(lease, { rawUpdateJson: input.rawUpdateJson, rawHtmlBase64: source.rawBytes ? toBase64(source.rawBytes) : null,
      sourceContentType: source.contentType, rawSourceUrl: source.captureUrl ?? source.finalUrl,
      finalUrl: source.finalUrl, canonicalUrl: source.canonicalUrl ?? null,
      sourceName: linkedArticle ? document.sourceMetadata?.siteName ?? null : telegram.sourceName ?? document.sourceMetadata?.siteName ?? null,
      author: linkedArticle ? document.sourceMetadata?.author ?? null : telegram.author ?? null,
      publishedAt: linkedArticle ? document.sourceMetadata?.publishedAt ?? null : telegram.publishedAt,
      document, media: mediaPayload }, signal); }
    catch (error) { await record('source_store', 'stage_failed', error instanceof ProcessorHttpError ? `source_store_${error.status}` : 'source_store_failed', Date.now() - storeStartedAt); throw error; }
    await record('source_store', 'stage_completed', 'source_store_completed', Date.now() - storeStartedAt);
    if (!published) throw new ProcessorHttpError(409, 'lease_lost');
    await record('capture', 'stage_completed', 'capture_completed', Date.now() - captureStartedAt);
    return { revisionId: '', inputHash: '', runId: '', result: {}, published: true };
    } catch (error) {
      await record('capture', 'stage_failed', error instanceof ProcessorHttpError ? `capture_http_${error.status}` : error instanceof FetchError ? error.code : 'capture_failed', Date.now() - captureStartedAt);
      throw error;
    }
  };
}

export function createInitialHandlers(client: ProcessorClient): Readonly<Record<string, JobHandler>> {
  return { capture: createCaptureHandler(client) };
}
