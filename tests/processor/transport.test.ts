import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { describe, expect, it } from 'vitest';
import { FetchError, nodeRequest } from '../../src/processor/fetch.ts';

const loopback = { address: '127.0.0.1', family: 4 as const };

function fakeRequest(options: RequestOptions, response?: { statusCode: number; headers: Record<string, string>; body?: string }) {
  let callbackResponse: ((response: IncomingMessage) => void) | undefined;
  let lookupResult: unknown;
  let destroyed: Error | undefined;
  const request = new EventEmitter() as EventEmitter & { end(): void; destroy(error?: Error): void };
  request.end = () => {
    if (!response) return;
    const message = new EventEmitter() as EventEmitter & { statusCode: number; headers: Record<string, string>; destroy?: () => void };
    message.statusCode = response.statusCode;
    message.headers = response.headers;
    callbackResponse?.(message as IncomingMessage);
    if (response.body) message.emit('data', new TextEncoder().encode(response.body));
    message.emit('end');
  };
  request.destroy = (error?: Error) => { destroyed = error; if (error) request.emit('error', error); else request.emit('close'); return request; };
  const invokeLookup = options.lookup as ((hostname: string, options: { all: boolean }, callback: (error: Error | null, result: unknown) => void) => void) | undefined;
  if (!invokeLookup) throw new Error('Expected a pinned lookup callback');
  invokeLookup('example.test', { all: true }, (error, result) => { if (error) throw error; lookupResult = result; });
  return {
    request,
    lookupResult: () => lookupResult,
    destroyed: () => destroyed,
    requester: (_url: URL, _options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      callbackResponse = callback;
      return request as unknown as ClientRequest;
    },
  };
}

describe('Node HTTP request wrapper', () => {
  it('honors Node’s all-address lookup callback shape and returns the response', async () => {
    let fake!: ReturnType<typeof fakeRequest>;
    const result = await nodeRequest(new URL('http://example.test/'), loopback, 1024, undefined, Date.now() + 1_000,
      (_url, options, callback) => { fake = fakeRequest(options, { statusCode: 200, headers: { 'content-type': 'text/plain' }, body: 'transport works' }); return fake.requester(_url, options, callback); });
    expect(fake.lookupResult()).toEqual([{ address: loopback.address, family: loopback.family }]);
    expect(new TextDecoder().decode(result.bytes)).toBe('transport works');
  });

  it('destroys the request at an elapsed deadline despite a live response', async () => {
    let fake!: ReturnType<typeof fakeRequest>;
    const started = Date.now();
    const pending = nodeRequest(new URL('http://example.test/'), loopback, 1024, undefined, started + 40,
      (_url, options, callback) => { fake = fakeRequest(options); return fake.requester(_url, options, callback); });
    await expect(pending).rejects.toMatchObject({ code: 'request_timeout' });
    expect(fake.destroyed()).toMatchObject({ code: 'request_timeout' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('destroys an active request when its job signal aborts', async () => {
    const controller = new AbortController();
    let fake!: ReturnType<typeof fakeRequest>;
    const pending = nodeRequest(new URL('http://example.test/'), loopback, 1024, controller.signal, Date.now() + 2_000,
      (_url, options, callback) => { fake = fakeRequest(options); return fake.requester(_url, options, callback); });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(FetchError);
    await expect(pending).rejects.toMatchObject({ code: 'request_aborted' });
    expect(fake.destroyed()).toMatchObject({ code: 'request_aborted' });
  });
});
