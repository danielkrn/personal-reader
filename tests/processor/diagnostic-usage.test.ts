import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArticleInput, type ReaderPolicy } from '../../src/processor/context.ts';
import { invokeFresh, parseCodexFinalMessage, parseCodexUsageEvent, runCleanup } from '../../src/processor/codex.ts';
import type { JobLease } from '../../src/shared/contracts.ts';

const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const policy: ReaderPolicy = { version: 'reader-policy-v1', promptVersion: 'cleanup-v1', promptHash: 'prompt-hash', categories: ['Science'] };
const lease: JobLease = { id: 'job-1', captureId: 'capture-1', articleId: 'article-1', revisionId: 'revision-1', stage: 'cleanup', attempt: 1,
  leaseToken: 'a'.repeat(24), leaseExpiresAt: new Date(Date.now()+60_000).toISOString(), inputHash: 'input-hash' };

describe('Codex usage event accounting', () => {
  it('uses only turn.completed usage and records it before malformed final output fails validation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reader-fake-codex-')); roots.push(root);
    const fakeCodexPath = join(root, 'fake-codex');
    const home = join(root, 'reader-home'); await mkdir(home);
    const fake = `#!${process.execPath}\nimport {writeFileSync} from 'node:fs';\nconst args=process.argv.slice(2);\nconst path=args[args.indexOf('--output-last-message')+1];\nwriteFileSync(path,'{broken');\nprocess.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:12}})+'\\n');\nprocess.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:7570,cached_input_tokens:0,cache_write_input_tokens:0,output_tokens:48,reasoning_output_tokens:18}})+'\\n');\n`;
    await writeFile(fakeCodexPath, fake, { mode: 0o700 }); await chmod(fakeCodexPath, 0o700);
    vi.stubEnv('READER_CODEX_PATH', fakeCodexPath); vi.stubEnv('READER_CODEX_HOME', home); vi.stubEnv('READER_CLEANUP_MODEL', 'gpt-6-luna');
    const input = buildArticleInput(lease, { blocks: [{ id: 'p1', type: 'paragraph', text: 'synthetic input' }] }, policy);
    const onUsage = vi.fn();
    const raw = await invokeFresh({ ...input, model: 'gpt-6-luna' }, 'synthetic prompt', undefined, onUsage);
    expect(raw.usage).toEqual({ inputTokens: 7570, cachedInputTokens: 0, outputTokens: 48, status: 'reported' });
    expect(() => parseCodexFinalMessage(raw.output)).toThrow('analysis_invalid_json');
    expect(onUsage).toHaveBeenCalledOnce();
    expect(onUsage).toHaveBeenCalledWith(raw.usage);
  });

  it('uses only turn.completed usage events and marks omitted counters partial', () => {
    const stream = [
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{broken' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 7570, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 48, reasoning_output_tokens: 18 } }),
    ];
    const usage = stream.map(parseCodexUsageEvent).find((event) => event !== null);
    expect(usage).toEqual({ inputTokens: 7570, cachedInputTokens: 0, outputTokens: 48, status: 'reported' });
    expect(parseCodexUsageEvent(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12 } })))
      .toEqual({ inputTokens: 12, status: 'partial' });
    expect(parseCodexUsageEvent(JSON.stringify({ type: 'item.completed', usage: { input_tokens: 12 } }))).toBeNull();
    expect(parseCodexUsageEvent(JSON.stringify({ type: 'turn.completed', usage: {} }))).toBeNull();
  });
  it('reports the final usage once before rejecting a failed Codex process', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reader-failed-codex-')); roots.push(root);
    const executable = join(root, 'codex'); const home = join(root, 'home'); await mkdir(home);
    await writeFile(executable, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:2}})+'\\n');\nprocess.stdout.write(JSON.stringify({type:'turn.completed',usage:{input_tokens:20,output_tokens:4,cached_input_tokens:1}}));\nprocess.exitCode=1;\n`, { mode: 0o700 });
    vi.stubEnv('READER_CODEX_PATH', executable); vi.stubEnv('READER_CODEX_HOME', home);
    const input = buildArticleInput(lease, { blocks: [{ id: 'p1', type: 'paragraph', text: 'synthetic' }] }, policy);
    const onUsage = vi.fn();
    await expect(invokeFresh({ ...input, model: 'selected' }, 'prompt', undefined, onUsage)).rejects.toThrow('codex_exec_failed:1');
    expect(onUsage).toHaveBeenCalledOnce();
    expect(onUsage).toHaveBeenCalledWith({ inputTokens: 20, outputTokens: 4, cachedInputTokens: 1, status: 'reported' });
  });

  it('records Responses usage before invalid model JSON fails the actual cleanup run', async () => {
    vi.stubEnv('READER_CLEANUP_BACKEND', 'responses'); vi.stubEnv('OPENAI_API_KEY', 'synthetic'); vi.stubEnv('READER_CLEANUP_MODEL', 'selected');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'completed', usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 30 } }, output: [{ type: 'message', content: [{ type: 'output_text', text: '{broken' }] }] })));
    const input = buildArticleInput(lease, { blocks: [{ id: 'p1', type: 'paragraph', text: 'synthetic' }] }, { ...policy, promptHash: 'ca1efb384b21297266d925377a9fcbfd8283a76ba3b555d215e1f3f8e7df6389' });
    const notice = vi.fn();
    await expect(runCleanup(input, lease, undefined, notice)).rejects.toThrow('analysis_invalid_json');
    expect(notice.mock.calls.filter(([event]) => event.kind === 'model_usage')).toEqual([[expect.objectContaining({ usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 30, status: 'reported' } })]]);
    expect(notice.mock.calls.at(-1)?.[0].kind).toBe('model_run_failed');
  });

  it('retains the first Responses chunk usage as partial when the second request fails', async () => {
    vi.stubEnv('READER_CLEANUP_BACKEND', 'responses'); vi.stubEnv('OPENAI_API_KEY', 'synthetic'); vi.stubEnv('READER_CLEANUP_MODEL', 'selected');
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ status: 'completed', usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 30 } }, output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ decisions: [], assessments: [], categorySuggestions: [], topicSuggestions: [] }) }] }] })).mockRejectedValueOnce(new Error('network failure'));
    vi.stubGlobal('fetch', fetcher);
    const input = buildArticleInput(lease, { blocks: [{ id: 'p1', type: 'paragraph', text: 'a'.repeat(25000) }, { id: 'p2', type: 'paragraph', text: 'b'.repeat(25000) }] }, { ...policy, promptHash: 'ca1efb384b21297266d925377a9fcbfd8283a76ba3b555d215e1f3f8e7df6389' });
    const notice = vi.fn();
    await expect(runCleanup(input, lease, undefined, notice)).rejects.toThrow('network failure');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(notice.mock.calls.filter(([event]) => event.kind === 'model_usage')).toEqual([[expect.objectContaining({ usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 30, status: 'partial' } })]]);
  });

});
