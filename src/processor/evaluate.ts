import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupEval } from '../../tests/processor/cleanup-eval.ts';
import { runResponsesCleanup } from './responses.ts';
import type { ArticleModelInput } from '../shared/analysis.ts';
import type { JobLease } from '../shared/contracts.ts';
import { CLEANUP_PROMPT_HASH, CLEANUP_PROMPT_VERSION, READER_POLICY_VERSION } from '../shared/reader-policy.ts';

const live = process.argv.includes('--live');
if (!live) {
  console.log(JSON.stringify({ mode: 'dry_run', captures: cleanupEval.length, apiCalls: 0, note: 'Pass --live and explicitly configure READER_EVAL_MODELS, READER_CLEANUP_BACKEND=responses, and OPENAI_API_KEY to run owner-authorized comparisons.' }, null, 2));
} else {
  const apiKey = process.env.OPENAI_API_KEY;
  const models = (process.env.READER_EVAL_MODELS ?? '').split(',').map((model) => model.trim()).filter(Boolean);
  if (process.env.READER_CLEANUP_BACKEND !== 'responses' || !apiKey || !models.length) throw new Error('live_eval_requires_responses_backend_api_key_and_explicit_models');
  const reports = [];
  for (const model of models) {
    const rows = [];
    for (const capture of cleanupEval) {
      const sourceHash = createHash('sha256').update(`${capture.id}\n${capture.text}`).digest('hex');
      const revisionId = `eval-revision-${capture.id}`;
      const blockTexts = capture.text.split(' || ');
      const lease: JobLease = { id: `eval-job-${capture.id}`, captureId: null, articleId: capture.id, revisionId, stage: 'cleanup', attempt: 1,
        leaseToken: createHash('sha256').update(`lease-${capture.id}`).digest('hex'), leaseExpiresAt: new Date(Date.now() + 600_000).toISOString(), inputHash: sourceHash };
      const document: ArticleModelInput['document'] = { blocks: blockTexts.map((text, index) => ({ id: `b${index + 1}`, type: 'paragraph', text })) };
      const packet = { articleId: capture.id, revisionId, sourceHash, policy: { version: READER_POLICY_VERSION, promptVersion: CLEANUP_PROMPT_VERSION, promptHash: CLEANUP_PROMPT_HASH, categories: [], preferences: [] }, document };
      const input: ArticleModelInput = { articleId: capture.id, revisionId, stage: 'cleanup', inputHash: sourceHash, policyVersion: READER_POLICY_VERSION,
        policy: { promptHash: CLEANUP_PROMPT_HASH, categories: [], preferences: [] }, promptVersion: CLEANUP_PROMPT_VERSION,
        packetHash: createHash('sha256').update(JSON.stringify(packet)).digest('hex'), model, document };
      try {
        const result = await runResponsesCleanup(input, lease, { apiKey, model });
        const hiddenBlockIds = result.result.decisions.filter((decision) => decision.hide).map((decision) => decision.blockId);
        rows.push({ captureId: capture.id, label: capture.label, status: 'accepted', expectedHiddenBlockIds: capture.expectedHide, hiddenBlockIds,
          falsePositives: hiddenBlockIds.filter((id) => !capture.expectedHide.includes(id)), falseNegatives: capture.expectedHide.filter((id) => !hiddenBlockIds.includes(id)),
          storyReview: { required: true, reviewed: false }, durationMs: result.durationMs, usage: result.usage ?? null });
      } catch (error) {
        rows.push({ captureId: capture.id, label: capture.label, status: 'invalid_or_failed', errorCode: error instanceof Error ? error.message.slice(0, 120) : 'unknown_error',
          expectedHiddenBlockIds: capture.expectedHide, storyReview: { required: true, reviewed: false } });
      }
    }
    const accepted = rows.filter((row) => row.status === 'accepted').length;
    reports.push({ model, captures: rows.length, accepted, invalidOrFailed: rows.length - accepted,
      manualStorytellingReview: 'Required; review every storyReview row before selecting a model.', rows });
  }
  const directory = join(process.cwd(), '.reader-data');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const reportPath = join(directory, `cleanup-eval-${new Date().toISOString().replaceAll(':', '-')}.json`);
  await writeFile(reportPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), live: true, providerStore: false,
    providerRetentionNote: 'store:false controls API response storage; it is not a zero-retention promise.', winner: null, models: reports }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ reportPath, models: reports.map(({ model, accepted, invalidOrFailed }) => ({ model, accepted, invalidOrFailed })), winner: null }, null, 2));
}
