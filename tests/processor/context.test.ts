import { describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobLease } from '../../src/shared/contracts.ts';
import type { ArticleDocument } from '../../src/shared/document.ts';
import { buildArticleInput, chunkArticle, type ReaderPolicy } from '../../src/processor/context.ts';
import { buildCodexExecArgs, preflightCodex } from '../../src/processor/codex.ts';
import { cleanupEval } from './cleanup-eval.ts';

const policy: ReaderPolicy = { version: 'reader-policy-v1', promptVersion: 'cleanup-v1', promptHash: 'prompt-hash', categories: ['Science'] };
const lease = (id: string, revisionId: string, inputHash: string): JobLease => ({ id, captureId: 'capture', articleId: id, revisionId, stage: 'cleanup', attempt: 1, leaseToken: 'a'.repeat(24), leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), inputHash });
const doc = (text: string) => ({ blocks: [{ id: 'p1', type: 'paragraph' as const, text }] });

type PreflightScenario = { loginStdout?: string; loginStderr?: string; contaminatedProfile?: boolean; permission?: 'extra-write' | 'extra-root' | 'special-read'; externalNamespace?: boolean; nestedExternalTool?: boolean };

async function runFakePreflight(scenario: PreflightScenario = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'reader-codex-preflight-test-'));
  try {
    const readerHome = join(dir, 'dedicated-reader-home');
    await mkdir(readerHome);
    await chmod(readerHome, 0o700);
    await writeFile(join(readerHome, 'auth.json'), '{"fake":"synthetic-only"}', { mode: 0o600 });
    if (scenario.contaminatedProfile) await writeFile(join(readerHome, 'AGENTS.override.md'), 'synthetic project instructions');
    const fake = join(dir, 'fake-codex');
    const encodedScenario = JSON.stringify(scenario);
    const source = `#!${process.execPath}
const args=process.argv.slice(2), scenario=${encodedScenario};
if(args[0]==='--version') console.log('codex-cli synthetic');
else if(args[0]==='login'&&args[1]==='status') { process.stdout.write(scenario.loginStdout??'Logged in using ChatGPT\\n'); process.stderr.write(scenario.loginStderr??''); }
else if(args.includes('prompt-input')) {
 const dir=args[args.indexOf('--cd')+1];
 let entries='<entry access="read"><path>'+dir+'</path></entry>';
 if(scenario.permission==='extra-write') entries+='<entry access="write"><path>'+dir+'</path></entry>';
 if(scenario.permission==='special-read') entries+='<entry access="read"><special>:root</special></entry>';
 let roots='<root>'+dir+'</root>';
 if(scenario.permission==='extra-root') roots+='<root>/synthetic-outside-root</root>';
 const environment='<environment_context><filesystem><workspace_roots>'+roots+'</workspace_roots><permission_profile type="managed"><file_system type="restricted">'+entries+'</file_system></permission_profile></filesystem></environment_context>';
 const description='declare const tools: { apply_patch(input:string): Promise<unknown>; }; declare const tools: { list_mcp_resource_templates(args:unknown): unknown; }; declare const tools: { list_mcp_resources(args:unknown): unknown; }; declare const tools: { read_mcp_resource(args:unknown): unknown; }; declare const tools: { clock__curr_time(): Promise<string>; };'+(scenario.nestedExternalTool?' declare const tools: { exec_command(args:unknown): unknown; };':'');
 const functions={type:'namespace',name:'functions',tools:[{type:'custom',name:'exec',description},{type:'function',name:'wait'},{type:'function',name:'request_user_input'},{type:'function',name:'request_user_input_async'}]};
 const clock={type:'namespace',name:'clock',tools:[{type:'function',name:'sleep'}]};
 const tools=[functions,clock]; if(scenario.externalNamespace) tools.push({type:'namespace',name:'unexpected_external',tools:[]});
 console.log(JSON.stringify([
  {type:'message',role:'developer',content:[{type:'input_text',text:'Approval policy is currently never.'}],internal_chat_message_metadata_passthrough:{content_item_kinds:['permissions.instructions']}},
  {type:'message',role:'developer',content:[{type:'input_text',text:environment}],internal_chat_message_metadata_passthrough:{content_item_kinds:['environments.environment_context']}},
  {type:'message',role:'user',content:[{type:'input_text',text:'PERSONAL_READER_SYNTHETIC_PROBE'}],internal_chat_message_metadata_passthrough:{content_item_kinds:['user.text']}},
  {type:'additional_tools',tools}
 ]));
}
else process.exit(2);
`;
    await writeFile(fake, source, { mode: 0o700 });
    await chmod(fake, 0o700);
    return await preflightCodex({ executable: fake, readerHome });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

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

  it('bounds v4 repository packets to validated evidence and image blocks only', () => {
    const repository = { kind: 'github' as const, name: 'acme/widget', url: 'https://github.com/acme/widget', evidenceBlockIds: ['README'], fallbackBlockIds: ['settings'], imageBlockIds: ['logo'] };
    const repositoryDoc: ArticleDocument = { captureKind: 'fetched_link', blocks: [
      { id: 'README', type: 'paragraph' as const, text: 'Project description.' },
      { id: 'logo', type: 'image' as const, objectKey: 'logo.png', alt: 'Logo', caption: null },
      { id: 'settings', type: 'paragraph' as const, text: 'Parameter table.' },
    ], repository };
    const v4 = { ...policy, version: 'reader-policy-v4', promptVersion: 'cleanup-v4', promptHash: 'prompt-v4' };
    const packet = buildArticleInput(lease('A', 'rA', 'hash'), repositoryDoc, v4, { sourceUrl: 'https://github.com/acme/widget?tab=readme-ov-file' });
    expect(packet.document.blocks.map((block) => block.id)).toEqual(['README', 'logo']);
    expect(packet.document.repository?.fallbackBlockIds).toEqual([]);
    expect(JSON.stringify(packet)).not.toContain('Parameter table');
    const oversizedRepo: ArticleDocument = { ...repositoryDoc, blocks: [{ id: 'README', type: 'paragraph', text: 'x'.repeat(25_000) }, ...repositoryDoc.blocks.slice(1)] };
    expect(() => buildArticleInput(lease('A', 'rA', 'hash'), oversizedRepo, v4, { sourceUrl: 'https://github.com/acme/widget' })).toThrow('repository_context_too_large');
    const linkedRepo: ArticleDocument = { ...repositoryDoc, blocks: [{ id: 'README', type: 'paragraph', text: 'Project description.', links: [{ exactText: 'reference', url: `https://example.test/${'x'.repeat(30_000)}` }] }, ...repositoryDoc.blocks.slice(1)] };
    const stripped = buildArticleInput(lease('A', 'rA', 'hash'), linkedRepo, v4, { sourceUrl: 'https://github.com/acme/widget' });
    expect(JSON.stringify(stripped)).not.toContain('example.test');
    const ordinary: ArticleDocument = { blocks: repositoryDoc.blocks, repository: { ...repository, url: 'https://github.com/different/root', name: 'different/root' } };
    const ordinaryPacket = buildArticleInput(lease('A', 'rA', 'hash'), ordinary, v4, { sourceUrl: 'https://example.test/article' });
    expect(ordinaryPacket.document.blocks).toHaveLength(3);
    const v5 = { ...v4, version: 'reader-policy-v5', promptVersion: 'cleanup-v5' };
    const v5Packet = buildArticleInput(lease('A', 'rA', 'hash'), repositoryDoc, v5, { sourceUrl: 'https://github.com/acme/widget?tab=readme-ov-file' });
    expect(v5Packet.document.blocks.map((block) => block.id)).toEqual(['README', 'logo']);
    expect(v5Packet.policyVersion).toBe('reader-policy-v5');
  });

  it('uses a fresh ephemeral exec invocation and never a resume/fork/last argument', () => {
    const input = buildArticleInput(lease('A', 'rA', 'hashA'), doc('article'), { ...policy, model: 'owner-selected-model' });
    const args = buildCodexExecArgs(input, '/tmp/schema.json', '/tmp/job-dir');
    expect(args.slice(0, 5)).toEqual(['--no-daemon', '--ask-for-approval', 'never', '--strict-config', 'exec']);
    expect(args).toContain('--ephemeral');
    expect(args).toContain('--ignore-user-config');
    expect(args).toContain('default_permissions="reader"');
    expect(args).toContain('memories.use_memories=false');
    expect(args).toContain('agents.enabled=false');
    expect(args).toContain('skills.include_instructions=false');
    expect(args).toContain('forced_login_method="chatgpt"');
    expect(args).not.toContain('--sandbox');
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).not.toContain('--ignore-rules');
    expect(args).not.toContain('resume');
    expect(args).not.toContain('fork');
    expect(args).not.toContain('--last');
  });

  it('opens Codex only when ChatGPT auth and a synthetic single-directory prompt are proven', async () => {
    const result = await runFakePreflight();
    expect(result.ready).toBe(true);
    expect(result.checks?.find((check) => check.requirement === 'tool_surface')).toMatchObject({ status: 'supported' });
    expect(result.checks?.find((check) => check.requirement === 'exec_context_equivalence')).toMatchObject({ status: 'supported' });
  });

  it.each([
    ['API-key login marker on stderr', { loginStdout: 'Logged in using ChatGPT', loginStderr: 'authenticated with API key' }],
    ['AGENTS.override profile file', { contaminatedProfile: true }],
    ['extra write permission', { permission: 'extra-write' }],
    ['extra root', { permission: 'extra-root' }],
    ['special read grant', { permission: 'special-read' }],
    ['unexpected external namespace', { externalNamespace: true }],
    ['nested exec_command', { nestedExternalTool: true }],
  ] as const)('fails closed for %s', async (_label, scenario) => {
    const result = await runFakePreflight(scenario);
    expect(result.ready).toBe(false);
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
