import type { ArticleDocument } from '../shared/document.ts';
import type { JobHandler, ProcessorClient } from './main.ts';
import { buildArticleInput, type ReaderPolicy } from './context.ts';
import { runCleanup } from './codex.ts';
import type { DiagnosticSink } from './diagnostic-log.ts';
import { diagnosticCode } from './main.ts';

export function createCleanupHandler(client: ProcessorClient, diagnostics?: DiagnosticSink): JobHandler {
  return async (lease, signal) => {
    console.log(`${new Date().toISOString()} cleanup_started articleId=${lease.articleId}`);
    if (!client.readArticle) throw new Error('cleanup_input_client_not_configured');
    const leased = await client.readArticle(lease, signal);
    if (leased.articleId !== lease.articleId || leased.revisionId !== lease.revisionId || leased.inputHash !== lease.inputHash || !lease.policySnapshot || JSON.stringify(leased.policySnapshot) !== JSON.stringify(lease.policySnapshot)) throw new Error('analysis_envelope_mismatch');
    let document: ArticleDocument;
    try { document = JSON.parse(leased.documentJson) as ArticleDocument; } catch { throw new Error('invalid_article_document'); }
    const policy: ReaderPolicy = { version: lease.policySnapshot.version, promptVersion: lease.policySnapshot.promptVersion,
      promptHash: lease.policySnapshot.promptHash, categories: lease.policySnapshot.categories, preferences: lease.policySnapshot.preferences };
    const input = buildArticleInput(lease, document, policy, { title: leased.title, generatedTitle: leased.generatedTitle ?? false, sourceName: leased.sourceName,
      author: leased.author, publishedAt: leased.publishedAt, sourceUrl: leased.sourceUrl, canonicalUrl: leased.canonicalUrl ?? null });
    const result = await runCleanup(input, lease, signal, async (notice) => {
      await diagnostics?.record({ stage: 'cleanup', kind: notice.kind, severity: notice.severity, code: diagnosticCode(notice.code), jobId: lease.id,
        articleId: lease.articleId, revisionId: lease.revisionId, runId: notice.runId, attempt: lease.attempt,
        model: notice.model, backend: notice.backend, durationMs: notice.durationMs,
        inputTokens: notice.usage?.inputTokens, outputTokens: notice.usage?.outputTokens, cachedInputTokens: notice.usage?.cachedInputTokens,
        usageStatus: notice.usage?.status ?? 'unknown' });
    });
    console.log(`${new Date().toISOString()} cleanup_completed articleId=${lease.articleId} runId=${result.runId}`);
    return { revisionId: result.revisionId, inputHash: result.inputHash, runId: result.runId,
      result: { ...(lease.policySnapshot.promptVersion !== 'cleanup-v1' ? { readerTitle: result.result.readerTitle } : {}), ...(['cleanup-v4', 'cleanup-v5'].includes(lease.policySnapshot.promptVersion) ? { repositoryOverview: result.result.repositoryOverview ?? null } : {}), decisions: result.result.decisions, categorySuggestions: result.result.categorySuggestions, topicSuggestions: result.result.topicSuggestions, retainedReasons: result.result.retainedReasons },
      assessments: result.result.assessments, provenance: result.provenance };
  };
}
