import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { receiveTelegram } from '../../src/api/telegram.ts';
import { handleProcessorRoute } from '../../src/api/jobs.ts';
import { createCaptureHandler } from '../../src/processor/capture.ts';
import { createHttpProcessorClient } from '../../src/processor/main.ts';
import { syncCaptureFeedback } from '../../src/api/telegram-feedback.ts';
import { baseEnv } from './sqlite-d1.ts';

describe('Telegram capture feedback', () => {
  let env: ReturnType<typeof baseEnv>;
  beforeEach(() => { env = baseEnv(); });
  afterEach(() => { env.DB.close(); vi.unstubAllGlobals(); });

  function webhook(updateId: number, message: Record<string, unknown> = {}) {
    return new Request('https://reader.test/api/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
      body: JSON.stringify({ update_id: updateId, message: {
        message_id: updateId, from: { id: 42 }, chat: { id: 42, type: 'private' }, text: 'Read this https://example.test/story', ...message,
      } }),
    });
  }

  function telegramApi(reply: (method: string, payload: Record<string, unknown>) => Response | Promise<Response> = (method) =>
    Response.json(method === 'sendMessage' ? { ok: true, result: { message_id: 501 } } : { ok: true, result: true })) {
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = new URL(String(input)).pathname.split('/').at(-1) ?? '';
      return reply(method, JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    });
    vi.stubGlobal('fetch', fetcher);
    return fetcher;
  }

  it('sends one private status message, edits durable stages, and ignores duplicate delivery', async () => {
    const fetcher = telegramApi();
    const configured = { ...env, TELEGRAM_BOT_TOKEN: 'test-bot-token' };
    const first = await receiveTelegram(webhook(701), configured, new Date('2026-11-30T00:00:00Z'));
    const captureId = (await first.json() as { captureId: string }).captureId;
    expect(first.status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toContain('/sendMessage');
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ chat_id: 42, text: 'Received — saved and queued.', reply_parameters: { message_id: 701, allow_sending_without_reply: true } });

    const duplicate = await receiveTelegram(webhook(701), configured);
    expect(await duplicate.json()).toMatchObject({ duplicate: true });
    expect(fetcher).toHaveBeenCalledTimes(1);

    await env.DB.prepare("UPDATE jobs SET status = 'processing' WHERE capture_id = ? AND stage = 'capture'").bind(captureId).run();
    await syncCaptureFeedback(configured, captureId);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1][0]).toContain('/editMessageText');
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({ chat_id: 42, message_id: 501, text: 'Processing — extracting your capture.' });
    await syncCaptureFeedback(configured, captureId);
    expect(fetcher).toHaveBeenCalledTimes(2);

    await env.DB.prepare("UPDATE jobs SET status = 'ready' WHERE capture_id = ? AND stage = 'capture'").bind(captureId).run();
    await syncCaptureFeedback(configured, captureId);
    expect(JSON.parse(String(fetcher.mock.calls[2][1]?.body)).text).toBe('Ready — readable in your library. AI cleanup, if enabled, may still be pending.');
  });

  it('does not send to channels or mismatched private chats, and does not require the bot token for capture', async () => {
    const fetcher = telegramApi();
    const noToken = await receiveTelegram(webhook(702), env);
    expect(noToken.status).toBe(200);
    expect(fetcher).not.toHaveBeenCalled();

    const configured = { ...env, TELEGRAM_BOT_TOKEN: 'test-bot-token' };
    const channelConfigured = { ...configured, TELEGRAM_ALLOWED_SENDERS: '42,-8' };
    const channel = await receiveTelegram(webhook(703, { from: undefined, chat: { id: -8, type: 'channel' } }), channelConfigured);
    expect(channel.status).toBe(200);
    const mismatch = await receiveTelegram(webhook(704, { chat: { id: 43, type: 'private' } }), configured);
    expect(mismatch.status).toBe(200);
    const unauthorized = await receiveTelegram(webhook(705, { from: { id: 99 }, chat: { id: 99, type: 'private' } }), configured);
    expect(unauthorized.status).toBe(403);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await env.DB.prepare('SELECT count(*) AS n FROM captures').first<{ n: number }>())?.n).toBe(3);
  });

  it('keeps the capture durable when Telegram fails and can start feedback at a later stage', async () => {
    const failing = telegramApi(() => new Response('unavailable', { status: 503 }));
    const configured = { ...env, TELEGRAM_BOT_TOKEN: 'test-bot-token' };
    const response = await receiveTelegram(webhook(706), configured);
    expect(response.status).toBe(200);
    const captureId = (await response.json() as { captureId: string }).captureId;
    expect((await env.DB.prepare('SELECT count(*) AS n FROM captures').first<{ n: number }>())?.n).toBe(1);
    expect(failing).toHaveBeenCalledTimes(1);

    await env.DB.prepare("UPDATE jobs SET status = 'processing' WHERE capture_id = ? AND stage = 'capture'").bind(captureId).run();
    const recovered = telegramApi();
    await syncCaptureFeedback(configured, captureId);
    expect(recovered).toHaveBeenCalledTimes(1);
    expect(recovered.mock.calls[0][0]).toContain('/sendMessage');
    expect(JSON.parse(String(recovered.mock.calls[0][1]?.body))).toEqual({ chat_id: 42, text: 'Processing — extracting your capture.', reply_parameters: { message_id: 706, allow_sending_without_reply: true } });
  });

  it('labels incomplete and failed capture jobs as needing attention', async () => {
    const fetcher = telegramApi();
    const configured = { ...env, TELEGRAM_BOT_TOKEN: 'test-bot-token' };
    const incompleteResponse = await receiveTelegram(webhook(710), configured);
    const incompleteId = (await incompleteResponse.json() as { captureId: string }).captureId;
    await env.DB.prepare("UPDATE jobs SET status = 'incomplete' WHERE capture_id = ? AND stage = 'capture'").bind(incompleteId).run();
    await syncCaptureFeedback(configured, incompleteId);
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body)).text).toBe('Needs attention — capture is incomplete. You can read what was saved.');

    const failedResponse = await receiveTelegram(webhook(711), configured);
    const failedId = (await failedResponse.json() as { captureId: string }).captureId;
    await env.DB.prepare("UPDATE jobs SET status = 'failed' WHERE capture_id = ? AND stage = 'capture'").bind(failedId).run();
    await syncCaptureFeedback(configured, failedId);
    expect(JSON.parse(String(fetcher.mock.calls[3][1]?.body)).text).toBe('Needs attention — capture failed. Check your library for details.');
  });

  it('converges if a slower processing edit finishes after the job reaches ready', async () => {
    const configured = { ...env, TELEGRAM_BOT_TOKEN: 'test-bot-token' };
    const seed = telegramApi();
    const response = await receiveTelegram(webhook(707), configured);
    const captureId = (await response.json() as { captureId: string }).captureId;
    expect(seed).toHaveBeenCalledTimes(1);
    await env.DB.prepare("UPDATE jobs SET status = 'processing' WHERE capture_id = ? AND stage = 'capture'").bind(captureId).run();

    let releaseSlowEdit!: () => void;
    const slowEdit = new Promise<void>((resolve) => { releaseSlowEdit = resolve; });
    let startSlowEdit!: () => void;
    const slowEditStarted = new Promise<void>((resolve) => { startSlowEdit = resolve; });
    const editTexts: string[] = [];
    const racing = telegramApi(async (_method, payload) => {
      editTexts.push(String(payload.text));
      if (payload.text === 'Processing — extracting your capture.') { startSlowEdit(); await slowEdit; }
      return Response.json({ ok: true, result: true });
    });
    const processingSync = syncCaptureFeedback(configured, captureId);
    await slowEditStarted;
    await env.DB.prepare("UPDATE jobs SET status = 'ready' WHERE capture_id = ? AND stage = 'capture'").bind(captureId).run();
    await syncCaptureFeedback(configured, captureId);
    releaseSlowEdit();
    await processingSync;
    expect(editTexts.at(-1)).toBe('Ready — readable in your library. AI cleanup, if enabled, may still be pending.');
    expect(racing).toHaveBeenCalledTimes(2);
  });

  it('repairs a terminal status after a worker crash leaves an expired feedback lock', async () => {
    const fetcher = telegramApi();
    const configured = { ...env, TELEGRAM_BOT_TOKEN: 'test-bot-token' };
    const accepted = await receiveTelegram(webhook(712), configured);
    const captureId = (await accepted.json() as { captureId: string }).captureId;
    await env.DB.prepare("UPDATE jobs SET status = 'failed', provenance_json = json_set(provenance_json, '$.telegramFeedback.lockToken', 'dead-worker', '$.telegramFeedback.lockAt', 0) WHERE capture_id = ? AND stage = 'capture'").bind(captureId).run();

    const idleClaim = await handleProcessorRoute(new Request('https://reader.test/api/processor/claim', {
      method: 'POST', headers: { authorization: 'Bearer processor-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ stages: ['capture'] }),
    }), configured, '/api/processor/claim', new Date('2026-11-30T12:00:00Z'));
    expect(idleClaim.status).toBe(200);
    expect(await idleClaim.json()).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body)).text).toBe('Needs attention — capture failed. Check your library for details.');
    const row = await env.DB.prepare("SELECT json_extract(provenance_json, '$.telegramFeedback.lockToken') AS lockToken FROM jobs WHERE capture_id = ? AND stage = 'capture'").bind(captureId).first<{ lockToken: string | null }>();
    expect(row?.lockToken).toBeNull();
  });

  it('treats Telegram “message is not modified” as a completed idempotent edit', async () => {
    const fetcher = telegramApi((method) => method === 'sendMessage'
      ? Response.json({ ok: true, result: { message_id: 713 } })
      : new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message' }), { status: 400, headers: { 'content-type': 'application/json' } }));
    const configured = { ...env, TELEGRAM_BOT_TOKEN: 'test-bot-token' };
    const accepted = await receiveTelegram(webhook(713), configured);
    const captureId = (await accepted.json() as { captureId: string }).captureId;
    await env.DB.prepare(`UPDATE jobs SET status = 'ready', provenance_json = json_set(provenance_json, '$.telegramFeedback.lastStatus', 'processing')
      WHERE capture_id = ? AND stage = 'capture'`).bind(captureId).run();

    await syncCaptureFeedback(configured, captureId);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const row = await env.DB.prepare(`SELECT json_extract(provenance_json, '$.telegramFeedback.lastStatus') AS lastStatus,
      json_extract(provenance_json, '$.telegramFeedback.lockToken') AS lockToken FROM jobs WHERE capture_id = ? AND stage = 'capture'`).bind(captureId).first<{ lastStatus: string; lockToken: string | null }>();
    expect(row).toEqual({ lastStatus: 'ready', lockToken: null });
  });

  it('does not spin when persisting a completed status edit fails', async () => {
    const fetcher = telegramApi();
    const configured = { ...env, TELEGRAM_BOT_TOKEN: 'test-bot-token' };
    const accepted = await receiveTelegram(webhook(714), configured);
    const captureId = (await accepted.json() as { captureId: string }).captureId;
    await env.DB.prepare("UPDATE jobs SET status = 'processing' WHERE capture_id = ? AND stage = 'capture'").bind(captureId).run();
    const originalPrepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, 'prepare').mockImplementation((sql: string) => {
      if (sql.includes('json_remove') && sql.includes('RETURNING id')) throw new Error('injected feedback release write failure');
      return originalPrepare(sql);
    });

    await syncCaptureFeedback(configured, captureId);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('updates the one message from receipt through readable publication via the HTTP processor client', async () => {
    const botCalls: { method: string; payload: Record<string, unknown> }[] = [];
    telegramApi((method, payload) => {
      botCalls.push({ method, payload });
      return Response.json(method === 'sendMessage' ? { ok: true, result: { message_id: 902 } } : { ok: true, result: true });
    });
    const configured = { ...env, TELEGRAM_BOT_TOKEN: 'test-bot-token' };
    const raw = webhook(708, { text: '/post Exact supplied note\n\nKeep this wording.' });
    const accepted = await receiveTelegram(raw, configured);
    expect(accepted.status).toBe(200);

    const fetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      return handleProcessorRoute(request, configured, new URL(request.url).pathname);
    };
    const client = createHttpProcessorClient('https://reader.test', 'processor-secret', fetcher);
    const signal = new AbortController().signal;
    const lease = await client.claim(signal, ['capture']);
    expect(lease?.stage).toBe('capture');
    await createCaptureHandler(client, {
      fetchSource: async () => { throw new Error('the supplied post must not fetch the onward URL'); },
    })(lease!, signal);

    expect(botCalls.map(({ method }) => method)).toEqual(['sendMessage', 'editMessageText', 'editMessageText']);
    expect(botCalls.map(({ payload }) => payload.text)).toEqual([
      'Received — saved and queued.',
      'Processing — extracting your capture.',
      'Ready — readable in your library. AI cleanup, if enabled, may still be pending.',
    ]);
    expect(botCalls[0].payload.reply_parameters).toEqual({ message_id: 708, allow_sending_without_reply: true });
    expect(botCalls.slice(1).every(({ payload }) => payload.chat_id === 42 && payload.message_id === 902)).toBe(true);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM articles').first<{ n: number }>())?.n).toBe(1);
  });

  it('does not report a stale processor failure as a new status transition', async () => {
    const fetcher = telegramApi();
    const configured = { ...env, TELEGRAM_BOT_TOKEN: 'test-bot-token' };
    const accepted = await receiveTelegram(webhook(709), configured);
    const captureId = (await accepted.json() as { captureId: string }).captureId;
    const job = await env.DB.prepare("SELECT id FROM jobs WHERE capture_id = ? AND stage = 'capture'").bind(captureId).first<{ id: string }>();
    await env.DB.prepare(`UPDATE jobs SET status = 'processing', lease_token = 'current-lease-token-1234567890',
      lease_expires_at = '2026-12-01T00:00:00.000Z' WHERE id = ?`).bind(job!.id).run();
    const response = await handleProcessorRoute(new Request(`https://reader.test/api/processor/jobs/${job!.id}/fail`, {
      method: 'POST', headers: { authorization: 'Bearer processor-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ leaseToken: 'stale-lease-token-1234567890', errorCode: 'stale_failure' }),
    }), configured, `/api/processor/jobs/${job!.id}/fail`, new Date('2026-11-30T12:00:00Z'));
    expect(response.status).toBe(409);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
