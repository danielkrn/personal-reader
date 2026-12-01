import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalDiagnosticSink } from './local-diagnostics.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workerUrl = 'http://127.0.0.1:8787';
const configPath = resolve(root, '.reader-data/local-telegram.json');
const offsetPath = resolve(root, '.reader-data/local-telegram-offset.json');
const pollTimeoutSeconds = 25;

export function validBotToken(value) {
  return typeof value === 'string' && /^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(value.trim());
}

export function validSenderIds(value) {
  return Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === 'string' && /^-?\d{1,20}$/.test(id) && BigInt(id) !== 0n);
}

export function parseLocalTelegramConfig(value) {
  if (!value || typeof value !== 'object' || !validBotToken(value.botToken) || !validSenderIds(value.allowedSenderIds)) {
    throw new Error('Local Telegram config needs a botToken and one or more numeric allowedSenderIds. Run npm run local:telegram:setup to pair your private chat.');
  }
  const pairingUpdateId = value.pairingUpdateId;
  if (pairingUpdateId !== undefined && (!Number.isSafeInteger(pairingUpdateId) || pairingUpdateId < 0)) throw new Error('Local Telegram pairing state is invalid. Run npm run local:telegram:setup again.');
  const offset = value.offset;
  if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) throw new Error('Local Telegram initial offset is invalid.');
  return { botToken: value.botToken.trim(), allowedSenderIds: [...new Set(value.allowedSenderIds)], ...(pairingUpdateId === undefined ? {} : { pairingUpdateId }), ...(offset === undefined ? {} : { offset }) };
}

export async function readLocalTelegramConfig(path = configPath) {
  let raw;
  try { raw = await readFile(path, 'utf8'); }
  catch (error) { if (error?.code === 'ENOENT') return null; throw new Error('Could not read .reader-data/local-telegram.json.'); }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('.reader-data/local-telegram.json is not valid JSON.'); }
  return parseLocalTelegramConfig(parsed);
}

