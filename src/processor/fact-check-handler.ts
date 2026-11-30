import type { ArticleDocument } from '../shared/document.ts';
import type { JobHandler, ProcessorClient } from './main.ts';
import { runFactCheck } from './fact-check.ts';

export function createFactCheckHandler(client: ProcessorClient): JobHandler {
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
    const result = await runFactCheck({ articleId: leased.articleId, revisionId: leased.revisionId, inputHash: leased.inputHash, document,
      metadata: { title: leased.title, sourceName: leased.sourceName, author: leased.author, publishedAt: leased.publishedAt, sourceUrl: leased.sourceUrl } }, lease, { apiKey, model: selectedModel, signal });
    return { revisionId: result.revisionId, inputHash: result.inputHash, runId: crypto.randomUUID(), result: { status: result.status, claims: result.claims },
      provenance: { ...result.provenance, articleId: leased.articleId, model: selectedModel, feature: 'reader_fact_check' } };
  };
}
