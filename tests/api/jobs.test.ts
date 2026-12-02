import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimJob, completeJob, failJob, handleProcessorRoute, heartbeatJob, readJobInput, readLeasedArticle, requestCleanup, requestFactCheck } from '../../src/api/jobs.ts';
import { baseEnv } from './sqlite-d1.ts';
import { createApp } from '../../src/api/index.ts';
import { CLEANUP_PROMPT_VERSION } from '../../src/shared/reader-policy.ts';

describe('durable jobs', () => {
  let env: ReturnType<typeof baseEnv>;
  beforeEach(() => { env = baseEnv(); });
  afterEach(() => env.DB.close());

  async function queued(id = 'job-a', stage = 'capture') {
    await env.DB.prepare('INSERT INTO captures (id, captured_at, forwarded_text) VALUES (?, ?, ?)').bind('capture-a', '2026-11-01T00:00:00Z', 'saved while laptop was offline').run();
    await env.DB.prepare(`INSERT INTO jobs (id, capture_id, stage, status, created_at) VALUES (?, 'capture-a', ?, 'queued', '2026-11-01T00:00:00Z')`).bind(id, stage).run();
  }

  it('reclaims an expired lease with a new token and drains submissions queued during a long offline period', async () => {
    await queued();
    const first = await claimJob(env, new Date('2026-11-02T00:00:00Z'), 'token-12345678901234567890');
    expect(first?.attempt).toBe(1);
    const reclaimed = await claimJob(env, new Date('2026-11-02T00:11:00Z'), 'token-abcdefghijklmnopqrst');
    expect(reclaimed?.id).toBe(first?.id);
    expect(reclaimed?.attempt).toBe(2);
    expect(reclaimed?.leaseToken).not.toBe(first?.leaseToken);
    await env.DB.prepare("INSERT INTO captures (id, captured_at, forwarded_text) VALUES ('capture-later', '2026-11-20T00:00:00Z', 'offline')").run();
    await env.DB.prepare("INSERT INTO jobs (id, capture_id, stage, status, created_at) VALUES ('job-later', 'capture-later', 'capture', 'queued', '2026-11-20T00:00:00Z')").run();
    await claimJob(env, new Date('2026-11-30T00:22:00Z'), 'token-zyxwvutsrqponmlkjihg');
    const next = await claimJob(env, new Date('2026-11-30T00:33:00Z'), 'token-zyxwvutsrqponmlkjihg-2');
    expect(next?.id).toBe('job-later');
  });

  it('extends only a matching live lease and applies bounded retry backoff', async () => {
    await queued();
    const lease = await claimJob(env, new Date('2026-11-02T00:00:00Z'), 'token-12345678901234567890');
    expect(await heartbeatJob(env, lease!.id, 'stale-12345678901234567890', new Date('2026-11-02T00:01:00Z'))).toBe(false);
    expect(await heartbeatJob(env, lease!.id, lease!.leaseToken, new Date('2026-11-02T00:01:00Z'))).toBe(true);
    expect(await failJob(env, lease!.id, lease!.leaseToken, 'temporary', undefined, new Date('2026-11-02T00:02:00Z'))).toBe(true);
    expect(await claimJob(env, new Date('2026-11-02T00:02:29Z'), 'token-next-12345678901234567890')).toBeNull();
    expect((await claimJob(env, new Date('2026-11-02T00:02:30Z'), 'token-next-12345678901234567890'))?.attempt).toBe(2);
  });

  it('honors a server Retry-After longer than the local retry schedule', async () => {
    await queued();
    const lease = await claimJob(env, new Date('2026-11-02T00:00:00Z'), 'token-server-delay-123456');
    expect(await failJob(env, lease!.id, lease!.leaseToken, 'rate_limited', 600, new Date('2026-11-02T00:01:00Z'))).toBe(true);
    const row = await env.DB.prepare('SELECT retry_after FROM jobs WHERE id = ?').bind(lease!.id).first<{ retry_after: string }>();
    expect(row?.retry_after).toBe('2026-11-02T00:11:00.000Z');
    expect(await claimJob(env, new Date('2026-11-02T00:10:59Z'), 'token-too-early-123456789')).toBeNull();
    expect(await claimJob(env, new Date('2026-11-02T00:11:00Z'), 'token-at-retry-12345678')).not.toBeNull();
  });

  it('releases permanent fact-check configuration pauses without consuming retry attempts', async () => {
    await queued('fact-job', 'fact_check');
    await env.DB.prepare("UPDATE jobs SET policy_snapshot_json = '{\"version\":\"reader-fact-check-v1\",\"promptVersion\":\"fact-check-v1\",\"promptHash\":\"hash\",\"categories\":[],\"preferences\":[],\"model\":\"fixture\"}' WHERE id = 'fact-job'").run();
    const lease = await claimJob(env, new Date('2026-11-02T00:00:00Z'), 'token-fact-1234567890123456789');
    expect(lease?.attempt).toBe(1);
    expect(await failJob(env, lease!.id, lease!.leaseToken, 'fact_check_policy_snapshot_unavailable', undefined, new Date('2026-11-02T00:01:00Z'))).toBe(true);
    const row = await env.DB.prepare('SELECT status, attempt, retry_after, error_code FROM jobs WHERE id = ?').bind(lease!.id).first<{status:string;attempt:number;retry_after:string|null;error_code:string}>();
    expect(row).toMatchObject({status:'queued',attempt:0,retry_after:null,error_code:'fact_check_policy_snapshot_unavailable'});
    expect((await claimJob(env, new Date('2026-11-02T00:01:00Z'), 'token-fact-abcdefghijklmnop'))?.attempt).toBe(1);
  });

  it('releases Codex setup failures without consuming cleanup attempts', async () => {
    await queued('cleanup-job', 'cleanup');
    await env.DB.prepare("UPDATE jobs SET policy_snapshot_json = '{}' WHERE id = 'cleanup-job'").run();
    const lease = await claimJob(env, new Date('2026-11-02T00:00:00Z'), 'token-cleanup-123456789012345');
    expect(await failJob(env, lease!.id, lease!.leaseToken, 'cleanup_paused:codex_isolation_probe_failed', undefined, new Date('2026-11-02T00:01:00Z'))).toBe(true);
    const row = await env.DB.prepare('SELECT status, attempt, retry_after, error_code FROM jobs WHERE id = ?').bind(lease!.id).first<{status:string;attempt:number;retry_after:string|null;error_code:string}>();
    expect(row).toMatchObject({ status: 'queued', attempt: 0, retry_after: null, error_code: 'cleanup_paused:codex_isolation_probe_failed' });
  });

  it('requires machine credentials for processor routes and keeps browser sign-in separate', async () => {
    const unauthorized = await handleProcessorRoute(new Request('https://reader.test/api/processor/claim', { method: 'POST', body: '{}' }), env, '/api/processor/claim');
    expect(unauthorized.status).toBe(401);
    const authorized = await handleProcessorRoute(new Request('https://reader.test/api/processor/claim', { method: 'POST', headers: { authorization: 'Bearer processor-secret', 'content-type': 'application/json' }, body: JSON.stringify({ stages: [] }) }), env, '/api/processor/claim');
    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toBeNull();
  });

  it('limits legacy processor claims to cleanup-v1 and filters unsupported jobs before choosing a supported one', async () => {
    await setupAnalysisJob();
    await env.DB.prepare(`INSERT INTO jobs (id, article_id, revision_id, stage, status, input_hash, policy_snapshot_json, created_at)
      VALUES ('cleanup-v2-job', 'article-a', 'version-a', 'cleanup', 'queued', 'hash-a',
        '{"version":"reader-policy-v2","promptVersion":"cleanup-v2","promptHash":"hash-v2","categories":[],"preferences":[]}', '2026-11-02T00:00:00Z')`).run();
    const modern = await claimJob(env, new Date('2026-11-03T00:00:00Z'), 'modern-cleanup-lease-123456', ['cleanup'], ['cleanup-v2']);
    expect(modern?.id).toBe('cleanup-v2-job');
    await env.DB.prepare(`INSERT INTO jobs (id, article_id, revision_id, stage, status, input_hash, policy_snapshot_json, created_at)
      VALUES ('cleanup-v5-job', 'article-a', 'version-a', 'cleanup', 'queued', 'hash-a',
        '{"version":"reader-policy-v5","promptVersion":"cleanup-v5","promptHash":"hash-v5","categories":[],"preferences":[]}', '2026-11-04T00:00:00Z')`).run();
    const v5 = await claimJob(env, new Date('2026-11-05T00:00:00Z'), 'modern-v5-cleanup-lease-123456', ['cleanup'], ['cleanup-v5']);
    expect(v5?.id).toBe('cleanup-v5-job');

    const oldEnv = { ...env, DB: baseEnv().DB };
    try {
      await oldEnv.DB.prepare("INSERT INTO captures (id, captured_at) VALUES ('old-capture', '2026-11-01T00:00:00Z')").run();
      await oldEnv.DB.prepare("INSERT INTO articles (id, captured_at) VALUES ('old-article', '2026-11-01T00:00:00Z')").run();
      await oldEnv.DB.prepare(`INSERT INTO article_versions (id, article_id, capture_id, revision, title, source_name, source_url, document_json, document_object_key, metadata_json, input_hash)
        VALUES ('old-version', 'old-article', 'old-capture', 1, 'Old', 'Source', 'https://example.test/old', '{"blocks":[]}', 'doc/old', '{}', 'old-hash')`).run();
      await oldEnv.DB.prepare("UPDATE articles SET current_version_id='old-version' WHERE id='old-article'").run();
      await oldEnv.DB.prepare(`INSERT INTO jobs (id, article_id, capture_id, revision_id, stage, status, input_hash, policy_snapshot_json)
        VALUES ('old-v2-only', 'old-article', 'old-capture', 'old-version', 'cleanup', 'queued', 'old-hash',
        '{"version":"reader-policy-v2","promptVersion":"cleanup-v2","promptHash":"hash","categories":[],"preferences":[]}')`).run();
      const request = new Request('https://reader.test/api/processor/claim', { method: 'POST', headers: { authorization: 'Bearer processor-secret', 'content-type': 'application/json' }, body: JSON.stringify({ stages: ['cleanup'] }) });
      expect(await (await handleProcessorRoute(request, oldEnv, '/api/processor/claim', new Date('2026-11-03T00:00:00Z'))).json()).toBeNull();
      const invalid = new Request('https://reader.test/api/processor/claim', { method: 'POST', headers: { authorization: 'Bearer processor-secret', 'content-type': 'application/json' }, body: JSON.stringify({ supportedCleanupPromptVersions: ['cleanup-v99'] }) });
      expect((await handleProcessorRoute(invalid, oldEnv, '/api/processor/claim')).status).toBe(400);
    } finally { oldEnv.DB.close(); }
  });

  it('queues owner-requested cleanup idempotently and blocks articles pending deletion', async () => {
    const oldLease = await setupAnalysisJob();
    const oldSnapshot = await env.DB.prepare('SELECT policy_snapshot_json FROM jobs WHERE id=?').bind(oldLease!.id).first<{policy_snapshot_json:string}>();
    const ownerApp = createApp(async () => null);
    const crossOrigin = await ownerApp.fetch(new Request('https://reader.test/api/articles/article-a/cleanup', { method: 'POST', headers: { origin: 'https://attacker.test' } }), env);
    expect(crossOrigin.status).toBe(403);
    const ownerRequest = await ownerApp.fetch(new Request('https://reader.test/api/articles/article-a/cleanup', { method: 'POST', headers: { origin: 'https://reader.test' } }), env);
    expect(ownerRequest.status).toBe(202);
    expect(await requestCleanup(env, 'article-a', new Date('2026-11-03T00:00:00Z'))).toBe('already_active');
    expect(await requestCleanup(env, 'article-a', new Date('2026-11-03T00:01:00Z'))).toBe('already_active');
    const row = await env.DB.prepare("SELECT status, policy_snapshot_json FROM jobs WHERE stage='cleanup' AND status='queued'").first<{status:string;policy_snapshot_json:string}>();
    expect(row?.status).toBe('queued');
    expect(JSON.parse(row!.policy_snapshot_json).promptVersion).toBe(CLEANUP_PROMPT_VERSION);
    const superseded = await env.DB.prepare('SELECT status, error_code, lease_token, policy_snapshot_json FROM jobs WHERE id=?').bind(oldLease!.id).first<{status:string;error_code:string;lease_token:string|null;policy_snapshot_json:string}>();
    expect(superseded).toMatchObject({ status: 'failed', error_code: 'cleanup_superseded_policy', lease_token: null, policy_snapshot_json: oldSnapshot!.policy_snapshot_json });
    expect(await completeJob(env, oldLease!.id, { leaseToken: oldLease!.leaseToken, revisionId: oldLease!.revisionId!, inputHash: oldLease!.inputHash!, runId: 'stale-cleanup', result: { readerTitle: 'must not publish' } })).toBe(false);
    expect((await env.DB.prepare("SELECT current_version_id, bookmarked FROM articles WHERE id='article-a'").first<{current_version_id:string;bookmarked:number}>())).toMatchObject({ current_version_id: 'version-a', bookmarked: 0 });
    await env.DB.prepare("INSERT INTO article_deletions(article_id,started_at,state) VALUES('article-a','2026-11-03T00:02:00Z','pending')").run();
    expect(await requestCleanup(env, 'article-a', new Date('2026-11-03T00:03:00Z'))).toBe('deleting');
  });

  it('does not include the archived raw Telegram update in processor input', async () => {
    await env.DB.prepare(`INSERT INTO captures (id, captured_at, forwarded_text, raw_update_json)
      VALUES ('raw-capture', '2026-11-01T00:00:00Z', 'selected text', '{"secret":"raw canary"}')`).run();
    await env.DB.prepare(`INSERT INTO jobs (id, capture_id, stage, status, lease_token, lease_expires_at)
      VALUES ('raw-job', 'raw-capture', 'capture', 'processing', 'raw-lease', '2026-11-30T01:00:00.000Z')`).run();
    const input = await readJobInput(env, 'raw-job', 'raw-lease', new Date('2026-11-30T00:00:00Z')) as Record<string, unknown>;
    expect(input.forwardedText).toBe('selected text');
    expect(input).not.toHaveProperty('raw_update_json');
    expect(input).not.toHaveProperty('rawUpdateJson');
  });

  it('returns only the current leased cleanup revision and rejects a wrong revision/hash', async () => {
    const lease = await setupAnalysisJob();
    expect(lease?.policySnapshot).toEqual({ version: 'reader-policy-v1', promptVersion: 'cleanup-v1', promptHash: 'ca1efb384b21297266d925377a9fcbfd8283a76ba3b555d215e1f3f8e7df6389', categories: [], preferences: [] });
    await env.DB.prepare(`UPDATE jobs SET status = 'processing', lease_token = ?, lease_expires_at = ? WHERE id = ?`)
      .bind('cleanup-lease-token-123456', '2026-11-02T01:00:00.000Z', lease!.id).run();
    const input = await readLeasedArticle(env, lease!.id, 'cleanup-lease-token-123456', new Date('2026-11-02T00:01:00Z'));
    expect(input).toMatchObject({ articleId: 'article-a', revisionId: 'version-a', inputHash: 'hash-a', title: 'Title' });
    expect(input).not.toHaveProperty('otherArticle');
    await env.DB.prepare("UPDATE jobs SET input_hash = 'wrong-hash' WHERE id = ?").bind(lease!.id).run();
    expect(await readLeasedArticle(env, lease!.id, 'cleanup-lease-token-123456', new Date('2026-11-02T00:01:00Z'))).toBeNull();
  });

  async function setupAnalysisJob(currentVersion = 'version-a') {
    await env.DB.prepare("INSERT INTO captures (id, captured_at) VALUES ('source-capture', '2026-11-01T00:00:00Z')").run();
    await env.DB.prepare("INSERT INTO articles (id, captured_at) VALUES ('article-a', '2026-11-01T00:00:00Z')").run();
    await env.DB.prepare(`INSERT INTO article_versions (id, article_id, capture_id, revision, title, source_name, source_url, document_json, document_object_key, metadata_json, input_hash)
      VALUES ('version-a', 'article-a', 'source-capture', 1, 'Title', 'Source', 'https://example.test', '{"blocks":[{"id":"p1","type":"paragraph","text":"Leased source"}],"completeness":"complete"}', 'doc/a', '{}', 'hash-a')`).run();
    await env.DB.prepare(`INSERT INTO article_versions (id, article_id, capture_id, revision, title, source_name, source_url, document_json, document_object_key, metadata_json, input_hash)
      VALUES ('version-b', 'article-a', 'source-capture', 2, 'New title', 'Source', 'https://example.test', '{}', 'doc/b', '{}', 'hash-b')`).run();
    await env.DB.prepare('UPDATE articles SET current_version_id = ? WHERE id = ?').bind(currentVersion, 'article-a').run();
    await env.DB.prepare(`INSERT INTO jobs (id, article_id, capture_id, revision_id, stage, status, input_hash, policy_snapshot_json, created_at)
      VALUES ('analysis-job', 'article-a', 'source-capture', 'version-a', 'cleanup', 'queued', 'hash-a', '{"version":"reader-policy-v1","promptVersion":"cleanup-v1","promptHash":"ca1efb384b21297266d925377a9fcbfd8283a76ba3b555d215e1f3f8e7df6389","categories":[],"preferences":[]}', '2026-11-01T00:00:00Z')`).run();
    return claimJob(env, new Date('2026-11-02T00:00:00Z'), 'token-analysis-1234567890');
  }
  const completion = (lease: NonNullable<Awaited<ReturnType<typeof claimJob>>>) => ({ leaseToken: lease.leaseToken, revisionId: 'version-a', inputHash: 'hash-a', runId: 'run-one', result: { ok: true }, provenance: { promptVersion: 'test' } });

  it('publishes once and rejects stale or duplicate completion', async () => {
    const lease = await setupAnalysisJob();
    expect(lease).not.toBeNull();
    expect(await completeJob(env, lease!.id, completion(lease!), new Date('2026-11-02T00:01:00Z'))).toBe(true);
    expect(await completeJob(env, lease!.id, completion(lease!), new Date('2026-11-02T00:02:00Z'))).toBe(false);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM analysis_runs').first<{ n: number }>())?.n).toBe(1);
  });

  it('queues an explicit fact check for the current revision, leases only that article, and appends its result',async()=>{
    await setupAnalysisJob();
    const configured={...env,READER_FACT_CHECK_ENABLED:'true',READER_FACT_CHECK_MODEL:'owner-model'};
    expect(await requestFactCheck(configured,'article-a',new Date('2026-11-03T00:00:00Z'))).toBe('queued');
    expect(await requestFactCheck(configured,'article-a',new Date('2026-11-03T00:01:00Z'))).toBe('already_active');
    const lease=await claimJob(env,new Date('2026-11-03T00:02:00Z'),'fact-check-lease-1234567890',['fact_check']);
    expect(lease).toMatchObject({stage:'fact_check',articleId:'article-a',revisionId:'version-a',inputHash:'hash-a',policySnapshot:{model:'owner-model',promptVersion:'fact-check-v1'}});
    const inputResponse=await handleProcessorRoute(new Request(`https://reader.test/api/processor/jobs/${lease!.id}/article`,{headers:{authorization:'Bearer processor-secret','x-job-lease-token':lease!.leaseToken}}),env,`/api/processor/jobs/${lease!.id}/article`,new Date('2026-11-03T00:03:00Z'));
    expect(inputResponse.status).toBe(200); expect(await inputResponse.json()).toMatchObject({articleId:'article-a',revisionId:'version-a',policySnapshot:{model:'owner-model'}});
    expect(await completeJob(env,lease!.id,{leaseToken:lease!.leaseToken,revisionId:'version-a',inputHash:'hash-a',runId:'fact-run',result:{claims:[{blockId:'p1',quote:'exact',label:'disputed'}]},provenance:{model:'owner-model'}},new Date('2026-11-03T00:04:00Z'))).toBe(true);
    expect((await env.DB.prepare("SELECT stage,result_json FROM analysis_runs WHERE id='fact-run'").first<{stage:string;result_json:string}>())).toMatchObject({stage:'fact_check',result_json:'{"claims":[{"blockId":"p1","quote":"exact","label":"disputed"}]}' });
  });

  it('keeps fact checking unavailable unless owner configuration enables it',async()=>{
    await setupAnalysisJob(); expect(await requestFactCheck(env,'article-a')).toBe('disabled');
    expect((await env.DB.prepare("SELECT count(*) AS n FROM jobs WHERE stage='fact_check'").first<{n:number}>())?.n).toBe(0);
  });

  it('lets an explicit owner request supersede a frozen job after model configuration changes',async()=>{
    await setupAnalysisJob();const oldEnv={...env,READER_FACT_CHECK_ENABLED:'true',READER_FACT_CHECK_MODEL:'owner-model'};
    expect(await requestFactCheck(oldEnv,'article-a',new Date('2026-11-03T00:00:00Z'))).toBe('queued');
    const oldLease=await claimJob(env,new Date('2026-11-03T00:01:00Z'),'fact-old-lease-1234567890',['fact_check']);expect(oldLease).not.toBeNull();
    const newEnv={...env,READER_FACT_CHECK_ENABLED:'true',READER_FACT_CHECK_MODEL:'new-owner-model'};
    expect(await requestFactCheck(newEnv,'article-a',new Date('2026-11-03T00:02:00Z'))).toBe('queued');
    const oldJob=await env.DB.prepare('SELECT status,error_code,lease_token,policy_snapshot_json FROM jobs WHERE id=?').bind(oldLease!.id).first<{status:string;error_code:string;lease_token:string|null;policy_snapshot_json:string}>();
    expect(oldJob).toMatchObject({status:'failed',error_code:'fact_check_superseded_policy',lease_token:null});
    expect(JSON.parse(oldJob!.policy_snapshot_json).model).toBe('owner-model');
    expect(await completeJob(env,oldLease!.id,{leaseToken:oldLease!.leaseToken,revisionId:'version-a',inputHash:'hash-a',runId:'stale-fact-run',result:{claims:[]}})).toBe(false);
    const newJob=await env.DB.prepare("SELECT policy_snapshot_json FROM jobs WHERE stage='fact_check' AND status='queued'").first<{policy_snapshot_json:string}>();
    expect(JSON.parse(newJob!.policy_snapshot_json).model).toBe('new-owner-model');
  });

  it('rejects an old result after the article has advanced to a newer revision', async () => {
    const lease = await setupAnalysisJob();
    await env.DB.prepare(`INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json)
      VALUES ('run-one', 'version-a', 'cleanup', 'accepted', 'hash-a', '{"jobId":"previous-job"}', '{"previous":true}')`).run();
    await env.DB.prepare('UPDATE articles SET current_version_id = ? WHERE id = ?').bind('version-b', 'article-a').run();
    expect(await completeJob(env, lease!.id, completion(lease!), new Date('2026-11-02T00:01:00Z'))).toBe(false);
    expect((await env.DB.prepare('SELECT count(*) AS n FROM analysis_runs').first<{ n: number }>())?.n).toBe(1);
    expect((await env.DB.prepare('SELECT status FROM jobs WHERE id = ?').bind(lease!.id).first<{ status: string }>())?.status).toBe('processing');
  });

  it('does not accept an existing run ID from a different job on the current revision', async () => {
    const lease = await setupAnalysisJob();
    await env.DB.prepare(`INSERT INTO analysis_runs (id, revision_id, stage, status, input_hash, provenance_json, result_json)
      VALUES ('run-one', 'version-a', 'cleanup', 'accepted', 'hash-a', '{"jobId":"another-job"}', '{"previous":true}')`).run();
    expect(await completeJob(env, lease!.id, completion(lease!), new Date('2026-11-02T00:01:00Z'))).toBe(false);
    expect((await env.DB.prepare('SELECT status FROM jobs WHERE id = ?').bind(lease!.id).first<{ status: string }>())?.status).toBe('processing');
  });
});
