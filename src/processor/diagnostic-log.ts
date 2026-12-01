import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseDiagnosticEvent, type DiagnosticEvent } from '../shared/diagnostics.ts';

export type DiagnosticDraft = Omit<DiagnosticEvent, 'id' | 'eventAt'> & { id?: string; eventAt?: string };
export type DiagnosticSink = {
  record(event: DiagnosticDraft): Promise<DiagnosticEvent | null>;
  flush(): Promise<void>;
};

/** Durable, metadata-only event spool. Each event is an atomic file so concurrent local
 * supervisors never overwrite each other's queues; POST replay is idempotent by event ID. */
export function createDiagnosticSink(options: { url?: string; token?: string; spoolDirectory: string; fetcher?: typeof fetch }): DiagnosticSink {
  const directory = resolve(options.spoolDirectory);
  let serial = Promise.resolve();
  let flushing: Promise<void> | null = null;
  let flushAgain = false;
  const fetcher = options.fetcher ?? fetch;
  const fetchAbortMs = 3_000;
  const flush = async () => {
    if (!options.url || !options.token) return;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const names = (await readdir(directory)).filter((name) => /^[A-Za-z0-9_-]{1,120}\.json$/.test(name)).sort();
    for (let offset = 0; offset < names.length; offset += 50) {
      const batchNames = names.slice(offset, offset + 50);
      const events: DiagnosticEvent[] = [];
      const uploadedNames: string[] = [];
      for (const name of batchNames) {
        try {
          const value = parseDiagnosticEvent(JSON.parse(await readFile(join(directory, name), 'utf8')));
          if (value) { events.push(value); uploadedNames.push(name); }
          else await rm(join(directory, name), { force: true });
        } catch { /* malformed partial files are not uploaded */ }
      }
      if (!events.length) continue;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), fetchAbortMs);
        const response = await fetcher(new URL('/api/processor/diagnostics', options.url), {
          method: 'POST', signal: controller.signal, headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ events }),
        });
        if (!response.ok) { clearTimeout(timer); return; }
        const ack = await response.json().catch(() => null) as { accepted?: unknown } | null;
        clearTimeout(timer);
        if (ack?.accepted !== events.length) return;
        await Promise.all(uploadedNames.map((name) => rm(join(directory, name), { force: true })));
      } catch { return; }
    }
  };
  const scheduleFlush = () => {
    if (flushing) { flushAgain = true; return flushing; }
    flushing = (async () => {
      do { flushAgain = false; await flush().catch(() => undefined); } while (flushAgain);
    })().finally(() => { flushing = null; });
    return flushing;
  };
  return {
    async record(draft) {
      const event = parseDiagnosticEvent({ ...draft, id: draft.id ?? randomUUID(), eventAt: draft.eventAt ?? new Date().toISOString() });
      if (!event) return null;
      const operation = serial.then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const target = join(directory, `${event.id}.json`);
        const temp = `${target}.partial-${process.pid}-${randomUUID()}`;
        await writeFile(temp, JSON.stringify(event), { mode: 0o600, flag: 'wx' });
        await rename(temp, target);
      });
      serial = operation.catch(() => undefined);
      await operation.catch(() => undefined);
      void scheduleFlush();
      return event;
    },
    async flush() { await serial; await scheduleFlush(); },
  };
}
