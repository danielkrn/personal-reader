import { createHash } from 'node:crypto';
import type { ArticleModelInput } from '../shared/analysis.ts';
import { validateAnalysis } from '../shared/analysis.ts';
import type { JobLease } from '../shared/contracts.ts';
import { chunkArticle } from './context.ts';
import { isRepositoryDocument } from '../shared/repository.ts';
import { ProcessorHttpError } from './main.ts';
import { readCleanupPrompt } from './cleanup-prompt.ts';

const JOB_LIMIT_MS = 10 * 60_000;
const REQUEST_LIMIT_BYTES = 1_000_000;
const OUTPUT_LIMIT_BYTES = 1_000_000;
function outputSchemaForPromptVersion(promptVersion: string) {
  if (promptVersion !== 'cleanup-v1' && promptVersion !== 'cleanup-v2' && promptVersion !== 'cleanup-v3' && promptVersion !== 'cleanup-v4' && promptVersion !== 'cleanup-v5') throw new Error('cleanup_policy_snapshot_unavailable');
  const hasReaderTitle = promptVersion !== 'cleanup-v1';
  const hasRepositoryOverview = promptVersion === 'cleanup-v4' || promptVersion === 'cleanup-v5';
  return { type: 'object', additionalProperties: false, required: ['decisions', 'assessments', 'categorySuggestions', 'topicSuggestions', ...(hasReaderTitle ? ['readerTitle'] : []), ...(hasRepositoryOverview ? ['repositoryOverview'] : [])], properties: {
  ...(hasReaderTitle ? { readerTitle: { type: ['string', 'null'], maxLength: 120 } } : {}),
  ...(hasRepositoryOverview ? { repositoryOverview: { type: ['object', 'null'], additionalProperties: false, required: ['text', 'sourceBlockIds', 'imageBlockIds'], properties: {
    text: { type: 'string', minLength: 1, maxLength: 1200 }, sourceBlockIds: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'string' } }, imageBlockIds: { type: 'array', maxItems: 3, items: { type: 'string' } },
  } } } : {}),
  decisions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['blockId', 'hide', 'reason', 'confidence'], properties: {
    blockId: { type: 'string' }, hide: { type: 'boolean' }, reason: { type: 'string' }, confidence: { type: 'number', minimum: 0, maximum: 1 },
  } } }, assessments: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['kind', 'reason', 'signals'], properties: { kind: { type: 'string', enum: ['promotional'] }, reason: { type: 'string' }, signals: { type: 'array', maxItems: 10, items: { type: 'string' } } } } },
  categorySuggestions: { type: 'array', maxItems: 20, items: { type: 'string' } }, topicSuggestions: { type: 'array', maxItems: 50, items: { type: 'string' } },
} };
}
type Fetcher = typeof fetch;
interface ResponsesOptions { apiKey: string; model: string; fetcher?: Fetcher; signal?: AbortSignal; maxOutputTokens?: number; onUsage?: (usage: ResponsesUsage) => void | Promise<void> }

function responseText(value: unknown): string {
  if (!value || typeof value !== 'object') throw new Error('responses_invalid_envelope');
  const response = value as { status?: string; output?: { type?: string; content?: { type?: string; text?: string }[] }[]; error?: unknown };
  if (response.status !== 'completed' || !Array.isArray(response.output)) throw new Error('responses_incomplete');
  return response.output.flatMap((item) => item.type === 'message' ? (item.content ?? []).filter((part) => part.type === 'output_text' && typeof part.text === 'string').map((part) => part.text!) : []).join('\n');
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); throw new Error('responses_output_too_large'); }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally { reader.releaseLock(); }
}

