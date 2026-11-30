import { describe, expect, it } from 'vitest';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobLease } from '../../src/shared/contracts.ts';
import { buildArticleInput, chunkArticle, type ReaderPolicy } from '../../src/processor/context.ts';
import { buildCodexExecArgs, preflightCodex } from '../../src/processor/codex.ts';
import { cleanupEval } from './cleanup-eval.ts';

const policy: ReaderPolicy = { version: 'reader-policy-v1', promptVersion: 'cleanup-v1', promptHash: 'prompt-hash', categories: ['Science'] };
const lease = (id: string, revisionId: string, inputHash: string): JobLease => ({ id, captureId: 'capture', articleId: id, revisionId, stage: 'cleanup', attempt: 1, leaseToken: 'a'.repeat(24), leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), inputHash });
const doc = (text: string) => ({ blocks: [{ id: 'p1', type: 'paragraph' as const, text }] });

describe('cleanup context contract', () => {
  it('assembles only this article and excludes another article canary', () => {
    const a = buildArticleInput(lease('A', 'rA', 'hashA'), doc('CANARY-A-UNIQUE'), policy, { title: 'A', sourceUrl: 'https://example.test/a' });
    const b = buildArticleInput(lease('B', 'rB', 'hashB'), doc('B article body'), policy, { title: 'B', sourceUrl: 'https://example.test/b' });
    expect(JSON.stringify(a)).toContain('CANARY-A-UNIQUE');
    expect(JSON.stringify(b)).not.toContain('CANARY-A-UNIQUE');
    expect(b.document.blocks).toEqual(doc('B article body').blocks);
  });

  it('rejects non-cleanup, missing, or wrong-revision/hash leases', () => {
    expect(() => buildArticleInput({ ...lease('A', 'rA', 'hashA'), stage: 'fact_check' }, doc('x'), policy)).toThrow('invalid_cleanup_lease');
    expect(() => buildArticleInput(lease('A', '', 'hashA'), doc('x'), policy)).toThrow('invalid_cleanup_lease');
    expect(() => buildArticleInput(lease('A', 'rA', ''), doc('x'), policy)).toThrow('invalid_cleanup_lease');
  });

  it('keeps exact immutable block text and binds retries to a stable packet hash', () => {
    const job = lease('A', 'rA', 'source-hash');
    const first = buildArticleInput(job, doc('Exact words.\nTypos stay.'), policy, { title: 'Title' });
    const retry = buildArticleInput({ ...job, attempt: 2, leaseToken: 'b'.repeat(24) }, doc('Exact words.\nTypos stay.'), policy, { title: 'Title' });
    expect(retry.packetHash).toBe(first.packetHash);
    expect(retry.document).toEqual(first.document);
  });

  it('uses a fresh ephemeral exec invocation and never a resume/fork/last argument', () => {
    const input = buildArticleInput(lease('A', 'rA', 'hashA'), doc('article'), { ...policy, model: 'owner-selected-model' });
    const args = buildCodexExecArgs(input, '/tmp/schema.json', '/tmp/job-dir');
    expect(args.slice(0, 2)).toEqual(['--no-daemon', 'exec']);
    expect(args).toContain('--ephemeral');
    expect(args).toContain('--ignore-user-config');
    expect(args).not.toContain('resume');
    expect(args).not.toContain('fork');
    expect(args).not.toContain('--last');
  });

  it('keeps Codex closed when the feature probe shows unrelated enabled tools and no complete manifest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reader-codex-preflight-test-'));
    try {
      const fake = join(dir, 'fake-codex');
      const source = `#!${process.execPath}\nconst args=process.argv.slice(2); if(args[0]==='--version') console.log('codex-cli 0.171.0'); else if(args[0]==='exec') console.log('--ephemeral --ignore-user-config --sandbox --model --output-schema'); else if(args[0]==='features'&&args[1]==='list') console.log('apps stable true\\nshell_tool stable true\\nmemories stable true\\n'); else process.exit(2);\n`;
      await writeFile(fake, source, { mode: 0o700 });
      await chmod(fake, 0o700);
      const result = await preflightCodex({ executable: fake, readerHome: join(dir, 'dedicated-reader-home') });
      expect(result.ready).toBe(false);
      expect(result.reason).toBe('tool_surface_unverified;exec_context_equivalence_unverified');
      expect(result.checks?.find((check) => check.requirement === 'tool_surface')).toMatchObject({ status: 'unverified' });
      expect(result.checks?.find((check) => check.requirement === 'exec_context_equivalence')).toMatchObject({ status: 'unverified' });
      expect(result.checks?.find((check) => check.requirement === 'tool_surface')?.evidence).toContain('apps, shell_tool, memories');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('splits only at deterministic block boundaries and keeps stable IDs', () => {
    const chunks = chunkArticle({ blocks: [1, 2, 3].map((n) => ({ id: `p${n}`, type: 'paragraph' as const, text: `text ${n}` })) }, 8);
    expect(chunks.map((chunk) => chunk.assignedBlocks.map((block) => block.id))).toEqual([['p1'], ['p2'], ['p3']]);
  });

  it('ships at least 20 synthetic captures for a deterministic offline evaluation harness', () => {
    expect(cleanupEval).toHaveLength(20);
    expect(new Set(cleanupEval.map((capture) => capture.id)).size).toBe(20);
    expect(cleanupEval.some((capture) => capture.label.includes('story'))).toBe(true);
    expect(cleanupEval.some((capture) => capture.label.includes('promotion'))).toBe(true);
  });
});
