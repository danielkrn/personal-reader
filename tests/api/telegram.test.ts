import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { receiveTelegram } from '../../src/api/telegram.ts';
import { baseEnv } from './sqlite-d1.ts';

describe('Telegram capture', () => {
  let env: ReturnType<typeof baseEnv>;
  beforeEach(() => { env = baseEnv(); });
  afterEach(() => env.DB.close());
  const send = (updateId: number, fromId = 42) => receiveTelegram(new Request('https://reader.test/api/telegram', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
    body: JSON.stringify({ update_id: updateId, message: { message_id: 9, from: { id: fromId }, chat: { id: fromId, type: 'private' }, text: 'Read this https://example.test/story?q=1' } }),
  }), env, new Date('2026-11-30T00:00:00.000Z'));

  it('persists one capture and one job for repeated delivery, retaining the submitted URL', async () => {
    const first = await send(123);
    const second = await send(123);
    expect(first.status).toBe(200);
    expect((await first.json() as { duplicate: boolean }).duplicate).toBe(false);
    expect((await second.json() as { duplicate: boolean }).duplicate).toBe(true);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM captures').first<{ n: number }>())?.n).toBe(1);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM jobs').first<{ n: number }>())?.n).toBe(1);
    expect((await env.DB.prepare('SELECT submitted_url FROM captures').first<{ submitted_url: string }>() )?.submitted_url).toBe('https://example.test/story?q=1');
  });

  it('rejects a wrong secret or sender without persisting anything', async () => {
    const badSecret = new Request('https://reader.test/api/telegram', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'wrong' }, body: '{}' });
    expect((await receiveTelegram(badSecret, env)).status).toBe(401);
    expect((await send(124, 99)).status).toBe(403);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM captures').first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM jobs').first<{ n: number }>())?.n).toBe(0);
  });

  it('keeps forwarded post text and captured media references', async () => {
    const request = new Request('https://reader.test/api/telegram', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
      body: JSON.stringify({ update_id: 222, message: { message_id: 10, from: { id: 42 }, text: 'Forwarded words', photo: [{ file_id: 'small', file_unique_id: 's' }, { file_id: 'large', file_unique_id: 'l' }] } }) });
    expect((await receiveTelegram(request, env)).status).toBe(200);
    const row = await env.DB.prepare('SELECT submitted_url, forwarded_text, media_json FROM captures').first<{ submitted_url: string | null; forwarded_text: string; media_json: string }>();
    expect(row?.submitted_url).toBeNull();
    expect(row?.forwarded_text).toBe('Forwarded words');
    expect(JSON.parse(row!.media_json)).toEqual([{ fileId: 'large', fileUniqueId: 'l', kind: 'photo', mimeType: null }]);
  });

  it('stores the full Telegram update and extracts text_link URLs from message and caption entities', async () => {
    const rawUpdate = JSON.stringify({ update_id: 333, channel_post: { message_id: 12, chat: { id: 42 }, date: 123, text: 'Read the paper', entities: [{ type: 'text_link', offset: 10, length: 5, url: 'https://example.test/paper?x=1' }], forward_origin: { type: 'channel', date: 120, chat: { id: -8, title: 'Source Channel' }, message_id: 4 }, author_signature: 'Alex' } });
    const request = new Request('https://reader.test/api/telegram', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
      body: rawUpdate });
    expect((await receiveTelegram(request, env)).status).toBe(200);
    const row = await env.DB.prepare('SELECT submitted_url, raw_update_json FROM captures').first<{ submitted_url: string; raw_update_json: string }>();
    expect(row?.submitted_url).toBe('https://example.test/paper?x=1');
    expect(row?.raw_update_json).toBe(rawUpdate);
    const raw = JSON.parse(row!.raw_update_json);
    expect(raw.channel_post.entities[0].type).toBe('text_link');
    expect(raw.channel_post.forward_origin.chat.title).toBe('Source Channel');
    expect(raw.channel_post.author_signature).toBe('Alex');
    expect(raw.channel_post.date).toBe(123);
  });

  it('extracts links embedded in captions', async () => {
    const request = new Request('https://reader.test/api/telegram', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
      body: JSON.stringify({ update_id: 334, message: { message_id: 13, from: { id: 42 }, caption: 'A story', caption_entities: [{ type: 'text_link', offset: 0, length: 8, url: 'https://example.test/caption' }] } }) });
    expect((await receiveTelegram(request, env)).status).toBe(200);
    expect((await env.DB.prepare('SELECT submitted_url FROM captures').first<{ submitted_url: string }>())?.submitted_url).toBe('https://example.test/caption');
  });
});
