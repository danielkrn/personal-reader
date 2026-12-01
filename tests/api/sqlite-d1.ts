import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export class SQLiteD1 {
  private db = new DatabaseSync(':memory:');
  reportTotalChanges = false;
  constructor() {
    this.db.exec(readFileSync(resolve(process.cwd(), 'migrations/0001.sql'), 'utf8'));
    this.db.exec(readFileSync(resolve(process.cwd(), 'migrations/0002_capture_raw_telegram_update.sql'), 'utf8'));
    this.db.exec(readFileSync(resolve(process.cwd(), 'migrations/0003_original_url_nullable.sql'), 'utf8'));
    this.db.exec(readFileSync(resolve(process.cwd(), 'migrations/0004_cleanup_policy_snapshot.sql'), 'utf8'));
    this.db.exec(readFileSync(resolve(process.cwd(), 'migrations/0005_reading_position.sql'), 'utf8'));
    this.db.exec(readFileSync(resolve(process.cwd(), 'migrations/0006_plain_text_search.sql'), 'utf8'));
    this.db.exec(readFileSync(resolve(process.cwd(), 'migrations/0007_fact_check_active_job.sql'), 'utf8'));
    this.db.exec(readFileSync(resolve(process.cwd(), 'migrations/0008_capture_source_archive.sql'), 'utf8'));
    this.db.exec(readFileSync(resolve(process.cwd(), 'migrations/0009_diagnostic_events.sql'), 'utf8'));
    this.db.exec(readFileSync(resolve(process.cwd(), 'migrations/0010_article_deletion.sql'), 'utf8'));
  }
  prepare(sql: string) {
    let values: unknown[] = [];
    const owner = this;
    return {
      bind(...args: unknown[]) { if (args.length > 100) throw new Error('D1 binding limit exceeded'); values = args; return this; },
      async first<T>() { return owner.db.prepare(sql).get(...values as never[]) as T | undefined ?? null; },
      async all<T>() { return { results: owner.db.prepare(sql).all(...values as never[]) as T[] }; },
      async run() { const info = owner.db.prepare(sql).run(...values as never[]); return { meta: { changes: Number(info.changes) } }; },
      _sql: sql,
      _values: () => values,
    };
  }
  async batch(statements: { _sql: string; _values(): unknown[] }[]) {
    this.db.exec('BEGIN');
    try {
      const results = statements.map((statement) => {
        const before = this.reportTotalChanges
          ? Number((this.db.prepare('SELECT total_changes() AS count').get() as { count: number }).count)
          : 0;
        const result = this.db.prepare(statement._sql).run(...statement._values() as never[]);
        const changes = this.reportTotalChanges
          ? Number((this.db.prepare('SELECT total_changes() AS count').get() as { count: number }).count) - before
          : Number(result.changes);
        return { meta: { changes } };
      });
      this.db.exec('COMMIT');
      return results;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  exec(sql: string) { this.db.exec(sql); }
  close() { this.db.close(); }
}

export function baseEnv() {
  const DB = new SQLiteD1();
  const files = new Map<string, { bytes: Uint8Array; contentType?: string; disposition?: string }>();
  const ARTICLE_FILES = {
    async put(key: string, value: ArrayBuffer | ArrayBufferView | ReadableStream | string, options?: { httpMetadata?: { contentType?: string; contentDisposition?: string } }) {
      const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(await new Response(value).arrayBuffer());
      files.set(key, { bytes: Uint8Array.from(bytes), contentType: options?.httpMetadata?.contentType, disposition: options?.httpMetadata?.contentDisposition });
    },
    async get(key: string) {
      const object = files.get(key); return object ? { body: new Response(object.bytes.slice().buffer as ArrayBuffer).body!, httpMetadata: { contentType: object.contentType, contentDisposition: object.disposition } } : null;
    },
    async delete(key: string | string[]) { for (const item of Array.isArray(key) ? key : [key]) files.delete(item); },
  };
  return { DB, ARTICLE_FILES, files, ASSETS: { async fetch() { return new Response('asset'); } }, TELEGRAM_WEBHOOK_SECRET: 'hook-secret', TELEGRAM_ALLOWED_SENDERS: '42', PROCESSOR_TOKEN: 'processor-secret' };
}
