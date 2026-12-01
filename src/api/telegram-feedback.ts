import type { Env } from '../shared/contracts.ts';
import { writeDiagnosticEvent } from './diagnostics.ts';

export type TelegramFeedbackStatus = 'received' | 'processing' | 'ready' | 'incomplete' | 'failed';

type FeedbackPointer = { chatId: number; replyToMessageId: number | null; messageId: number | null; lastStatus: TelegramFeedbackStatus | null; lockToken: string | null; lockAt: number | null };
type JobFeedback = { id: string; status: string; provenance_json: string | null };
type TelegramApiResponse = { ok?: boolean; result?: { message_id?: number }; error_code?: number; description?: string };
const lockDurationMs = 15_000;

const messages: Record<TelegramFeedbackStatus, string> = {
  received: 'Received — saved and queued.',
  processing: 'Processing — extracting your capture.',
  ready: 'Ready — readable in your library. AI cleanup, if enabled, may still be pending.',
  incomplete: 'Needs attention — capture is incomplete. You can read what was saved.',
  failed: 'Needs attention — capture failed. Check your library for details.',
};

function parseProvenance(value: string | null): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

function feedbackPointer(value: string | null): FeedbackPointer | null {
  const candidate = parseProvenance(value).telegramFeedback;
  if (!candidate || typeof candidate !== 'object') return null;
  const pointer = candidate as Record<string, unknown>;
  const replyToMessageId = pointer.replyToMessageId ?? null;
  const messageId = pointer.messageId ?? null;
  const lastStatus = pointer.lastStatus ?? null;
  const lockToken = pointer.lockToken ?? null;
  const lockAt = pointer.lockAt ?? null;
  if (!Number.isSafeInteger(pointer.chatId) || (pointer.chatId as number) <= 0 ||
      (messageId !== null && (!Number.isSafeInteger(messageId) || (messageId as number) <= 0)) ||
      (replyToMessageId !== null && (!Number.isSafeInteger(replyToMessageId) || (replyToMessageId as number) <= 0)) ||
      (lastStatus !== null && !['received', 'processing', 'ready', 'incomplete', 'failed'].includes(String(lastStatus))) ||
      (lockToken !== null && typeof lockToken !== 'string') ||
      (lockAt !== null && !Number.isSafeInteger(lockAt))) return null;
  return { chatId: pointer.chatId as number, replyToMessageId: replyToMessageId as number | null, messageId: messageId as number | null,
    lastStatus: lastStatus as TelegramFeedbackStatus | null, lockToken: lockToken as string | null, lockAt: lockAt as number | null };
}

async function telegramCall(token: string, method: 'sendMessage' | 'editMessageText', payload: Record<string, unknown>, fetcher: typeof fetch): Promise<TelegramApiResponse | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: controller.signal,
    });
    if (!response.ok) {
      if (method === 'editMessageText' && response.status === 400) {
        try {
          const error = await response.json() as TelegramApiResponse;
          if (error.error_code === 400 && /\bmessage is not modified\b/i.test(error.description ?? '')) return { ok: true };
        } catch { /* do not expose Telegram response bodies */ }
      }
      return null;
    }
    const result = await response.json() as TelegramApiResponse;
    return result?.ok === true ? result : null;
  } catch { return null; }
  finally { clearTimeout(timer); }
}

async function captureJob(env: Env, captureId: string): Promise<JobFeedback | null> {
  return env.DB.prepare(`SELECT id, status, provenance_json FROM jobs WHERE capture_id = ? AND stage = 'capture' ORDER BY created_at, id LIMIT 1`)
    .bind(captureId).first<JobFeedback>();
}

async function storePointer(env: Env, jobId: string, pointer: FeedbackPointer): Promise<void> {
  // JSON_SET changes only our subtree, preserving other job provenance written by the processor.
  await env.DB.prepare(`UPDATE jobs SET provenance_json = json_set(
    CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,
    '$.telegramFeedback', json(?)) WHERE id = ? AND stage = 'capture'`)
    .bind(JSON.stringify(pointer), jobId).run();
}

async function reserveStatus(env: Env, jobId: string, token: string, now: number): Promise<boolean> {
  const result = await env.DB.prepare(`UPDATE jobs SET provenance_json = json_set(
    CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,
    '$.telegramFeedback.lockToken', ?, '$.telegramFeedback.lockAt', ?)
    WHERE id = ? AND stage = 'capture'
      AND (json_extract(provenance_json, '$.telegramFeedback.lockToken') IS NULL OR
        coalesce(CAST(json_extract(provenance_json, '$.telegramFeedback.lockAt') AS INTEGER), 0) < ?)
    RETURNING id`)
    .bind(token, now, jobId, now - lockDurationMs).first<{ id: string }>();
  return !!result;
}