export async function writeLocalTelegramConfig(config, path = configPath) {
  const valid = parseLocalTelegramConfig(config);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(temporary, `${JSON.stringify(valid, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}

export async function readOffset(path = offsetPath, expectedBotId) {
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    if (!Number.isSafeInteger(data.offset) || data.offset < 0) throw new Error('bad offset');
    if (!expectedBotId || String(data.botId) !== String(expectedBotId)) throw new Error('bot mismatch');
    return data.offset;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new LocalTelegramStateError('Local Telegram polling state is invalid or belongs to a different bot. Preserve the file and inspect it before continuing; do not reset its offset.');
  }
}

export class LocalTelegramStateError extends Error {
  constructor(message) { super(message); this.name = 'LocalTelegramStateError'; }
}

export async function writeOffset(offset, path = offsetPath, botId) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Telegram update offset is invalid.');
  if (!Number.isSafeInteger(botId) || botId <= 0) throw new Error('Telegram bot identity is required to save polling state.');
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ botId, offset })}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}

export async function telegramApi(token, method, params = {}, fetchImpl = fetch, signal) {
  let response;
  try {
    response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
      signal: signal ?? AbortSignal.timeout(35_000),
    });
  } catch {
    throw new Error('Telegram API request failed');
  }
  let body;
  try { body = await response.json(); } catch { throw new Error(`Telegram API request failed (HTTP ${response.status})`); }
  if (!response.ok || body?.ok !== true) throw new TelegramApiError(response.status);
  return body.result;
}

export class TelegramApiError extends Error {
  constructor(status) {
    super(`Telegram API request failed (HTTP ${status})`);
    this.name = 'TelegramApiError';
    this.status = status;
  }
}

export class LocalIntakeError extends Error {
  constructor(message, retryable = false) { super(message); this.name = 'LocalIntakeError'; this.retryable = retryable; }
}

function senderIdOf(update) {
  const message = update?.message ?? update?.edited_message ?? update?.channel_post;
  const senderId = message?.from?.id ?? message?.chat?.id;
  return Number.isSafeInteger(senderId) ? String(senderId) : null;
}

export async function forwardUpdate({ update, token, secret, allowedSenderIds, fetchImpl = fetch, saveOffset, signal, workerUrl: intakeUrl = workerUrl, diagnostics }) {
  if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) throw new Error('Telegram delivered an update without a valid ID; polling is paused.');
  const nextOffset = update.update_id + 1;
  const senderId = senderIdOf(update);
  if (senderId === null) throw new Error('Telegram update has no verifiable sender; offset was not advanced.');
  if (!allowedSenderIds.includes(senderId)) {
    await saveOffset(nextOffset);
    await diagnostics?.record({ stage: 'telegram_bridge', kind: 'notice', severity: 'warning', code: 'telegram_sender_disallowed' });
    return 'disallowed';
  }
  let response;
  try {
    response = await fetchImpl(`${intakeUrl}/api/telegram`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
      body: JSON.stringify(update), signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(12_000)]),
    });
  } catch {
    await diagnostics?.record({ stage: 'telegram_bridge', kind: 'stage_failed', severity: 'error', code: 'telegram_intake_unavailable' });
    throw new LocalIntakeError('Local intake request failed; Telegram offset was not advanced.', true);
  }
  if (!response.ok) {
    await diagnostics?.record({ stage: 'telegram_bridge', kind: 'stage_failed', severity: response.status >= 500 ? 'error' : 'warning', code: `telegram_intake_http_${response.status}` });
    throw new LocalIntakeError(`Local intake returned HTTP ${response.status}; Telegram offset was not advanced.`, response.status === 429 || response.status >= 500);
  }
  let result;
  try { result = await response.json(); } catch { throw new LocalIntakeError('Local intake returned an invalid success response; Telegram offset was not advanced.'); }
  if (result?.ok !== true || typeof result.captureId !== 'string' || result.captureId.length === 0) {
    throw new LocalIntakeError('Local intake did not confirm a durable capture; Telegram offset was not advanced.');
  }
  await saveOffset(nextOffset);
  await diagnostics?.record({ stage: 'telegram_bridge', kind: 'stage_completed', severity: 'info', code: 'telegram_capture_ack' });
  return 'accepted';
}

export async function processUpdateBatch(options) {
  for (const update of options.updates) {
    if (options.signal?.aborted) return;
    if (update?.update_id === options.pairingUpdateId) {
      await options.saveOffset(update.update_id + 1);
      continue;
    }
    await forwardUpdate({ ...options, update });
  }
}

async function assertNoWebhook(token, fetchImpl, signal) {
  const info = await telegramApi(token, 'getWebhookInfo', {}, fetchImpl, signal);
  if (typeof info?.url === 'string' && info.url.length > 0) {
    throw new Error('This bot has an active webhook. Stop here; remove or migrate that webhook manually before enabling local polling. The local setup will not change webhook state or discard queued updates.');
  }
}

async function backoff(signal, attempt) {
  const delay = Math.min(30_000, 1_000 * (2 ** Math.min(attempt, 5))) + Math.floor(Math.random() * 250);
  await new Promise((resolvePromise, reject) => {
    if (signal.aborted) { reject(new Error('Local Telegram polling stopped.')); return; }
    const cleanup = () => signal.removeEventListener('abort', abort);
    const timer = setTimeout(() => { cleanup(); resolvePromise(); }, delay);
    const abort = () => { clearTimeout(timer); cleanup(); reject(new Error('Local Telegram polling stopped.')); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

export async function runPoller({ token, secret, allowedSenderIds, pairingUpdateId, initialOffset, fetchImpl = fetch, getOffset, saveOffset, signal, log = console.log, workerUrl: intakeUrl = workerUrl, diagnostics }) {
  if (!validBotToken(token) || !secret || !validSenderIds(allowedSenderIds)) throw new Error('Local Telegram polling configuration is incomplete.');
  await diagnostics?.record({ stage: 'telegram_bridge', kind: 'stage_started', severity: 'info', code: 'telegram_bridge_started' });
  const lifetime = signal ?? new AbortController().signal;
  const webhookSignal = AbortSignal.any([lifetime, AbortSignal.timeout(35_000)]);
  await assertNoWebhook(token, fetchImpl, webhookSignal);
  const bot = await telegramApi(token, 'getMe', {}, fetchImpl, AbortSignal.any([lifetime, AbortSignal.timeout(35_000)]));
  if (!Number.isSafeInteger(bot?.id) || bot.id <= 0) throw new Error('Telegram did not return a valid bot identity.');
  const loadOffset = getOffset ?? ((botId) => readOffset(offsetPath, botId));
  const persistOffset = saveOffset ?? ((offset, botId) => writeOffset(offset, offsetPath, botId));
  log('Local Telegram polling is connected. Stop with Ctrl-C.');
  let failures = 0;
  while (!lifetime.aborted) {
    try {
      const currentOffset = await loadOffset(bot.id) ?? initialOffset ?? null;
      const params = { timeout: pollTimeoutSeconds, allowed_updates: ['message', 'edited_message', 'channel_post'] };
      if (currentOffset !== null) params.offset = currentOffset;
      const updates = await telegramApi(token, 'getUpdates', params, fetchImpl, AbortSignal.any([lifetime, AbortSignal.timeout(35_000)]));
      await processUpdateBatch({ updates: Array.isArray(updates) ? updates : [], token, secret, allowedSenderIds, pairingUpdateId, fetchImpl, signal: lifetime, saveOffset: (offset) => persistOffset(offset, bot.id), workerUrl: intakeUrl, diagnostics });
      failures = 0;
    } catch (error) {
      if (lifetime.aborted) break;
      if (error instanceof Error && error.message.includes('active webhook')) throw error;
      if (error instanceof LocalIntakeError && !error.retryable) throw error;
      if (error instanceof LocalTelegramStateError) throw error;
      if (error instanceof TelegramApiError && (error.status === 401 || error.status === 403 || error.status === 409)) {
        if (error.status === 409) throw new Error('Another process is already polling this bot (HTTP 409). Stop it before running Personal Reader locally.');
        throw new Error(`Telegram rejected local polling (HTTP ${error.status}). Check the bot token and try again.`);
      }
      failures += 1;
      await diagnostics?.record({ stage: 'telegram_bridge', kind: 'stage_failed', severity: 'error', code: error instanceof TelegramApiError ? `telegram_api_http_${error.status}` : error instanceof LocalIntakeError ? 'telegram_intake_retry' : 'telegram_poll_retry' });
      // Never include Telegram's URL, token, message text, or raw API description in logs.
      log(error instanceof LocalIntakeError
        ? `Local intake retry ${Math.min(failures, 6)} (network or rate limit; update remains queued).`
        : `Local Telegram poll retry ${Math.min(failures, 6)} (network, rate limit, or Telegram API error).`);
      await backoff(lifetime, failures - 1);
    }
  }
}

async function main() {
  const config = await readLocalTelegramConfig();
  if (!config) throw new Error('No local Telegram config found. Run npm run local:telegram:setup first.');
  const controller = new AbortController();
  const diagnostics = createLocalDiagnosticSink({ url: process.env.READER_DIAGNOSTICS_URL ?? process.env.READER_PROCESSOR_URL,
    token: process.env.READER_DIAGNOSTICS_TOKEN ?? process.env.READER_PROCESSOR_TOKEN,
    spoolDirectory: process.env.READER_DIAGNOSTICS_DIRECTORY ?? resolve(root, '.reader-data/diagnostics') });
  const stop = () => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    await runPoller({ token: config.botToken, secret: process.env.READER_TELEGRAM_WEBHOOK_SECRET, allowedSenderIds: config.allowedSenderIds, pairingUpdateId: config.pairingUpdateId, initialOffset: config.offset, signal: controller.signal, diagnostics });
  } finally {
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : 'Local Telegram polling stopped.'); process.exitCode = 1; });
}
