import type { Env } from '../shared/contracts.ts';
import { imageSignature } from '../shared/images.ts';
import { sendCaptureReceived } from './telegram-feedback.ts';

type TelegramMessage = {
  message_id?: number;
  from?: { id?: number };
  chat?: { id?: number; type?: string };
  text?: string;
  caption?: string;
  entities?: { type: string; url?: string; offset: number; length: number }[];
  caption_entities?: { type: string; url?: string; offset: number; length: number }[];
  photo?: { file_id: string; file_unique_id?: string }[];
  document?: { file_id: string; file_unique_id?: string; mime_type?: string };
  video?: { file_id: string; file_unique_id?: string; mime_type?: string };
  audio?: { file_id: string; file_unique_id?: string; mime_type?: string };
  voice?: { file_id: string; file_unique_id?: string; mime_type?: string };
  animation?: { file_id: string; file_unique_id?: string; mime_type?: string };
};

type TelegramUpdate = { update_id?: number; message?: TelegramMessage; edited_message?: TelegramMessage; channel_post?: TelegramMessage };
const jsonError = (error: string, status: number) => Response.json({ error }, { status });
const id = () => crypto.randomUUID();

function submittedUrl(message: TelegramMessage): string | null {
  for (const [source, entities] of [[message.text, message.entities], [message.caption, message.caption_entities]] as const) {
    for (const entity of entities ?? []) {
      if (entity.type === 'text_link' && entity.url && /^https?:\/\//i.test(entity.url)) return entity.url;
      if (entity.type === 'url' && source) {
        const value = source.slice(entity.offset, entity.offset + entity.length);
        if (/^https?:\/\//i.test(value)) return value;
      }
    }
  }
  const text = `${message.text ?? ''}\n${message.caption ?? ''}`;
  return text.match(/https?:\/\/[^\s<>]+/i)?.[0]?.replace(/[),.;!?]+$/, '') ?? null;
}

function media(message: TelegramMessage): { fileId: string; fileUniqueId: string | null; kind: string; mimeType: string | null }[] {
  const result: { fileId: string; fileUniqueId: string | null; kind: string; mimeType: string | null }[] = [];
  const photo = message.photo?.at(-1);
  if (photo) result.push({ fileId: photo.file_id, fileUniqueId: photo.file_unique_id ?? null, kind: 'photo', mimeType: null });
  for (const kind of ['document', 'video', 'audio', 'voice', 'animation'] as const) {
    const item = message[kind];
    if (item) result.push({ fileId: item.file_id, fileUniqueId: item.file_unique_id ?? null, kind, mimeType: item.mime_type ?? null });
  }
  return result;
}

export async function receiveTelegram(request: Request, env: Env, now = new Date()): Promise<Response> {
  if (!env.TELEGRAM_WEBHOOK_SECRET?.trim() || !env.TELEGRAM_ALLOWED_SENDERS?.trim()) return jsonError('Telegram capture is not configured', 503);
  const supplied = request.headers.get('x-telegram-bot-api-secret-token') ?? '';
  if (supplied.length !== env.TELEGRAM_WEBHOOK_SECRET.length || supplied !== env.TELEGRAM_WEBHOOK_SECRET) return jsonError('Unauthorized', 401);
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) return jsonError('Expected application/json', 415);
  let update: TelegramUpdate;
  let rawUpdate: string;
  try { rawUpdate = await request.text(); update = JSON.parse(rawUpdate) as TelegramUpdate; } catch { return jsonError('Invalid JSON', 400); }
  const message = update.message ?? update.edited_message ?? update.channel_post;
  const updateId = update.update_id;
  if (!Number.isSafeInteger(updateId) || updateId! < 0 || !message || !Number.isSafeInteger(message.message_id)) return jsonError('Unsupported Telegram update', 400);
  const senderId = message.from?.id ?? message.chat?.id;
  const allowed = new Set(env.TELEGRAM_ALLOWED_SENDERS.split(',').map((value) => value.trim()).filter(Boolean));
  if (senderId === undefined || !allowed.has(String(senderId))) return jsonError('Sender is not allowed', 403);
  const feedbackChatId = message.chat?.type === 'private' && Number.isSafeInteger(message.from?.id) &&
    message.from?.id === message.chat.id && message.chat.id === senderId && message.chat.id! > 0 ? message.chat.id! : null;

  const captureId = id();
  const jobId = id();
  const files = media(message);
  // The update_id unique constraint is the idempotency boundary. The job is inserted only
  // when this delivery created the capture, in the same D1 batch.
  const capture = env.DB.prepare(`INSERT OR IGNORE INTO captures
    (id, telegram_update_id, telegram_message_id, submitted_url, captured_at, forwarded_text, media_json, raw_update_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(captureId, updateId, message.message_id, submittedUrl(message), now.toISOString(), message.text ?? message.caption ?? null, JSON.stringify(files), rawUpdate);
  const job = env.DB.prepare(`INSERT OR IGNORE INTO jobs (id, capture_id, stage, status)
    SELECT ?, id, 'capture', 'queued' FROM captures WHERE telegram_update_id = ? AND id = ?`)
    .bind(jobId, updateId, captureId);
  if ('batch' in env.DB && typeof (env.DB as unknown as { batch?: unknown }).batch === 'function') {
    await (env.DB as unknown as { batch(statements: unknown[]): Promise<unknown> }).batch([capture, job]);
  } else {
    // Tests and local adapters may not expose D1.batch; INSERT..SELECT still prevents a
    // duplicate delivery from creating a second job.
    await capture.run();
    await job.run();
  }
  const stored = await env.DB.prepare('SELECT id FROM captures WHERE telegram_update_id = ?').bind(updateId).first<{ id: string }>();
  const duplicate = stored?.id !== captureId;
  if (!duplicate && stored && feedbackChatId !== null) {
    // Feedback is best effort. A Telegram API outage must never undo a durable capture.
    await sendCaptureReceived(env, stored.id, feedbackChatId,
      Number.isSafeInteger(message.message_id) && message.message_id! > 0 ? message.message_id! : null).catch(() => undefined);
  }
  return Response.json({ ok: true, captureId: stored?.id ?? captureId, duplicate }, { status: 200, headers: { 'cache-control': 'no-store' } });
}

export async function proxyTelegramMedia(request: Request, env: Env, captureId: string, fileId: string): Promise<Response> {
  const denial = processorAuth(request, env);
  if (denial) return denial;
  if (!env.TELEGRAM_BOT_TOKEN?.trim()) return jsonError('Telegram media proxy is not configured', 503);
  const leaseToken = request.headers.get('x-job-lease-token');
  if (!leaseToken) return jsonError('A lease token is required', 401);
  const lease = await env.DB.prepare(`SELECT id FROM jobs WHERE capture_id = ? AND lease_token = ?
    AND status = 'processing' AND lease_expires_at > ?`).bind(captureId, leaseToken, new Date().toISOString()).first<{ id: string }>();
  if (!lease) return jsonError('Capture is not assigned to this lease', 403);
  const row = await env.DB.prepare('SELECT media_json FROM captures WHERE id = ?').bind(captureId).first<{ media_json: string }>();
  if (!row) return jsonError('Capture not found', 404);
  let files: { fileId: string }[];
  try { files = JSON.parse(row.media_json); } catch { return jsonError('Capture media record is invalid', 500); }
  if (!files.some((file) => file.fileId === fileId)) return jsonError('Media does not belong to this capture', 404);
  try {
    const info = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`);
    if (!info.ok) return jsonError('Telegram media unavailable', 502);
    const result = await info.json() as { ok?: boolean; result?: { file_path?: string } };
    if (!result.ok || !result.result?.file_path) return jsonError('Telegram media unavailable', 502);
    const file = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${result.result.file_path}`);
    if (!file.ok) return jsonError('Telegram media unavailable', 502);
    const contentType = (file.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (Number(file.headers.get('content-length') ?? 0) > 10 * 1024 * 1024 || !['image/jpeg','image/png','image/gif','image/webp','image/avif'].includes(contentType) || !file.body) return jsonError('Telegram image is invalid or too large', 422);
    const reader = file.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) {
        const next = await reader.read(); if (next.done) break;
        size += next.value.byteLength; if (size > 10 * 1024 * 1024) { await reader.cancel(); return jsonError('Telegram image is too large', 413); }
        chunks.push(next.value);
      }
    } finally { reader.releaseLock(); }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    if (!imageSignature(contentType, bytes)) return jsonError('Telegram image content does not match its type', 422);
    return new Response(bytes.buffer as ArrayBuffer, { headers: { 'content-type': contentType, 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store', 'content-disposition': 'attachment' } });
  } catch { return jsonError('Telegram media unavailable', 502); }
}

export function processorAuth(request: Request, env: Env): Response | null {
  if (!env.PROCESSOR_TOKEN?.trim()) return jsonError('Processor access is not configured', 503);
  const authorization = request.headers.get('authorization') ?? '';
  return authorization === `Bearer ${env.PROCESSOR_TOKEN}` ? null : jsonError('Unauthorized', 401);
}