async function clearReservation(env: Env, jobId: string, token: string): Promise<void> {
  await env.DB.prepare(`UPDATE jobs SET provenance_json = json_remove(
    CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,
    '$.telegramFeedback.lockToken', '$.telegramFeedback.lockAt')
    WHERE id = ? AND stage = 'capture' AND json_extract(provenance_json, '$.telegramFeedback.lockToken') = ?`)
    .bind(jobId, token).run();
}

async function updateMessage(env: Env, jobId: string, token: string, messageId: number, status: TelegramFeedbackStatus): Promise<boolean> {
  const result = await env.DB.prepare(`UPDATE jobs SET provenance_json = json_set(
    CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,
    '$.telegramFeedback.messageId', ?, '$.telegramFeedback.lastStatus', ?, '$.telegramFeedback.lockAt', ?)
    WHERE id = ? AND stage = 'capture' AND json_extract(provenance_json, '$.telegramFeedback.lockToken') = ?
    RETURNING id`)
    .bind(messageId, status, Date.now(), jobId, token).first<{ id: string }>();
  return !!result;
}

async function updateLastStatus(env: Env, jobId: string, token: string, messageId: number, status: TelegramFeedbackStatus): Promise<boolean> {
  const result = await env.DB.prepare(`UPDATE jobs SET provenance_json = json_set(
    CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,
    '$.telegramFeedback.lastStatus', ?, '$.telegramFeedback.lockAt', ?)
    WHERE id = ? AND stage = 'capture' AND json_extract(provenance_json, '$.telegramFeedback.messageId') = ?
      AND json_extract(provenance_json, '$.telegramFeedback.lockToken') = ? RETURNING id`)
    .bind(status, Date.now(), jobId, messageId, token).first<{ id: string }>();
  return !!result;
}

async function releaseIfCurrent(env: Env, jobId: string, token: string, status: TelegramFeedbackStatus): Promise<boolean> {
  const expectedJobStatus = status === 'received' ? 'queued' : status;
  const result = await env.DB.prepare(`UPDATE jobs SET provenance_json = json_remove(
    CASE WHEN json_valid(provenance_json) THEN provenance_json ELSE '{}' END,
    '$.telegramFeedback.lockToken', '$.telegramFeedback.lockAt')
    WHERE id = ? AND stage = 'capture' AND status = ?
      AND json_extract(provenance_json, '$.telegramFeedback.lockToken') = ? RETURNING id`)
    .bind(jobId, expectedJobStatus, token).first<{ id: string }>();
  return !!result;
}

function statusFor(jobStatus: string): TelegramFeedbackStatus | null {
  if (jobStatus === 'queued') return 'received';
  if (jobStatus === 'processing') return 'processing';
  if (jobStatus === 'ready') return 'ready';
  if (jobStatus === 'incomplete') return 'incomplete';
  if (jobStatus === 'failed') return 'failed';
  return null;
}

/** Record the verified private recipient and converge to the latest durable job state. */
export async function sendCaptureReceived(env: Env, captureId: string, chatId: number, replyToMessageId: number | null, fetcher: typeof fetch = fetch): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token || !Number.isSafeInteger(chatId) || chatId <= 0) return;
  const job = await captureJob(env, captureId).catch(() => null);
  if (!job) return;
  await storePointer(env, job.id, { chatId, replyToMessageId: Number.isSafeInteger(replyToMessageId) && (replyToMessageId as number) > 0 ? replyToMessageId : null,
    messageId: null, lastStatus: null, lockToken: null, lockAt: null }).catch(() => undefined);
  await syncCaptureFeedback(env, captureId, fetcher);
}

