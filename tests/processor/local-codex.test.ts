import { afterEach, describe, expect, it } from 'vitest';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareLocalCodexHome, sanitizedProxyEnvironment } from '../../scripts/local-codex.mjs';

const roots: string[] = [];
async function fixture() { const root = await mkdtemp(join(tmpdir(), 'reader-local-codex-')); roots.push(root); return root; }
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

describe('local Codex auth profile', () => {
  it('passes only safe proxy origins and bypass hosts to the processor', () => {
    expect(sanitizedProxyEnvironment({ HTTPS_PROXY: 'http://user:secret@proxy.example:8080/path?token=x', HTTP_PROXY: 'bad value', NO_PROXY: '127.0.0.1,localhost', OPENAI_API_KEY: 'never-copy' })).toEqual({ HTTPS_PROXY: 'http://proxy.example:8080', NO_PROXY: '127.0.0.1,localhost' });
  });

  it('copies only the existing auth cache into a private reader home', async () => {
    const root = await fixture(), source = join(root, 'personal'), reader = join(root, 'reader');
    await mkdir(source); await writeFile(join(source, 'auth.json'), '{"synthetic":"not-a-real-credential"}', { mode: 0o600 });
    await writeFile(join(source, 'AGENTS.md'), 'personal instruction canary'); await writeFile(join(source, 'config.toml'), 'personal config');
    const result = await prepareLocalCodexHome(source, reader);
    expect(result.ready).toBe(true);
    expect(await readFile(join(reader, 'auth.json'), 'utf8')).toBe('{"synthetic":"not-a-real-credential"}');
    expect((await lstat(reader)).mode & 0o777).toBe(0o700);
    expect((await lstat(join(reader, 'auth.json'))).mode & 0o777).toBe(0o600);
    await expect(readFile(join(reader, 'AGENTS.md'))).rejects.toThrow();
    await expect(readFile(join(reader, 'config.toml'))).rejects.toThrow();
  });

  it('keeps a refreshed reader auth cache on later starts', async () => {
    const root = await fixture(), source = join(root, 'custom-codex-home'), reader = join(root, 'reader');
    await mkdir(source); await mkdir(reader);
    await writeFile(join(source, 'auth.json'), 'initial'); await writeFile(join(reader, 'auth.json'), 'refreshed');
    await chmod(join(reader, 'auth.json'), 0o644);
    const result = await prepareLocalCodexHome(source, reader);
    expect(result.ready).toBe(true);
    expect(await readFile(join(reader, 'auth.json'), 'utf8')).toBe('refreshed');
    expect((await lstat(join(reader, 'auth.json'))).mode & 0o777).toBe(0o600);
  });

  it('uses the supplied CODEX_HOME source, refuses symlinks and contaminated reader instructions', async () => {
    const root = await fixture(), source = join(root, 'override-home'), reader = join(root, 'reader');
    await mkdir(source); await writeFile(join(source, 'auth.json'), 'synthetic');
    const result = await prepareLocalCodexHome(source, reader);
    expect(result.ready).toBe(true);
    const contaminated = join(root, 'contaminated'); await mkdir(contaminated); await writeFile(join(contaminated, 'AGENTS.override.md'), 'canary');
    expect(await prepareLocalCodexHome(source, contaminated)).toMatchObject({ ready: false, reason: 'reader_home_contains_context_files' });
    const linkHome = join(root, 'link-home'); await symlink(reader, linkHome, 'dir');
    expect(await prepareLocalCodexHome(source, linkHome)).toMatchObject({ ready: false, reason: 'reader_home_not_private_directory' });
  });

  it('leaves Codex unconfigured when no file based login cache exists', async () => {
    const root = await fixture(), source = join(root, 'empty'), reader = join(root, 'reader'); await mkdir(source);
    expect(await prepareLocalCodexHome(source, reader)).toMatchObject({ ready: false, reason: 'existing_file_based_login_unavailable' });
  });
});
