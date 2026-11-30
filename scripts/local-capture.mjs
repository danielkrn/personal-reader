import { randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workerUrl = 'http://127.0.0.1:8787';

async function main() {
  const args = process.argv.slice(2);
  const text = args.length === 1 ? args[0] : args.join(' ');
  if (!text?.trim()) throw new Error('Usage: npm run local:capture -- <https://article-url> or /post <your supplied text>');
  if (!text.startsWith('/post ')) {
    let url;
    try { url = new URL(text); } catch { throw new Error('Provide one http(s) URL or text beginning with /post.'); }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http(s) URLs can be captured.');
  }
  const secrets = JSON.parse(await readFile(resolve(root, '.reader-data/local-secrets.json'), 'utf8'));
  const updateId = Date.now() * 1000 + randomInt(1000);
  const response = await fetch(`${workerUrl}/api/telegram`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secrets.telegramWebhookSecret },
    body: JSON.stringify({ update_id: updateId, message: { message_id: randomInt(1, 2_000_000_000), from: { id: 731900001 }, chat: { id: 731900001, type: 'private' }, text } }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Local capture failed (${response.status}): ${result.error ?? 'Worker unavailable'}`);
  console.log(result.duplicate ? 'Capture was already received.' : `Capture received (${result.captureId}). Processing runs locally; refresh Articles in a moment.`);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
