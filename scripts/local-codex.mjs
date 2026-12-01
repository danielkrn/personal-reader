import { constants as fsConstants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export function sanitizedProxyEnvironment(source = process.env) {
  const result = {};
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
    const raw = source[key];
    if (!raw) continue;
    try {
      const url = new URL(raw.includes('://') ? raw : `http://${raw}`);
      if (!['http:', 'https:'].includes(url.protocol)) continue;
      url.username = ''; url.password = ''; url.pathname = ''; url.search = ''; url.hash = '';
      result[key] = url.origin;
    } catch { /* Do not forward malformed proxy values. */ }
  }
  for (const key of ['NO_PROXY', 'no_proxy']) if (source[key]) result[key] = source[key];
  return result;
}

/** Prepare a private Codex home containing only the existing file based login cache. */
export async function prepareLocalCodexHome(sourceHome, readerHome) {
  const source = resolve(sourceHome);
  const target = resolve(readerHome);
  try {
    await mkdir(target, { recursive: true, mode: 0o700 });
    const targetStat = await lstat(target);
    if (!targetStat.isDirectory() || targetStat.isSymbolicLink()) return { ready: false, reason: 'reader_home_not_private_directory' };
    const entries = await readdir(target);
    if (entries.some((entry) => /^(AGENTS\.md|AGENTS\.override\.md|config\.toml|rules)$/i.test(entry))) return { ready: false, reason: 'reader_home_contains_context_files' };

    const authPath = join(target, 'auth.json');
    const existing = await lstat(authPath).catch(() => null);
    if (existing && (!existing.isFile() || existing.isSymbolicLink())) return { ready: false, reason: 'reader_auth_cache_not_regular_file' };
    if (!existing) {
      const sourceAuth = join(source, 'auth.json');
      const sourceStat = await lstat(sourceAuth).catch(() => null);
      if (!sourceStat?.isFile() || sourceStat.isSymbolicLink()) return { ready: false, reason: 'existing_file_based_login_unavailable' };
      await copyFile(sourceAuth, authPath, fsConstants.COPYFILE_EXCL);
    }
    await chmod(target, 0o700);
    await chmod(authPath, 0o600);
    return { ready: true, home: target };
  } catch {
    return { ready: false, reason: 'reader_home_setup_failed' };
  }
}
