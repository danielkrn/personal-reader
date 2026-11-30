import type { Env } from '../shared/contracts.ts';

type JwtClaims = { iss?: string; aud?: string | string[]; exp?: number; nbf?: number; email?: string };
type Jwk = JsonWebKey & { kid?: string; alg?: string; use?: string };
type Jwks = { keys: Jwk[] };
const cache = new Map<string, { expires: number; keys: Jwk[] }>();

function decodePart(part: string): Uint8Array {
  const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '='));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function getKeys(issuer: string): Promise<Jwk[]> {
  const cached = cache.get(issuer);
  if (cached && cached.expires > Date.now()) return cached.keys;
  const response = await fetch(`${issuer}/cdn-cgi/access/certs`, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error('Access signing keys unavailable');
  const body = await response.json() as Jwks;
  if (!Array.isArray(body.keys)) throw new Error('Invalid Access signing keys');
  cache.set(issuer, { keys: body.keys, expires: Date.now() + 5 * 60_000 });
  return body.keys;
}

export async function validateAccessAssertion(request: Request, env: Env): Promise<boolean> {
  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim().toLowerCase();
  const audience = env.ACCESS_AUD?.trim();
  const allowedEmail = env.ACCESS_ALLOWED_EMAIL?.trim().toLowerCase();
  if (!teamDomain || !audience || !allowedEmail || !/^[a-z0-9][a-z0-9.-]*\.cloudflareaccess\.com$/.test(teamDomain)) return false;
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) return false;
  const segments = token.split('.');
  if (segments.length !== 3) return false;
  try {
    const header = JSON.parse(new TextDecoder().decode(decodePart(segments[0]))) as { alg?: string; kid?: string };
    const claims = JSON.parse(new TextDecoder().decode(decodePart(segments[1]))) as JwtClaims;
    const issuer = `https://${teamDomain}`;
    if (header.alg !== 'RS256' || !header.kid || claims.iss !== issuer) return false;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const now = Math.floor(Date.now() / 1000);
    if (!aud.includes(audience) || claims.email?.toLowerCase() !== allowedEmail || !Number.isFinite(claims.exp) || (claims.exp as number) <= now || (claims.nbf !== undefined && claims.nbf > now)) return false;
    const jwk = (await getKeys(issuer)).find((key) => key.kid === header.kid && (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig'));
    if (!jwk) return false;
    const publicKey = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const signatureBytes = decodePart(segments[2]);
    const signature = new ArrayBuffer(signatureBytes.byteLength);
    new Uint8Array(signature).set(signatureBytes);
    const data = new TextEncoder().encode(`${segments[0]}.${segments[1]}`);
    return crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, signature, data);
  } catch {
    return false;
  }
}

export async function accessResponse(request: Request, env: Env): Promise<Response | null> {
  if (!env.ACCESS_TEAM_DOMAIN?.trim() || !env.ACCESS_AUD?.trim() || !env.ACCESS_ALLOWED_EMAIL?.trim()) return Response.json({ error: 'Private access is not configured' }, { status: 503 });
  if (!await validateAccessAssertion(request, env)) return Response.json({ error: 'Authentication required' }, { status: 401 });
  return null;
}
