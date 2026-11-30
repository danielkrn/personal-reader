import type { Env } from '../shared/contracts.ts';
import { createApp } from './index.ts';

const localHost = '127.0.0.1:8787';

export function localRequestAllowed(request: Request): boolean {
  try {
    const url = new URL(request.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.host !== localHost) return false;
    if (request.headers.get('host')?.toLowerCase() !== localHost) return false;
    const origin = request.headers.get('origin');
    return origin === null || new URL(origin).origin === `http://${localHost}`;
  } catch { return false; }
}

const app = createApp(async (request: Request) => {
  if (!localRequestAllowed(request)) return Response.json({ error: 'Local requests must use 127.0.0.1:8787' }, { status: 403 });
  return null;
});

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    // Machine routes and Telegram dispatch before the app-level authorizer, so the
    // local origin/host boundary must wrap every route here.
    if (!localRequestAllowed(request)) return Promise.resolve(Response.json({ error: 'Local requests must use 127.0.0.1:8787' }, { status: 403 }));
    return app.fetch(request, env);
  },
};
