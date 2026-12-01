import { randomBytes } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLocalTelegramConfig } from './local-telegram.mjs';
import { prepareLocalCodexHome, sanitizedProxyEnvironment } from './local-codex.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = resolve(root, '.reader-data');
const stateDir = resolve(dataDir, 'local-worker');
const envPath = resolve(dataDir, 'local-worker.env');
const secretsPath = resolve(dataDir, 'local-secrets.json');
const codexHome = resolve(dataDir, 'codex-reader-home');
const workerUrl = 'http://127.0.0.1:8787';
const senderId = 731900001;
const seedUpdates = [
  { update_id: 731900101, message_id: 731900101, text: "/post Local sample: a supplied post\n\nThis synthetic sample shows how a forwarded note appears in your private reader. It is not a real article or a real person's writing." },
  { update_id: 731900102, message_id: 731900102, text: '/post Local sample: a second note\n\nTry search, bookmarks, categories, and reading position with this clearly labeled demo content.' },
];

function safeEnv(extra = {}) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: dataDir,
    USERPROFILE: dataDir,
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    TMP: process.env.TMP ?? '/tmp',
    TEMP: process.env.TEMP ?? '/tmp',
    SYSTEMROOT: process.env.SYSTEMROOT ?? '',
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_LOG_PATH: resolve(dataDir, 'wrangler.log'),
    CLOUDFLARE_INCLUDE_PROCESS_ENV: 'false',
    NO_COLOR: '1',
    ...extra,
  };
}

function run(command, args, env = safeEnv()) {
  const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} exited with status ${result.status ?? 'unknown'}`);
}

async function localSecrets(telegramConfig) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  let secrets;
  try { secrets = JSON.parse(await readFile(secretsPath, 'utf8')); }
  catch { secrets = { telegramWebhookSecret: randomBytes(32).toString('hex'), processorToken: randomBytes(32).toString('hex') }; }
  if (!/^[a-f0-9]{64}$/.test(secrets.telegramWebhookSecret ?? '') || !/^[a-f0-9]{64}$/.test(secrets.processorToken ?? '')) {
    secrets = { telegramWebhookSecret: randomBytes(32).toString('hex'), processorToken: randomBytes(32).toString('hex') };
  }
  await writeFile(secretsPath, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
  const allowedSenders = [...new Set([String(senderId), ...(telegramConfig?.allowedSenderIds ?? [])])].join(',');
  await writeFile(envPath, [
    `TELEGRAM_WEBHOOK_SECRET=${secrets.telegramWebhookSecret}`,
    `TELEGRAM_ALLOWED_SENDERS=${allowedSenders}`,
    `PROCESSOR_TOKEN=${secrets.processorToken}`,
    ...(telegramConfig ? [`TELEGRAM_BOT_TOKEN=${telegramConfig.botToken}`] : []),
    '',
  ].join('\n'), { mode: 0o600 });
  return secrets;
}

async function codexSettings() {
  if (!process.argv.includes('--codex')) return {};
  let binary = process.env.READER_CODEX_PATH;
  if (!binary) {
    for (const candidate of ['/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex', '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex']) {
      try { await access(candidate); binary = candidate; break; } catch { /* try next bundled location */ }
    }
  }
  if (!binary) {
    console.log('Codex cleanup paused: install the ChatGPT desktop app or set READER_CODEX_PATH. Captures will continue.');
    return {};
  }
  const sourceHome = process.env.CODEX_HOME ?? resolve(process.env.HOME ?? '/', '.codex');
  const login = spawnSync(binary, ['login', 'status'], { encoding: 'utf8', timeout: 5_000, env: {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/', CODEX_HOME: sourceHome, TMPDIR: process.env.TMPDIR ?? '/tmp',
  } });
  const loginStatus = `${login.stdout ?? ''}\n${login.stderr ?? ''}`;
  if (login.status !== 0 || !/chatgpt/i.test(loginStatus) || /api\s*key/i.test(loginStatus)) {
    console.log('Codex cleanup paused: the existing Codex login is not confirmed as ChatGPT subscription sign-in. Captures will continue.');
    return {};
  }
  const profile = await prepareLocalCodexHome(sourceHome, codexHome);
  if (!profile.ready) console.log(`Codex cleanup paused: ${profile.reason}. Captures will continue.`);
  else console.log('Codex cleanup configured with a private reader profile using the existing local login cache.');
  if (!profile.ready) return { READER_CODEX_PATH: binary, READER_CODEX_HOME: codexHome, READER_CLEANUP_BACKEND: 'codex' };
  return { READER_CODEX_PATH: binary, READER_CODEX_HOME: codexHome, READER_CLEANUP_BACKEND: 'codex', READER_CLEANUP_MODEL: process.env.READER_CLEANUP_MODEL ?? 'gpt-6-luna' };
}

function terminate(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  timer.unref();
}

async function waitForWorker(child, getStartError) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (getStartError()) throw new Error(`Could not start local Worker: ${getStartError().message}`);
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Local Worker exited (${child.exitCode ?? child.signalCode})`);
    try {
      const response = await fetch(`${workerUrl}/api/categories`);
      if (response.ok) return;
      if (response.status !== 404) throw new Error(`Local Worker health check returned ${response.status}`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Local Worker health')) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error('Local Worker did not become ready within 45 seconds.');
}

async function assertPortFree() {
  await new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: 8787 });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Could not check local port 8787.')); }, 700);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); reject(new Error('Local port 8787 is already in use. Stop the other process before starting Personal Reader.')); });
    socket.once('error', (error) => {
      clearTimeout(timer);
      if (error.code === 'ECONNREFUSED') resolve();
      else reject(new Error(`Could not check local port 8787 (${error.code ?? 'socket error'}).`));
    });
  });
}

