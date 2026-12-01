import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const stages = new Set(['startup','preflight','processor','capture','source_fetch','extract','source_store','cleanup','fact_check','publish','telegram_bridge','telegram_feedback','backup','restore','api']);
const kinds = new Set(['stage_started','stage_completed','stage_failed','model_run_started','model_usage','model_run_completed','model_run_failed','notice']);

export function createLocalDiagnosticSink({ url, token, spoolDirectory, fetchImpl = fetch }) {
  const directory = resolve(spoolDirectory ?? '.reader-data/diagnostics');
  let serial = Promise.resolve();
  let flushing = null;
  let flushAgain = false;
  async function upload() {
    if (!url || !token) return;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const files = (await readdir(directory)).filter((name) => /^[A-Za-z0-9_-]{1,120}\.json$/.test(name)).sort();
    for (let offset = 0; offset < files.length; offset += 50) {
      const selected = files.slice(offset, offset + 50), events = [], paths = [];
      for (const name of selected) {
        try { const event = JSON.parse(await readFile(join(directory, name), 'utf8')); events.push(event); paths.push(name); } catch { /* leave unread files for inspection */ }
      }
      if (!events.length) continue;
      try {
        const signal = AbortSignal.timeout(3000);
        const response = await fetchImpl(new URL('/api/processor/diagnostics', url), { method: 'POST', signal,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ events }) });
        if (!response.ok) return;
        const ack = await response.json().catch(() => null);
        if (ack?.accepted !== events.length) return;
        await Promise.all(paths.map((name) => rm(join(directory, name), { force: true })));
      } catch { return; }
    }
  }
  function scheduleUpload() {
    if (flushing) { flushAgain = true; return flushing; }
    flushing = (async () => { do { flushAgain = false; await upload().catch(() => undefined); } while (flushAgain); })().finally(() => { flushing = null; });
    return flushing;
  }
  return {
    async record({ stage, kind, severity, code, ...context }) {
      if (!stages.has(stage) || !kinds.has(kind) || !['debug','info','warning','error'].includes(severity) || !/^[a-z][a-z0-9_:-]{0,99}$/.test(code)) return;
      const event = { id: randomUUID(), eventAt: new Date().toISOString(), stage, kind, severity, code,
        ...Object.fromEntries(Object.entries(context).filter(([key]) => ['jobId','articleId','revisionId','runId','attempt','model','backend','durationMs','inputTokens','outputTokens','cachedInputTokens','usageStatus'].includes(key))) };
      const operation = serial.then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const target = join(directory, `${event.id}.json`), temporary = `${target}.partial-${process.pid}-${randomUUID()}`;
        await writeFile(temporary, JSON.stringify(event), { mode: 0o600, flag: 'wx' }); await rename(temporary, target);
      });
      serial = operation.catch(() => undefined);
      await operation.catch(() => undefined);
      void scheduleUpload();
    },
    async flush() { await serial; await scheduleUpload(); },
  };
}
