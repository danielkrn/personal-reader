import type { ArticleRow, ArticleVersionRow } from '../../src/shared/contracts';
import { generateKeyPairSync, sign } from 'node:crypto';
import { vi } from 'vitest';

export interface TestEnv {
  DB: {
    rows: ArticleRow[];
    versions: ArticleVersionRow[];
    analyses: { id: string; revision_id: string; stage: string; status: string; created_at: string; assessments_json: string; input_hash?: string; provenance_json?: string; result_json?: string }[];
    prepare(sql: string): { bind(...args: unknown[]): any; first<T>(): Promise<T | null>; all<T>(): Promise<{ results: T[] }>; run(): Promise<{ meta?: { changes?: number } }> };
  };
  ASSETS: { fetch(request: Request): Promise<Response> };
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_ALLOWED_EMAIL?: string;
}

export function testEnv(options: { articles?: ArticleRow[]; versions?: ArticleVersionRow[]; analyses?: { id: string; revision_id: string; stage: string; status: string; created_at: string; assessments_json: string; input_hash?: string; provenance_json?: string; result_json?: string }[]; access?: boolean } = {}): TestEnv {
  const rows = structuredClone(options.articles ?? []);
  const versions = structuredClone(options.versions ?? []);
  const analyses = structuredClone(options.analyses ?? []);
  const env: TestEnv = {
    DB: {
      rows,
      versions,
      analyses,
      prepare(sql: string) {
        let values: unknown[] = [];
        const query = {
          bind(...args: unknown[]) { values = args; return query; },
          async first<T>() {
            if (sql.includes('JOIN article_versions')) {
              const article = rows.find((row) => row.id === values[0]);
              const version = article && versions.find((item) => item.id === article.current_version_id && item.article_id === article.id);
              return (article && version ? { ...version, ...article, version_id: version.id } as T : null);
            }
            return null;
          },
          async all<T>() {
            if (sql.includes('FROM analysis_runs run')) {
              const revisionId = values[0];
              const accepted = analyses.filter((item) => item.revision_id === revisionId && item.status === 'accepted');
              const latestByStage = new Map<string, typeof accepted[number]>();
              for (const item of accepted) {
                const current = latestByStage.get(item.stage);
                if (!current || item.created_at > current.created_at || (item.created_at === current.created_at && item.id > current.id)) latestByStage.set(item.stage, item);
              }
              const latest = [...latestByStage.values()].sort((a, b) => a.stage.localeCompare(b.stage));
              return { results: latest.map((item) => ({ input_hash: '', provenance_json: '{}', result_json: '{}', ...item })) as T[] };
            }
            const includeArchived = sql.includes('archived = 0') ? false : true;
            const result = rows.filter((row) => includeArchived || row.archived === 0);
            const current = result.flatMap((article) => {
              const version = versions.find((item) => item.id === article.current_version_id && item.article_id === article.id);
              return version ? [{ ...version, ...article, version_id: version.id } as T] : [];
            });
            return { results: current };
          },
          async run() {
            const id = String(values.at(-1));
            const row = rows.find((item) => item.id === id);
            if (!row) return { meta: { changes: 0 } };
            const assignments = sql.match(/SET ([\s\S]+?) WHERE/)?.[1].split(',') ?? [];
            const patchValues = values.slice(0, assignments.length);
            assignments.forEach((assignment, index) => {
              const column = assignment.trim().split('=')[0].trim() as keyof ArticleRow;
              (row as any)[column] = patchValues[index];
            });
            return { meta: { changes: 1 } };
          },
        };
        return query;
      },
    },
    ASSETS: { async fetch() { return new Response('asset'); } },
  };
  if (options.access) {
    env.ACCESS_TEAM_DOMAIN = 'reader.cloudflareaccess.com';
    env.ACCESS_AUD = 'test-audience';
    env.ACCESS_ALLOWED_EMAIL = 'owner@example.test';
  }
  return env;
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey;
export function authorizedRequest(url: string, init: RequestInit = {}, overrides: Partial<{ email: string; aud: string | string[]; exp: number; nbf: number }> = {}, tamperSignature = false): Request {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'RS256', kid: 'test-key' });
  const payload = encode({ iss: 'https://reader.cloudflareaccess.com', aud: 'test-audience', email: 'owner@example.test', exp: Math.floor(Date.now() / 1000) + 300, ...overrides });
  const unsigned = `${header}.${payload}`;
  let signature = sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url');
  if (tamperSignature) {
    const bytes = Buffer.from(signature, 'base64url');
    bytes[0] ^= 1;
    signature = bytes.toString('base64url');
  }
  const headers = new Headers(init.headers);
  headers.set('cf-access-jwt-assertion', `${unsigned}.${signature}`);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] })));
  return new Request(url, { ...init, headers });
}
