import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDiagnosticSink } from '../../src/processor/diagnostic-log.ts';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); vi.unstubAllGlobals(); });
const draft = (code: string) => ({ stage: 'capture' as const, kind: 'stage_failed' as const, severity: 'error' as const, code });

describe('diagnostic event spool', () => {
  it('persists before posting and keeps the event through offline and HTML-200 responses', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reader-diagnostic-spool-')); roots.push(root);
    let mode: 'offline'|'html'|'ack' = 'offline';
    const fetcher = vi.fn(async () => mode === 'offline' ? new Response('offline', { status: 503 })
      : mode === 'html' ? new Response('<html>login</html>', { status: 200, headers: { 'content-type': 'text/html' } })
      : Response.json({ accepted: 1 }));
    const sink = createDiagnosticSink({ url: 'https://reader.test', token: 'secret', spoolDirectory: root, fetcher });
    const created = await sink.record(draft('capture_source_fetch_failed'));
    expect(created?.code).toBe('capture_source_fetch_failed');
    await sink.flush();
    let files = await readdir(root);
    expect(files.filter((file) => file.endsWith('.json'))).toHaveLength(1);
    const stored = JSON.parse(await readFile(join(root, files.find((file) => file.endsWith('.json'))!), 'utf8'));
    expect(stored).not.toHaveProperty('message');
    mode = 'html';
    await sink.flush();
    expect((await readdir(root)).filter((file) => file.endsWith('.json'))).toHaveLength(1);
    mode = 'ack';
    await sink.flush();
    expect((await readdir(root)).filter((file) => file.endsWith('.json'))).toHaveLength(0);
    expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('uses atomic event files for concurrent sinks and removes only acknowledged events', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reader-diagnostic-concurrent-')); roots.push(root);
    const fetcher = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body)) as { events: unknown[] };
      return Response.json({ accepted: payload.events.length });
    });
    const first = createDiagnosticSink({ url: 'https://reader.test', token: 'secret', spoolDirectory: root, fetcher });
    const second = createDiagnosticSink({ url: 'https://reader.test', token: 'secret', spoolDirectory: root, fetcher });
    await Promise.all([first.record(draft('capture_first_failed')), second.record(draft('capture_second_failed'))]);
    await Promise.all([first.flush(), second.flush()]);
    expect((await readdir(root)).filter((file) => file.endsWith('.json'))).toHaveLength(0);
    expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(1);
  });
});
