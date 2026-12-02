import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import localApp from '../../src/api/local.ts';
import { createCaptureHandler } from '../../src/processor/capture.ts';
import { createCleanupHandler } from '../../src/processor/cleanup.ts';
import { createHttpProcessorClient } from '../../src/processor/main.ts';
import { createDiagnosticSink } from '../../src/processor/diagnostic-log.ts';
import { baseEnv } from '../api/sqlite-d1.ts';

const origin = 'http://127.0.0.1:8787';
const host = '127.0.0.1:8787';
const signal = new AbortController().signal;

describe('Codex cleanup through the local capture and reader boundary', () => {
  let env: ReturnType<typeof baseEnv> & { TELEGRAM_BOT_TOKEN: string };
  let scratch: string;

  beforeEach(async () => {
    env = baseEnv() as ReturnType<typeof baseEnv> & { TELEGRAM_BOT_TOKEN: string };
    scratch = await mkdtemp(join(tmpdir(), 'reader-codex-e2e-'));
  });

  afterEach(async () => {
    env.DB.close();
    vi.unstubAllEnvs();
    await rm(scratch, { recursive: true, force: true });
  });

  it('runs isolated cleanup for two captured articles and stores reversible hide decisions without changing either source', async () => {
    const auditPath = join(scratch, 'fake-codex-audit.jsonl');
    const fakeCodexPath = join(scratch, 'fake-codex.mjs');
    const readerHome = join(scratch, 'dedicated-reader-home');
    await mkdir(readerHome);
    await chmod(readerHome, 0o700);
    await writeFile(join(readerHome, 'auth.json'), '{"testOnly":"synthetic ChatGPT login fixture"}', { mode: 0o600 });
    const script = `#!/usr/bin/env node
import { appendFileSync, realpathSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const auditPath = ${JSON.stringify(auditPath)};
if (args.includes('--version')) { console.log('codex-cli 0.172.0'); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0); }
if (args.includes('debug') && args.includes('prompt-input')) {
  const permissions = args.find(value => value.startsWith('permissions.reader.filesystem=')) || '';
  const directory = permissions.match(/\\{"([^"}]+)"="read"\\}/)?.[1] || '';
  const environment = '<environment_context><filesystem><workspace_roots><root>' + directory + '</root></workspace_roots><permission_profile type="managed"><file_system type="restricted"><entry access="read"><path>' + directory + '</path></entry></file_system></permission_profile></filesystem></environment_context>';
  const direct = [
    { type: 'custom', name: 'exec', description: 'declare const tools: { apply_patch(input: string): Promise<unknown>; }; declare const tools: { list_mcp_resource_templates(input: unknown): Promise<unknown>; }; declare const tools: { list_mcp_resources(input: unknown): Promise<unknown>; }; declare const tools: { read_mcp_resource(input: unknown): Promise<unknown>; }; declare const tools: { clock__curr_time(): Promise<string>; };' },
    { type: 'function', name: 'wait' },
    { type: 'function', name: 'request_user_input' },
    { type: 'function', name: 'request_user_input_async' },
    { type: 'function', name: 'send_message_to_user_async' },
  ];
  const functions = { type: 'namespace', name: 'functions', tools: direct };
  const clock = { type: 'namespace', name: 'clock', tools: [{ type: 'function', name: 'sleep' }] };
  console.log(JSON.stringify([
    { content: [{ text: environment }], internal_chat_message_metadata_passthrough: { content_item_kinds: [] } },
    { content: [{ text: 'approval policy is currently never' }], internal_chat_message_metadata_passthrough: { content_item_kinds: ['permissions.instructions'] } },
    { type: 'additional_tools', tools: [functions, clock] },
  ])); process.exit(0);
}
if (args.includes('--help')) { console.log(''); process.exit(0); }
if (args.includes('exec')) {
  let stdin = ''; for await (const chunk of process.stdin) stdin += chunk;
  const packet = JSON.parse(stdin.slice(stdin.lastIndexOf('\\n') + 1));
  appendFileSync(auditPath, JSON.stringify({
    args, packet, cwd: process.cwd(), homeMatchesCwd: realpathSync(process.env.HOME) === realpathSync(process.cwd()), homeIsCodexHome: realpathSync(process.env.HOME) === realpathSync(process.env.CODEX_HOME), codexHome: process.env.CODEX_HOME,
    credentialPresence: Object.fromEntries([...new Set(['PROCESSOR_TOKEN', 'READER_PROCESSOR_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'READER_OPENAI_API_KEY', ...Object.keys(process.env).filter(key => key.startsWith('TELEGRAM_'))])].map(key => [key, process.env[key] !== undefined])),
  }) + '\\n');
  const blocks = packet.document.blocks;
  const decisions = blocks.flatMap(block => {
    const text = block.type === 'list' ? block.items.join('\\n') : (block.text || block.caption || '');
    const marker = ['PROMO_SEGMENT_A', 'PROMO_SEGMENT_B'].find(value => text.includes(value));
    return marker ? [{ blockId: block.id, hide: true, reason: 'Synthetic promotion fixture', confidence: 0.97, quote: marker }] : [];
  });
  const outputPath = args[args.indexOf('--output-last-message') + 1];
  writeFileSync(outputPath, JSON.stringify({ decisions, assessments: [], categorySuggestions: [], topicSuggestions: [], readerTitle: 'Reader title for ' + packet.articleId, ...(['cleanup-v4', 'cleanup-v5'].includes(packet.promptVersion) ? { repositoryOverview: null } : {}) }));
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 0 } }) + '\\n');
  process.exit(0);
}
process.exit(0);
`;
    await writeFile(fakeCodexPath, script, { mode: 0o700 });
    await chmod(fakeCodexPath, 0o700);
    vi.stubEnv('READER_CLEANUP_BACKEND', 'codex');
    vi.stubEnv('READER_CODEX_PATH', fakeCodexPath);
    vi.stubEnv('READER_CODEX_HOME', readerHome);
    vi.stubEnv('READER_CLEANUP_MODEL', 'gpt-6-luna');
    for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'READER_OPENAI_API_KEY', 'READER_PROCESSOR_TOKEN', 'PROCESSOR_TOKEN', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET']) {
      vi.stubEnv(key, `synthetic-e2e-${key}`);
    }

    const fetchLocal: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set('host', host);
      return localApp.fetch(new Request(request, { headers }), env);
    };
    const client = createHttpProcessorClient(origin, env.PROCESSOR_TOKEN!, fetchLocal);

    const captures = [
      { updateId: 731_900_401, url: 'https://notes.example/a?source=telegram&v=1', marker: 'PROMO_SEGMENT_A', secret: 'ARTICLE_A_PRIVATE_CANARY_7F31', story: 'A useful story paragraph stays visible.' },
      { updateId: 731_900_402, url: 'https://notes.example/b?source=telegram&v=2', marker: 'PROMO_SEGMENT_B', secret: 'ARTICLE_B_PRIVATE_CANARY_29C4', story: 'A separate useful story paragraph stays visible.' },
    ];

    for (const [index, item] of captures.entries()) {
      const articleText = `${item.story}\n\n${item.marker}: a synthetic sponsor blurb.\n\n${item.secret}\n${item.url}`;
      const update = { update_id: item.updateId, message: { message_id: index + 10, from: { id: 42 }, chat: { id: 42, type: 'private' }, text: `/post ${articleText}` } };
      const response = await localApp.fetch(new Request(`${origin}/api/telegram`, {
        method: 'POST', headers: { host, 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET! },
        body: JSON.stringify(update),
      }), env);
      expect(response.status).toBe(200);
    }

    const captureHandler = createCaptureHandler(client, { fetchSource: async () => { throw new Error('synthetic /post must not fetch the network'); } });
    const articleIds = new Map<string, string>();
    const sourceDocuments = new Map<string, string>();
    const sourceTitles = new Map<string, { title: string; generatedTitle: number }>();
    for (let i = 0; i < captures.length; i++) {
      const lease = await client.claim(signal, ['capture']);
      expect(lease?.stage).toBe('capture');
      await captureHandler(lease!, signal);
      const published = await env.DB.prepare(`SELECT v.article_id AS id, v.title AS title, v.generated_title AS generatedTitle, v.document_json AS document FROM article_versions v
        JOIN jobs j ON j.article_id = v.article_id AND j.revision_id = v.id WHERE j.capture_id = ? AND j.stage = 'capture'`).bind(lease!.captureId).first<{ id: string; title: string; generatedTitle: number; document: string }>();
      expect(published?.id).toBeTruthy();
      const sourceText = JSON.stringify(JSON.parse(published!.document));
      const matchingCapture = captures.find((item) => sourceText.includes(item.secret));
      expect(matchingCapture).toBeTruthy();
      articleIds.set(matchingCapture!.secret, published!.id);
      sourceDocuments.set(matchingCapture!.secret, JSON.stringify(JSON.parse(published!.document)));
      sourceTitles.set(matchingCapture!.secret, { title: published!.title, generatedTitle: published!.generatedTitle });
    }

    const diagnostics = createDiagnosticSink({ url: origin, token: env.PROCESSOR_TOKEN!, spoolDirectory: join(scratch, 'diagnostics'), fetcher: fetchLocal });
    const cleanupHandler = createCleanupHandler(client, diagnostics);
    const cleanupRuns: { articleId: string; inputHash: string; runId: string; result: unknown; assessments?: unknown[]; provenance?: Record<string, unknown> }[] = [];
    for (let i = 0; i < captures.length; i++) {
      const lease = await client.claim(signal, ['cleanup']);
      expect(lease?.stage).toBe('cleanup');
      const result = await cleanupHandler(lease!, signal);
      cleanupRuns.push({ articleId: lease!.articleId!, inputHash: result.inputHash, runId: result.runId, result: result.result, assessments: result.assessments, provenance: result.provenance });
      expect(await client.complete(lease!, result, signal)).toBe(true);
    }
    await diagnostics.flush();
    const usageRows = await env.DB.prepare(`SELECT count(*) AS count,SUM(input_tokens) AS input,SUM(output_tokens) AS output,SUM(cached_input_tokens) AS cached
      FROM diagnostic_events WHERE kind='model_usage'`).first<{count:number;input:number;output:number;cached:number}>();
    expect(usageRows).toEqual({ count: 2, input: 200, output: 20, cached: 0 });

    const orderedArticleIds = captures.map((item) => articleIds.get(item.secret)!);
    expect(cleanupRuns.map((run) => run.articleId).sort()).toEqual([...orderedArticleIds].sort());
    const audit = (await readFile(auditPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { args: string[]; packet: { articleId: string; metadata: { title: string; generatedTitle: boolean }; document: { blocks: { id: string; text?: string }[] } }; cwd: string; homeMatchesCwd: boolean; homeIsCodexHome: boolean; codexHome: string; credentialPresence: Record<string, boolean> });
    expect(audit).toHaveLength(2);
    expect(audit[0].packet.articleId).not.toBe(audit[1].packet.articleId);
    const packetA = JSON.stringify(audit.find((row) => row.packet.articleId === articleIds.get(captures[0].secret))?.packet);
    const packetB = JSON.stringify(audit.find((row) => row.packet.articleId === articleIds.get(captures[1].secret))?.packet);
    expect(packetA).toContain(captures[0].secret);
    expect(packetA).not.toContain(captures[1].secret);
    expect(packetB).toContain(captures[1].secret);
    expect(packetB).not.toContain(captures[0].secret);
    expect(new Set(audit.map((row) => row.cwd)).size).toBe(2);
    expect(audit.every((row) => row.homeMatchesCwd && !row.homeIsCodexHome && row.codexHome === readerHome && Object.values(row.credentialPresence).every((present) => !present))).toBe(true);
    expect(audit.every((row) => row.args.includes('--ephemeral') && row.args.includes('--ignore-user-config') && !row.args.some((arg) => ['resume', 'fork', '--last', '--yolo', '--dangerously-bypass-approvals-and-sandbox'].includes(arg)))).toBe(true);
    for (const item of captures) {
      const packet = audit.find((row) => row.packet.articleId === articleIds.get(item.secret))!.packet;
      expect(packet.metadata.title).toBe(sourceTitles.get(item.secret)?.title);
      expect(packet.metadata.generatedTitle).toBe(sourceTitles.get(item.secret)?.generatedTitle === 1);
    }

    for (const item of captures) {
      const articleId = articleIds.get(item.secret)!;
      const detailResponse = await localApp.fetch(new Request(`${origin}/api/articles/${articleId}`, { headers: { host } }), env);
      const detail = await detailResponse.json() as { title: string; originalTitle?: string; originalUrl: string; document: { blocks: { id: string; text?: string }[] }; cleanup: { readerTitle?: string | null; decisions: { blockId: string; hide: boolean; quote?: string }[] } | null };
      const expectedReaderTitle = `Reader title for ${articleId}`;
      expect(detail.title).toBe(expectedReaderTitle);
      expect(detail.originalTitle).toBe(sourceTitles.get(item.secret)?.title);
      expect(detail.cleanup?.readerTitle).toBe(expectedReaderTitle);
      expect(detail.originalUrl).toBe(item.url);
      const blocks = detail.document.blocks;
      const exactBody = blocks.map((block) => block.text ?? '').join('\n\n');
      expect(exactBody).toContain(item.story);
      expect(exactBody).toContain(item.marker);
      expect(exactBody).toContain(item.secret);
      expect(exactBody).toContain(item.url);
      expect(detail.cleanup?.decisions).toEqual(expect.arrayContaining([expect.objectContaining({ hide: true, quote: item.marker })]));

      const capture = await env.DB.prepare('SELECT c.raw_update_json AS raw, c.submitted_url AS url, v.id AS revisionId, v.document_json AS document FROM captures c JOIN article_versions v ON v.capture_id = c.id WHERE v.article_id = ?')
        .bind(articleId).first<{ raw: string; url: string; revisionId: string; document: string }>();
      expect(capture?.url).toBe(item.url);
      expect(JSON.parse(capture!.raw).message.text).toContain(item.secret);
      expect(JSON.parse(capture!.document).blocks).toEqual(blocks);
      expect(JSON.stringify(JSON.parse(capture!.document))).toBe(sourceDocuments.get(item.secret));
      const storedVersion = await env.DB.prepare('SELECT title, generated_title AS generatedTitle FROM article_versions WHERE id = ?')
        .bind(capture!.revisionId).first<{ title: string; generatedTitle: number }>();
      expect(storedVersion).toEqual(sourceTitles.get(item.secret));
      const listResponse = await localApp.fetch(new Request(`${origin}/api/articles`, { headers: { host } }), env);
      const list = await listResponse.json() as { id: string; title: string }[];
      expect(list.find((article) => article.id === articleId)?.title).toBe(expectedReaderTitle);
      expect(await env.DB.prepare('SELECT count(*) AS n FROM article_versions WHERE article_id = ?').bind(articleId).first<{ n: number }>()).toMatchObject({ n: 1 });
      expect(await env.DB.prepare('SELECT status, revision_id AS revisionId, input_hash AS inputHash FROM analysis_runs WHERE revision_id = ? AND stage = \'cleanup\'')
        .bind(capture!.revisionId).first<{ status: string; revisionId: string; inputHash: string }>()).toMatchObject({ status: 'accepted', revisionId: capture!.revisionId });
    }
  });
});
