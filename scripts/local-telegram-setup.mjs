import { randomBytes } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { telegramApi, validBotToken, writeLocalTelegramConfig } from './local-telegram.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = resolve(root, '.reader-data/local-telegram.json');

async function promptSecret() {
  if (!process.stdin.isTTY || !process.stdin.setRawMode) throw new Error('Run setup in an interactive Terminal so the bot token can be entered without echo.');
  process.stdout.write('Paste the bot token from BotFather (input hidden): ');
  const previousRaw = process.stdin.isRaw;
  process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
  try {
    return await new Promise((resolvePromise, reject) => {
      let token = '';
      const onData = (chunk) => {
        for (const char of chunk) {
          if (char === '\u0003') { cleanup(); reject(new Error('Setup cancelled.')); return; }
          if (char === '\r' || char === '\n') { cleanup(); process.stdout.write('\n'); resolvePromise(token.trim()); return; }
          if (char === '\u007f' || char === '\b') token = token.slice(0, -1);
          else token += char;
        }
      };
      const cleanup = () => process.stdin.removeListener('data', onData);
      process.stdin.on('data', onData);
    });
  } finally {
    process.stdin.setRawMode(previousRaw ?? false); process.stdin.pause();
  }
}

async function existingToken() {
  try {
    const saved = JSON.parse(await readFile(configPath, 'utf8'));
    if (validBotToken(saved?.botToken)) return saved.botToken.trim();
  } catch (error) { if (error?.code !== 'ENOENT') throw new Error('Could not read the local Telegram config.'); }
  return null;
}

async function main() {
  await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
  const token = await existingToken() ?? await promptSecret();
  if (!validBotToken(token)) throw new Error('That does not look like a Telegram bot token; no config was written.');
  const webhook = await telegramApi(token, 'getWebhookInfo');
  if (typeof webhook?.url === 'string' && webhook.url.length > 0) {
    throw new Error('This bot has an active webhook. Stop here; remove or migrate that webhook manually before local polling. Setup will not change webhook state or discard queued updates.');
  }

  const nonce = randomBytes(32).toString('base64url');
  console.log(`Open your private chat with the bot and send exactly:\n/start ${nonce}\n`);
  console.log('Waiting for that one-time pairing message. Other pending messages will not be acknowledged by setup.');
  for (;;) {
    let updates;
    try { updates = await telegramApi(token, 'getUpdates', { timeout: 15, allowed_updates: ['message', 'edited_message', 'channel_post'] }); }
    catch (error) {
      // Telegram 409 means another poller is active. Do not retry in a tight loop or reveal API details.
      throw new Error('Telegram polling could not start. Check that no other process is polling this bot, then rerun setup.');
    }
    const messages = Array.isArray(updates) ? updates : [];
    const matchIndex = messages.findIndex((update) => update?.message?.chat?.type === 'private' &&
      Number.isSafeInteger(update?.message?.chat?.id) && update.message.chat.id > 0 &&
      update.message.from?.id === update.message.chat.id &&
      update.message.text === `/start ${nonce}`);
    if (matchIndex >= 0) {
      const update = messages[matchIndex];
      const ownerId = String(update.message.from.id);
      // Do not ACK the pairing update here: getUpdates(offset) would discard every older
      // queued update. The bridge will process the backlog in order, then skip this exact ID.
      await writeLocalTelegramConfig({ botToken: token, allowedSenderIds: [ownerId], pairingUpdateId: update.update_id }, configPath);
      try {
        await telegramApi(token, 'sendMessage', {
          chat_id: update.message.chat.id,
          text: 'Paired. Start Personal Reader on your laptop, then send me a link or forward a post.',
        }, fetch, AbortSignal.timeout(2_000));
      } catch {
        // The local pairing config is already saved; a Telegram reply is only a courtesy.
      }
      console.log('Private Telegram chat paired. Owner ID and pairing update ID saved to ignored .reader-data/local-telegram.json. Pending article updates remain queued for the local bridge.');
      console.log('Next: run npm run local to start Personal Reader and its Telegram bridge.');
      return;
    }
    if (messages.length >= 100) throw new Error('At least 100 older Telegram updates are queued ahead of pairing. Setup left them untouched; process or inspect the backlog before rerunning pairing.');
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : 'Local Telegram setup failed.'); process.exitCode = 1; });
