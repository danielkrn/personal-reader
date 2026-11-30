import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/api';
import { authorizedRequest, testEnv } from './helpers';

describe('private access boundary', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('denies anonymous API reads when Access is not configured', async () => {
    const response = await app.fetch(new Request('https://reader.test/api/articles'), testEnv({ access: false }));
    expect(response.status).toBe(503);
  });

  it('does not treat arbitrary identity headers as authentication', async () => {
    const response = await app.fetch(new Request('https://reader.test/api/articles', {
      headers: { 'cf-access-authenticated-user-email': 'owner@example.test', 'x-user-email': 'owner@example.test' },
    }), testEnv({ access: false }));
    expect(response.status).toBe(503);
  });

  it('rejects a missing or invalid signed assertion even when config exists', async () => {
    const env = testEnv({ access: true });
    expect((await app.fetch(new Request('https://reader.test/api/articles'), env)).status).toBe(401);
    expect((await app.fetch(new Request('https://reader.test/api/articles', { headers: { 'cf-access-jwt-assertion': 'not.a.jwt' } }), env)).status).toBe(401);
  });

  it('rejects structurally valid assertions with a bad signature, wrong owner, wrong audience, or expired token', async () => {
    const env = testEnv({ access: true });
    const url = 'https://reader.test/api/articles';
    const invalid = [
      authorizedRequest(url, {}, {}, true),
      authorizedRequest(url, {}, { email: 'other@example.test' }),
      authorizedRequest(url, {}, { aud: 'another-app' }),
      authorizedRequest(url, {}, { exp: Math.floor(Date.now() / 1000) - 10 }),
    ];
    for (const request of invalid) expect((await app.fetch(request, env)).status).toBe(401);
  });

  it('protects UI assets with the same fail-closed Access gate', async () => {
    const env = testEnv({ access: true });
    const fetchAsset = vi.spyOn(env.ASSETS, 'fetch');
    expect((await app.fetch(new Request('https://reader.test/'), env)).status).toBe(401);
    expect(fetchAsset).not.toHaveBeenCalled();
    expect((await app.fetch(new Request('https://reader.test/', { headers: { 'cf-access-authenticated-user-email': 'owner@example.test' } }), testEnv({ access: false }))).status).toBe(503);
  });
});
