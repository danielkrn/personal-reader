import type { ArticleDocument } from '../shared/document.ts';
import type { JobHandler, ProcessorClient } from './main.ts';
import { runFactCheck } from './fact-check.ts';
import type { DiagnosticSink } from './diagnostic-log.ts';
import { diagnosticCode } from './main.ts';

export function createFactCheckHandler(client: ProcessorClient, diagnostics?: DiagnosticSink): JobHandler {
  return async (lease, signal) => {
    if (!client.readArticle) throw new Error('fact_check_input_client_not_configured');
    const leased = await client.readArticle(lease, signal);
    const policy = lease.policySnapshot;
    if (leased.articleId !== lease.articleId || leased.revisionId !== lease.revisionId || leased.inputHash !== lease.inputHash || !policy || JSON.stringify(leased.policySnapshot) !== JSON.stringify(policy)) throw new Error('analysis_envelope_mismatch');
    const selectedModel = process.env.READER_FACT_CHECK_MODEL;
    const apiKey = process.env.OPENAI_API_KEY;
    if (process.env.READER_FACT_CHECK_ENABLED !== 'true' || !selectedModel || !apiKey || policy.model !== selectedModel) throw new Error('fact_check_backend_configuration_required');
    let document: ArticleDocument;
    try { document = JSON.parse(leased.documentJson) as ArticleDocument; } catch { throw new Error('invalid_article_document'); }
    const runId = crypto.randomUUID(), started = Date.now();
    const logRun = async (kind: 'model_run_started'|'model_usage'|'model_run_completed'|'model_run_failed', severity: 'info'|'warning'|'error', code: string, usage?: {inputTokens?:number;outputTokens?:number;cachedInputTokens?:number;status:'reported'|'partial'}) => {
      await diagnostics?.record({ stage: 'fact_check', kind, severity, code: diagnosticCode(code), jobId: lease.id, articleId: lease.articleId, revisionId: lease.revisionId,
        runId, attempt: lease.attempt, model: selectedModel, backend: 'responses', durationMs: Date.now()-started,
        inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens, cachedInputTokens: usage?.cachedInputTokens, usageStatus: usage?.status ?? 'unknown' });
    };
    await logRun('model_run_started','info','model_run_started');
    try {
      const result = await runFactCheck({ articleId: leased.articleId, revisionId: leased.revisionId, inputHash: leased.inputHash, document,
        metadata: { title: leased.title, sourceName: leased.sourceName, author: leased.author, publishedAt: leased.publishedAt, sourceUrl: leased.sourceUrl } }, lease,
        { apiKey, model: selectedModel, signal, onUsage: (usage) => logRun('model_usage','info','model_usage_reported',usage) });
      await logRun('model_run_completed','info','model_run_completed');
      return { revisionId: result.revisionId, inputHash: result.inputHash, runId, result: { status: result.status, claims: result.claims },
      provenance: { ...result.provenance, articleId: leased.articleId, model: selectedModel, feature: 'reader_fact_check' } };
    } catch (error) {
      await logRun('model_run_failed','error',error instanceof Error?error.message:'fact_check_failed');
      throw error;
    }
  };
}
