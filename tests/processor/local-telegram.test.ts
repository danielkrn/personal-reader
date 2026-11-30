import { afterEach, describe, expect, it, vi } from 'vitest';
import { forwardUpdate, processUpdateBatch, telegramApi } from '../../scripts/local-telegram.mjs';

const update = { update_id: 7, message: { message_id: 22, text: 'exact\n forwarded text 😀', from: { id: 12345 }, chat: { id: 12345, type: 'private' } } };

describe('optional local Telegram polling bridge', () => {
  afterEach(() => vi.restoreAllMocks());

  it('forwards the original update object unchanged and advances offset after durable intake', async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.body).toBe(JSON.stringify(update));
      return Response.json({ ok: true, captureId: 'capture-1' });
    });
    const saveOffset = vi.fn(async () => undefined);
    await forwardUpdate({ update, token: 'secret-token', secret: 'webhook-secret', allowedSenderIds: ['12345'], fetchImpl: fetch, saveOffset, workerUrl: 'http://127.0.0.1:8787' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(saveOffset).toHaveBeenCalledWith(8);
  });

  it('does not send a disallowed sender to local intake and durably skips it', async () => {
    const fetch = vi.fn();
    const saveOffset = vi.fn(async () => undefined);
    const result = await forwardUpdate({ update, token: 'secret-token', secret: 'webhook-secret', allowedSenderIds: ['999'], fetchImpl: fetch, saveOffset, workerUrl: 'http://127.0.0.1:8787' });
    expect(result).toBe('disallowed');
    expect(fetch).not.toHaveBeenCalled();
    expect(saveOffset).toHaveBeenCalledWith(8);
    const invalidSaveOffset = vi.fn(async () => undefined);
    await expect(forwardUpdate({ update: { update_id: 9, message: { message_id: 1, text: 'missing sender' } }, token: 't', secret: 's', allowedSenderIds: ['12345'], fetchImpl: fetch, saveOffset: invalidSaveOffset, workerUrl: 'http://127.0.0.1:8787' })).rejects.toThrow('no verifiable sender');
    expect(invalidSaveOffset).not.toHaveBeenCalled();
  });

  it('does not advance offset when local intake is unavailable or rejects an allowed update', async () => {
    const saveOffset = vi.fn(async () => undefined);
    await expect(forwardUpdate({ update, token: 'secret-token', secret: 'webhook-secret', allowedSenderIds: ['12345'], fetchImpl: async () => new Response('no', { status: 503 }), saveOffset, workerUrl: 'http://127.0.0.1:8787' })).rejects.toThrow('Local intake returned HTTP 503');
    expect(saveOffset).not.toHaveBeenCalled();
    await expect(forwardUpdate({ update, token: 'secret-token', secret: 'webhook-secret', allowedSenderIds: ['12345'], fetchImpl: async () => new Response('denied', { status: 403 }), saveOffset, workerUrl: 'http://127.0.0.1:8787' })).rejects.toThrow('Local intake returned HTTP 403');
    await expect(forwardUpdate({ update, token: 'secret-token', secret: 'webhook-secret', allowedSenderIds: ['12345'], fetchImpl: async () => Response.json({ html: true }), saveOffset, workerUrl: 'http://127.0.0.1:8787' })).rejects.toThrow('did not confirm a durable capture');
    expect(saveOffset).not.toHaveBeenCalled();
  });

  it('serially stops at the failed update so later offsets cannot acknowledge it', async () => {
    const saves: number[] = [];
    await expect(processUpdateBatch({ updates: [update, { ...update, update_id: 8 }], token: 't', secret: 's', allowedSenderIds: ['12345'], fetchImpl: async () => new Response('fail', { status: 503 }), saveOffset: async (offset: number) => { saves.push(offset); }, workerUrl: 'http://127.0.0.1:8787' })).rejects.toThrow();
    expect(saves).toEqual([]);
  });

  it('forwards older queued owner content while skipping only the verified pairing update', async () => {
    const saved: number[] = [];
    const pairing = { update_id: 7, message: { message_id: 23, text: '/start private-nonce', from: { id: 12345 }, chat: { id: 12345, type: 'private' } } };
    const accepted = { ...update, update_id: 5 };
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.body).toBe(JSON.stringify(accepted));
      return Response.json({ ok: true, captureId: 'old-capture' });
    });
    await processUpdateBatch({ updates: [accepted, pairing], token: 't', secret: 's', allowedSenderIds: ['12345'], pairingUpdateId: 7, fetchImpl: fetch, saveOffset: async (offset: number) => { saved.push(offset); }, workerUrl: 'http://127.0.0.1:8787' });
    expect(fetch).toHaveBeenCalledOnce();
    expect(saved).toEqual([6, 8]);
  });

  it('uses generic Telegram API errors without exposing token or API response text', async () => {
    const token = '123456:SECRET_TOKEN_VALUE';
    await expect(telegramApi(token, 'getMe', {}, async () => Response.json({ ok: false, description: `bad ${token}` }, { status: 401 }))).rejects.toThrow('Telegram API request failed (HTTP 401)');
    const error = await telegramApi(token, 'getMe', {}, async () => { throw new Error(`network ${token}`); }).catch((value) => value as Error);
    expect(error.message).toBe('Telegram API request failed');
    expect(error.message).not.toContain(token);
  });
});