type ResponsesUsage = { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; status: 'reported'|'partial' };
async function requestChunk(input: ArticleModelInput, chunkId: string, assignedBlocks: ArticleModelInput['document']['blocks'], contextBlocks: ArticleModelInput['document']['blocks'], instructions: string, options: ResponsesOptions, signal: AbortSignal, timeoutMs: number, captureUsage: (usage: Omit<ResponsesUsage, 'status'> | undefined) => void): Promise<{ output: unknown }> {
  throwIfAborted(signal);
  const packet = { articleId: input.articleId, revisionId: input.revisionId, stage: input.stage, inputHash: input.inputHash,
    policyVersion: input.policyVersion, policy: input.policy, promptVersion: input.promptVersion, packetHash: input.packetHash,
    metadata: input.metadata ?? {}, ...((input.promptVersion === 'cleanup-v4' || input.promptVersion === 'cleanup-v5') && isRepositoryDocument(input.document, input.metadata?.sourceUrl, input.metadata?.canonicalUrl) ? { repository: input.document.repository } : {}), chunkId, assignedBlocks, contextBlocks };
  const firstChunk = chunkId === 'chunk-1' || chunkId === 'repository-complete';
  const titleInstruction = input.promptVersion === 'cleanup-v5'
    ? (firstChunk ? 'Evaluate the supplied title candidate against every v5 title criterion using the available full-article evidence. Follow the prompt null rules: use null when the candidate meets every criterion or the evidence is insufficient; otherwise choose a suitable title.' : 'Set readerTitle to null; only the first chunk may decide the article title.')
    : input.promptVersion !== 'cleanup-v1' ? (firstChunk ? 'Set readerTitle for this full article, or null to keep its source title.' : 'Set readerTitle to null; only the first chunk may decide the article title.') : '';
  const body = { model: options.model, instructions: `${instructions}\nDecide only about assignedBlocks. contextBlocks are read-only same-article context. Do not use tools or outside sources. ${titleInstruction}`,
    input: JSON.stringify(packet), tools: [], tool_choice: 'none', store: false, max_output_tokens: options.maxOutputTokens ?? 4_000,
    text: { format: { type: 'json_schema', name: 'reader_cleanup', strict: true, schema: outputSchemaForPromptVersion(input.promptVersion) } } };
  const bodyText = JSON.stringify(body);
  if (Buffer.byteLength(bodyText, 'utf8') > REQUEST_LIMIT_BYTES) throw new Error('cleanup_request_too_large');
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort('request_timeout'), Math.min(120_000, timeoutMs));
  const abort = () => controller.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  try {
    throwIfAborted(signal);
    if (controller.signal.aborted) throw new Error('responses_request_timeout');
    const response = await (options.fetcher ?? fetch)('https://api.openai.com/v1/responses', { method: 'POST', signal: controller.signal,
      headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' }, body: bodyText });
    throwIfAborted(signal);
    if (controller.signal.aborted) throw new Error('responses_request_timeout');
    const raw = await readBoundedText(response, OUTPUT_LIMIT_BYTES);
    if (!response.ok) {
      const retry = response.headers.get('retry-after');
      const seconds = retry ? Number.isFinite(Number(retry)) ? Number(retry) : Math.max(0, Math.ceil((Date.parse(retry) - Date.now()) / 1000)) : undefined;
      if (response.status === 401) throw new Error('responses_authentication_failed');
      if (response.status === 429) throw new ProcessorHttpError(429, 'responses_rate_limited', Number.isFinite(seconds) ? seconds : undefined);
      throw new Error('responses_request_failed');
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new Error('responses_invalid_json'); }
    const rawUsage = (parsed as { usage?: { input_tokens?: unknown; output_tokens?: unknown; cached_input_tokens?: unknown; input_tokens_details?: { cached_tokens?: unknown } } }).usage;
    const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined;
    const inputTokens = count(rawUsage?.input_tokens), outputTokens = count(rawUsage?.output_tokens);
    const cachedInputTokens = count(rawUsage?.input_tokens_details?.cached_tokens) ?? count(rawUsage?.cached_input_tokens);
    captureUsage(rawUsage && typeof rawUsage === 'object' ? {
      ...(inputTokens === undefined ? {} : { inputTokens }), ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    } : undefined);
    const text = responseText(parsed);
    let output: unknown;
    try { output = JSON.parse(text); } catch { throw new Error('analysis_invalid_json'); }
    return { output };
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? new Error('cleanup_aborted');
    if (controller.signal.aborted) throw new Error('responses_request_timeout');
    throw error;
  } finally { clearTimeout(deadline); signal.removeEventListener('abort', abort); }
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new Error('cleanup_aborted');
}

/** Stateless Responses backend. Key/model must be explicitly selected by the operator; no fallback. */
export async function runResponsesCleanup(input: ArticleModelInput, lease: JobLease, options: ResponsesOptions): Promise<{ result: ReturnType<typeof validateAnalysis>; model: string; durationMs: number; usage?: ResponsesUsage }> {
  if (!options.apiKey.trim() || !options.model.trim()) throw new Error('responses_backend_configuration_required');
  if (lease.stage !== 'cleanup' || lease.articleId !== input.articleId || lease.revisionId !== input.revisionId || lease.inputHash !== input.inputHash) throw new Error('analysis_envelope_mismatch');
  const started = Date.now();
  const signal = options.signal ?? new AbortController().signal;
  throwIfAborted(signal);
  const prompt = await readCleanupPrompt(input.promptVersion);
  throwIfAborted(signal);
  if (createHash('sha256').update(prompt).digest('hex') !== input.policy.promptHash) throw new Error('cleanup_policy_snapshot_unavailable');
  const isRepository = (input.promptVersion === 'cleanup-v4' || input.promptVersion === 'cleanup-v5') && isRepositoryDocument(input.document, input.metadata?.sourceUrl, input.metadata?.canonicalUrl);
  const chunks = isRepository
    ? [{ chunkId: 'repository-complete', assignedBlocks: input.document.blocks, contextBlocks: [] }]
    : chunkArticle(input.document, 24_000);
  if (!chunks.length) throw new Error('analysis_invalid');
  const decisions: unknown[] = [], assessments: unknown[] = [], categorySuggestions: unknown[] = [], topicSuggestions: unknown[] = [];
  let readerTitle: string | null = null;
  let repositoryOverview: unknown = null;
  let inputTokens = 0, outputTokens = 0, cachedInputTokens = 0, hasUsage = false;
  let inputKnown = false, outputKnown = false, cachedKnown = false, completeChunks = 0;
  const captureUsage = (usage: Omit<ResponsesUsage, 'status'> | undefined) => {
    if (!usage) return;
    const { inputTokens: inputCount, outputTokens: outputCount, cachedInputTokens: cachedCount } = usage;
    if (inputCount !== undefined) { inputKnown = true; inputTokens += inputCount; }
    if (outputCount !== undefined) { outputKnown = true; outputTokens += outputCount; }
    if (cachedCount !== undefined) { cachedKnown = true; cachedInputTokens += cachedCount; }
    hasUsage ||= inputCount !== undefined || outputCount !== undefined || cachedCount !== undefined;
    if (inputCount !== undefined && outputCount !== undefined && cachedCount !== undefined) completeChunks++;
  };
  const usageSnapshot = (): ResponsesUsage | undefined => hasUsage ? {
    ...(inputKnown ? { inputTokens } : {}), ...(outputKnown ? { outputTokens } : {}), ...(cachedKnown ? { cachedInputTokens } : {}),
    status: completeChunks === chunks.length ? 'reported' : 'partial',
  } : undefined;
  try {
    for (const chunk of chunks) {
      throwIfAborted(signal);
      const remaining = JOB_LIMIT_MS - (Date.now() - started);
      if (remaining <= 0) throw new Error('cleanup_timeout');
      const request = await requestChunk(input, chunk.chunkId, chunk.assignedBlocks, chunk.contextBlocks, prompt, options, signal, remaining, captureUsage);
      throwIfAborted(signal);
      const chunkInput: ArticleModelInput = { ...input, document: { ...input.document, blocks: chunk.assignedBlocks } };
      const checked = validateAnalysis(chunkInput, request.output, lease);
      if (chunk.chunkId === 'chunk-1' || chunk.chunkId === 'repository-complete') readerTitle = checked.readerTitle;
      if (isRepository) repositoryOverview = checked.repositoryOverview;
      decisions.push(...checked.decisions.map((decision) => ({ ...decision, chunkId: chunk.chunkId })));
      assessments.push(...checked.assessments);
      categorySuggestions.push(...checked.categorySuggestions);
      topicSuggestions.push(...checked.topicSuggestions);
    }
    const result = validateAnalysis(input, { ...(input.promptVersion === 'cleanup-v1' ? {} : { readerTitle }), ...((input.promptVersion === 'cleanup-v4' || input.promptVersion === 'cleanup-v5') ? { repositoryOverview } : {}), decisions, assessments,
      categorySuggestions: [...new Set(categorySuggestions)], topicSuggestions: [...new Set(topicSuggestions)] }, lease);
    const usage = usageSnapshot();
    return { result, model: options.model, durationMs: Date.now() - started, ...(usage ? { usage } : {}) };
  } finally {
    const usage = usageSnapshot();
    if (usage) await options.onUsage?.(usage);
  }
}

export function packetDigest(input: ArticleModelInput): string { return createHash('sha256').update(JSON.stringify(input)).digest('hex'); }
