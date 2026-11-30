import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import localApp from '../../src/api/local.ts';
import { createCaptureHandler } from '../../src/processor/capture.ts';
import { createHttpProcessorClient, runSupervisor } from '../../src/processor/main.ts';
import { baseEnv } from '../api/sqlite-d1.ts';
import { processUpdateBatch, telegramApi } from '../../scripts/local-telegram.mjs';

const origin = 'http://127.0.0.1:8787';
const host = '127.0.0.1:8787';
const token = '123456:local-test-token-not-a-real-credential';

describe('local Telegram to reader integration', () => {
  let env: ReturnType<typeof baseEnv> & { TELEGRAM_BOT_TOKEN: string };
  beforeEach(() => { env = Object.assign(baseEnv(), { TELEGRAM_BOT_TOKEN: 'test-bot-token' }); });
  afterEach(() => { env.DB.close(); vi.unstubAllGlobals(); });

  it('polls a private update, acknowledges only durable intake, publishes one readable article, and edits one private status message', async () => {
    const botCalls: { method: string; payload: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = new URL(String(input)).pathname.split('/').at(-1);
      const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      botCalls.push({ method: method ?? '', payload });
      return Response.json(method === 'sendMessage' ? { ok: true, result: { message_id: 902 } } : { ok: true, result: true });
    }));

    const submittedUrl = 'https://notes.example/essay?ref=personal-reader&edition=3';
    const suppliedText = `Cafe\u0301 😀\n\nKeep this exact passage and punctuation.\n${submittedUrl}`;
    const update = {
      update_id: 731900301,
      message: { message_id: 71, from: { id: 42 }, chat: { id: 42, type: 'private' }, text: `/post ${suppliedText}` },
    };
    const getUpdatesCalls: string[] = [];
    const intakeRequests: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'api.telegram.org') {
        getUpdatesCalls.push(url.pathname.split('/').at(-1) ?? '');
        return Response.json({ ok: true, result: [update, update] });
      }
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.set('host', host);
      const bridged = new Request(request, { headers });
      if (url.pathname === '/api/telegram') intakeRequests.push(await bridged.clone().text());
      return localApp.fetch(bridged, env);
    };

    const updates = await telegramApi(token, 'getUpdates', { timeout: 0 }, fakeFetch);
    const acknowledgedOffsets: number[] = [];
    const durableCaptureCounts: number[] = [];
    await processUpdateBatch({
      updates,
      token,
      secret: env.TELEGRAM_WEBHOOK_SECRET!,
      allowedSenderIds: ['42'],
      workerUrl: origin,
      fetchImpl: fakeFetch,
      saveOffset: async (offset: number) => {
        acknowledgedOffsets.push(offset);
        durableCaptureCounts.push((await env.DB.prepare('SELECT count(*) AS n FROM captures').first<{ n: number }>())?.n ?? 0);
      },
    });

    expect(getUpdatesCalls).toEqual(['getUpdates']);
    expect(intakeRequests).toEqual([JSON.stringify(update), JSON.stringify(update)]);
    expect(acknowledgedOffsets).toEqual([update.update_id + 1, update.update_id + 1]);
    expect(durableCaptureCounts).toEqual([1, 1]);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM jobs WHERE stage = \'capture\'').first<{ n: number }>())?.n).toBe(1);

    const processorClient = createHttpProcessorClient(origin, env.PROCESSOR_TOKEN!, fakeFetch);
    const controller = new AbortController();
    const processorStatuses: string[] = [];
    try {
      await runSupervisor(processorClient, { capture: createCaptureHandler(processorClient, {
        fetchSource: async () => { throw new Error('the supplied /post update must not make an external request'); },
      }) }, {
        signal: controller.signal,
        wait: async (_milliseconds, signal) => {
          if (signal === controller.signal) { controller.abort(); return; }
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        },
        onStatus: (status) => processorStatuses.push(status),
      });
    } finally { controller.abort(); }
    expect(processorStatuses).not.toContain('failed');

    const capture = await env.DB.prepare('SELECT id, submitted_url, forwarded_text, raw_update_json FROM captures WHERE telegram_update_id = ?')
      .bind(update.update_id).first<{ id: string; submitted_url: string; forwarded_text: string; raw_update_json: string }>();
    expect(capture).toMatchObject({ submitted_url: submittedUrl, forwarded_text: update.message.text, raw_update_json: JSON.stringify(update) });
    expect((await env.DB.prepare('SELECT status FROM jobs WHERE capture_id = ? AND stage = \'capture\'').bind(capture!.id).first<{ status: string }>())?.status).toBe('ready');

    const list = await localApp.fetch(new Request(`${origin}/api/articles`, { headers: { host } }), env);
    const articles = await list.json() as { id: string }[];
    expect(articles).toHaveLength(1);
    const articleId = articles[0].id;
    const detailResponse = await localApp.fetch(new Request(`${origin}/api/articles/${articleId}`, { headers: { host } }), env);
    const detail = await detailResponse.json() as { originalUrl: string; sourceName: string; document: { blocks: { text?: string }[] } };
    expect(detail.originalUrl).toBe(submittedUrl);
    expect(detail.sourceName).toBe('Telegram');
    expect(detail.document.blocks.map((block) => block.text).filter(Boolean).join('\n\n')).toBe(suppliedText);

    const originalResponse = await localApp.fetch(new Request(`${origin}/api/articles/${articleId}/source/telegram`, { headers: { host } }), env);
    expect(await originalResponse.text()).toBe(JSON.stringify(update));
    const patch = await localApp.fetch(new Request(`${origin}/api/articles/${articleId}`, {
      method: 'PATCH', headers: { host, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ bookmarked: true, archived: true }),
    }), env);
    expect(patch.status).toBe(200);
    expect(await (await localApp.fetch(new Request(`${origin}/api/articles`, { headers: { host } }), env)).json()).toEqual([]);
    const archivedResponse = await localApp.fetch(new Request(`${origin}/api/articles?includeArchived=true`, { headers: { host } }), env);
    expect(await archivedResponse.json()).toMatchObject([{ id: articleId, bookmarked: true, archived: true }]);

    expect(botCalls.map((call) => call.method)).toEqual(['sendMessage', 'editMessageText', 'editMessageText']);
    expect(botCalls.map((call) => call.payload.text)).toEqual([
      'Received — saved and queued.',
      'Processing — extracting your capture.',
      'Ready — readable in your library. AI cleanup, if enabled, may still be pending.',
    ]);
    expect(botCalls.every((call) => call.payload.chat_id === 42)).toBe(true);
    expect(botCalls[0].payload.message_id).toBeUndefined();
    expect(botCalls.slice(1).every((call) => call.payload.message_id === 902)).toBe(true);
    expect(await env.DB.prepare('SELECT count(*) AS n FROM articles').first<{ n: number }>()).toMatchObject({ n: 1 });
  });
});
