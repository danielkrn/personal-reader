import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = resolve(root, '.reader-data');
const stateDir = resolve(dataDir, 'local-worker');
const envPath = resolve(dataDir, 'local-worker.env');
const secretsPath = resolve(dataDir, 'local-secrets.json');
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

async function localSecrets() {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  let secrets;
  try { secrets = JSON.parse(await readFile(secretsPath, 'utf8')); }
  catch { secrets = { telegramWebhookSecret: randomBytes(32).toString('hex'), processorToken: randomBytes(32).toString('hex') }; }
  if (!/^[a-f0-9]{64}$/.test(secrets.telegramWebhookSecret ?? '') || !/^[a-f0-9]{64}$/.test(secrets.processorToken ?? '')) {
    secrets = { telegramWebhookSecret: randomBytes(32).toString('hex'), processorToken: randomBytes(32).toString('hex') };
  }
  await writeFile(secretsPath, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
  await writeFile(envPath, [
    `TELEGRAM_WEBHOOK_SECRET=${secrets.telegramWebhookSecret}`,
    `TELEGRAM_ALLOWED_SENDERS=${senderId}`,
    `PROCESSOR_TOKEN=${secrets.processorToken}`,
    '',
  ].join('\n'), { mode: 0o600 });
  return secrets;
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
    body: JSON.stringify({ update_id: update.update_id, message: { message_id: update.message_id, from: { id: senderId }, chat: { id: senderId, type: 'private' }, text: update.text } }),
  });
  if (!response.ok) throw new Error(`Local demo intake failed (${response.status}): ${await response.text()}`);
  return response.json();
}

async function main() {
  await assertPortFree();
  await localSecrets();
  run('npm', ['run', 'build']);
  run('node_modules/.bin/wrangler', ['d1', 'migrations', 'apply', 'personal-reader-local', '--local', '--persist-to', stateDir, '--config', resolve(root, 'wrangler.local.jsonc'), '--env-file', envPath], safeEnv({ CI: 'true' }));

  const worker = spawn('node_modules/.bin/wrangler', [
    'dev', '--local', '--ip', '127.0.0.1', '--port', '8787', '--inspector-ip', '127.0.0.1', '--inspector-port', '0',
    '--config', resolve(root, 'wrangler.local.jsonc'), '--persist-to', stateDir, '--env-file', envPath, '--show-interactive-dev-session=false',
  ], { cwd: root, env: safeEnv(), stdio: 'inherit' });
  const processor = { child: null };
  let workerStartError = null;
  const stop = () => { terminate(processor.child); terminate(worker); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  worker.once('exit', (code) => { if (code && code !== 0) process.exitCode = code; terminate(processor.child); });
  worker.once('error', (error) => { workerStartError = error; process.exitCode = 1; terminate(processor.child); });

  try {
    await waitForWorker(worker, () => workerStartError);
    const secrets = JSON.parse(await readFile(secretsPath, 'utf8'));
    for (const update of seedUpdates) {
      const result = await submitUpdate(secrets.telegramWebhookSecret, update);
      if (result.duplicate) console.log(`Demo sample already present: ${update.message_id}`);
      else console.log(`Added synthetic demo sample: ${update.message_id}`);
    }
    processor.child = spawn('node_modules/.bin/vite-node', ['src/processor/cli.ts'], {
      cwd: root,
      env: safeEnv({ READER_PROCESSOR_URL: workerUrl, READER_PROCESSOR_TOKEN: secrets.processorToken }),
      stdio: 'inherit',
    });
    processor.child.once('exit', (code) => { if (code && code !== 0) process.exitCode = code; terminate(worker); });
    processor.child.once('error', (error) => { console.error(`Could not start local processor: ${error.message}`); process.exitCode = 1; terminate(worker); });
    console.log(`\nPersonal Reader is available at ${workerUrl}\nUse Ctrl-C to stop the local Worker and processor.\nTry: npm run local:capture -- https://example.com/article\nOr:  npm run local:capture -- /post Your note here`);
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
