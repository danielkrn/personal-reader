export type ReaderRoute = { kind: 'library' } | { kind: 'article'; id: string } | { kind: 'invalid' };

export function articlePath(id: string): string {
  return `/articles/${encodeURIComponent(id)}`;
}

export function parseReaderRoute(pathname: string): ReaderRoute {
  if (pathname === '/' || pathname === '/index.html') return { kind: 'library' };
  const match = pathname.match(/^\/articles\/([^/]+)$/);
  if (!match) return { kind: 'invalid' };
  try {
    const id = decodeURIComponent(match[1]);
    return /^[A-Za-z0-9_-]+$/.test(id) ? { kind: 'article', id } : { kind: 'invalid' };
  } catch {
    return { kind: 'invalid' };
  }
}