/** Serialize message sends/edits per capture and converge to its current durable state. */
export async function syncCaptureFeedback(env: Env, captureId: string, fetcher: typeof fetch = fetch): Promise<void> {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!token) return;
  const initial = await captureJob(env, captureId).catch(() => null);
  if (!initial) return;
  const initialPointer = feedbackPointer(initial.provenance_json);
  const initialStatus = statusFor(initial.status);
  if (!initialPointer || !initialStatus || (initialPointer.messageId !== null && initialStatus === initialPointer.lastStatus)) return;
  const reservationToken = crypto.randomUUID();
  if (!await reserveStatus(env, initial.id, reservationToken, Date.now()).catch(() => false)) return;

  // Other transitions cannot edit concurrently. This owner rereads the durable job after
  // each Telegram response and keeps the lock until the message matches that job state.
  while (true) {
    const job = await captureJob(env, captureId).catch(() => null);
    if (!job) { await clearReservation(env, initial.id, reservationToken).catch(() => undefined); return; }
    const pointer = feedbackPointer(job.provenance_json);
    const status = statusFor(job.status);
    if (!pointer || pointer.lockToken !== reservationToken || !status) return;
    if (pointer.messageId !== null && status === pointer.lastStatus) {
      let released: boolean;
      try { released = await releaseIfCurrent(env, job.id, reservationToken, status); }
      catch { await clearReservation(env, job.id, reservationToken).catch(() => undefined); return; }
      if (released) return;
      const latest = await captureJob(env, captureId).catch(() => null);
      if (!latest || latest.status === job.status) return;
      continue;
    }
    if (pointer.messageId === null) {
      await writeDiagnosticEvent(env, { stage: 'telegram_feedback', kind: 'stage_started', severity: 'info', code: 'telegram_feedback_send_started', jobId: job.id }).catch(() => undefined);
      const payload: Record<string, unknown> = { chat_id: pointer.chatId, text: messages[status] };
      if (pointer.replyToMessageId !== null) payload.reply_parameters = { message_id: pointer.replyToMessageId, allow_sending_without_reply: true };
      const response = await telegramCall(token, 'sendMessage', payload, fetcher);
      const messageId = response?.result?.message_id;
      if (!Number.isSafeInteger(messageId) || (messageId as number) <= 0) {
        await writeDiagnosticEvent(env, { stage: 'telegram_feedback', kind: 'stage_failed', severity: 'warning', code: 'telegram_feedback_send_failed', jobId: job.id }).catch(() => undefined);
        await clearReservation(env, job.id, reservationToken).catch(() => undefined);
        return;
      }
      if (!await updateMessage(env, job.id, reservationToken, messageId as number, status).catch(() => false)) {
        await writeDiagnosticEvent(env, { stage: 'telegram_feedback', kind: 'stage_failed', severity: 'error', code: 'telegram_feedback_state_write_failed', jobId: job.id }).catch(() => undefined);
        return;
      }
      await writeDiagnosticEvent(env, { stage: 'telegram_feedback', kind: 'stage_completed', severity: 'info', code: 'telegram_feedback_send_completed', jobId: job.id }).catch(() => undefined);
    } else {
      await writeDiagnosticEvent(env, { stage: 'telegram_feedback', kind: 'stage_started', severity: 'info', code: 'telegram_feedback_edit_started', jobId: job.id }).catch(() => undefined);
      const response = await telegramCall(token, 'editMessageText', {
        chat_id: pointer.chatId, message_id: pointer.messageId, text: messages[status],
      }, fetcher);
      if (!response) {
        await writeDiagnosticEvent(env, { stage: 'telegram_feedback', kind: 'stage_failed', severity: 'warning', code: 'telegram_feedback_edit_failed', jobId: job.id }).catch(() => undefined);
        await clearReservation(env, job.id, reservationToken).catch(() => undefined);
        return;
      }
      if (!await updateLastStatus(env, job.id, reservationToken, pointer.messageId, status).catch(() => false)) {
        await writeDiagnosticEvent(env, { stage: 'telegram_feedback', kind: 'stage_failed', severity: 'error', code: 'telegram_feedback_state_write_failed', jobId: job.id }).catch(() => undefined);
        return;
      }
      await writeDiagnosticEvent(env, { stage: 'telegram_feedback', kind: 'stage_completed', severity: 'info', code: 'telegram_feedback_edit_completed', jobId: job.id }).catch(() => undefined);
    }
  }
}

/** Repair a few missing or stale messages when the authenticated processor polls idle. */
export async function repairCaptureFeedback(env: Env, limit = 3): Promise<void> {
  if (!env.TELEGRAM_BOT_TOKEN?.trim()) return;
  const staleBefore = Date.now() - lockDurationMs;
  const rows = await env.DB.prepare(`SELECT capture_id AS captureId FROM jobs
    WHERE stage = 'capture' AND status IN ('queued','processing','ready','incomplete','failed')
      AND json_extract(provenance_json, '$.telegramFeedback.chatId') IS NOT NULL
      AND (json_extract(provenance_json, '$.telegramFeedback.messageId') IS NULL OR
        json_extract(provenance_json, '$.telegramFeedback.lastStatus') IS NOT CASE status
          WHEN 'queued' THEN 'received' WHEN 'processing' THEN 'processing' WHEN 'ready' THEN 'ready'
          WHEN 'incomplete' THEN 'incomplete' WHEN 'failed' THEN 'failed' END)
      AND (json_extract(provenance_json, '$.telegramFeedback.lockToken') IS NULL OR
        coalesce(CAST(json_extract(provenance_json, '$.telegramFeedback.lockAt') AS INTEGER), 0) < ?)
    ORDER BY updated_at, id LIMIT ?`).bind(staleBefore, Math.max(0, Math.min(10, Math.floor(limit)))).all<{ captureId: string }>().catch(() => ({ results: [] }));
  for (const row of rows.results) await syncCaptureFeedback(env, row.captureId).catch(() => undefined);
}