async function submitUpdate(secret, update) {
  const response = await fetch(`${workerUrl}/api/telegram`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify({ update_id: update.update_id, message: { message_id: update.message_id, from: { id: senderId }, chat: { id: senderId, type: 'local' }, text: update.text } }),
  });
  if (!response.ok) throw new Error(`Local demo intake failed (${response.status}): ${await response.text()}`);
  return response.json();
}

async function main() {
  await assertPortFree();
  const telegramConfig = await readLocalTelegramConfig();
  const codexEnv = await codexSettings();
  const secrets = await localSecrets(telegramConfig);
  run('npm', ['run', 'build']);
  run('node_modules/.bin/wrangler', ['d1', 'migrations', 'apply', 'personal-reader-local', '--local', '--persist-to', stateDir, '--config', resolve(root, 'wrangler.local.jsonc'), '--env-file', envPath], safeEnv({ CI: 'true' }));

  const worker = spawn('node_modules/.bin/wrangler', [
    'dev', '--local', '--ip', '127.0.0.1', '--port', '8787', '--inspector-ip', '127.0.0.1', '--inspector-port', '0',
    '--config', resolve(root, 'wrangler.local.jsonc'), '--persist-to', stateDir, '--env-file', envPath, '--show-interactive-dev-session=false',
  ], { cwd: root, env: safeEnv(), stdio: 'inherit' });
  const processor = { child: null };
  const telegram = { child: null };
  let workerStartError = null;
  const stop = () => { terminate(telegram.child); terminate(processor.child); terminate(worker); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  worker.once('exit', (code) => { if (code && code !== 0) process.exitCode = code; terminate(processor.child); });
  worker.once('error', (error) => { workerStartError = error; process.exitCode = 1; terminate(processor.child); });

  try {
    await waitForWorker(worker, () => workerStartError);
    if (!telegramConfig) {
      for (const update of seedUpdates) {
        const result = await submitUpdate(secrets.telegramWebhookSecret, update);
        if (result.duplicate) console.log(`Demo sample already present: ${update.message_id}`);
        else console.log(`Added synthetic demo sample: ${update.message_id}`);
      }
    }
    processor.child = spawn('node_modules/.bin/vite-node', ['src/processor/cli.ts'], {
      cwd: root,
      env: safeEnv({ READER_PROCESSOR_URL: workerUrl, READER_PROCESSOR_TOKEN: secrets.processorToken,
        ...(codexEnv.READER_CLEANUP_BACKEND === 'codex' ? sanitizedProxyEnvironment() : {}), ...codexEnv }),
      stdio: 'inherit',
    });
    processor.child.once('exit', (code) => { if (code && code !== 0) process.exitCode = code; terminate(worker); });
    processor.child.once('error', (error) => { console.error(`Could not start local processor: ${error.message}`); process.exitCode = 1; terminate(worker); });
    if (telegramConfig) {
      telegram.child = spawn(process.execPath, [resolve(root, 'scripts/local-telegram.mjs')], {
        cwd: root,
        env: safeEnv({ READER_TELEGRAM_WEBHOOK_SECRET: secrets.telegramWebhookSecret, READER_PROCESSOR_URL: workerUrl,
          READER_PROCESSOR_TOKEN: secrets.processorToken, READER_DIAGNOSTICS_DIRECTORY: resolve(dataDir, 'diagnostics') }),
        stdio: 'inherit',
      });
      telegram.child.once('exit', (code) => { if (code && code !== 0) console.error('Local Telegram bridge stopped; the Reader and synthetic local captures remain available.'); });
      telegram.child.once('error', (error) => console.error(`Could not start local Telegram bridge: ${error.message}`));
    }
    console.log(`\nPersonal Reader is available at ${workerUrl}\nUse Ctrl-C to stop the local Worker, processor${telegramConfig ? ', and Telegram bridge' : ''}.\nTry: npm run local:capture -- https://example.com/article\nOr:  npm run local:capture -- /post Your note here${telegramConfig ? '' : '\nTo enable real Telegram intake later: npm run local:telegram:setup'}`);
    await new Promise((resolve) => {
      const done = () => resolve();
      worker.once('exit', done);
      processor.child.once('exit', done);
    });
  } finally {
    stop();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
