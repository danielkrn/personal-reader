import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ArticleDocument } from '../shared/document.ts';
import { exactQuoteCount, type FactCheckResult, type FactClaim } from '../shared/analysis.ts';
import type { JobLease, SourceCapture } from '../shared/contracts.ts';
import { extractDocument } from './extract.ts';
import { fetchSource } from './fetch.ts';
import { ProcessorHttpError } from './main.ts';

const MAX_CLAIMS = 8, MAX_URLS = 12, MAX_QUOTE = 1200, JOB_LIMIT_MS = 10 * 60_000, REQUEST_LIMIT_MS = 120_000;
const REQUEST_LIMIT_BYTES = 500_000, RESPONSE_LIMIT_BYTES = 1_000_000;
const CLAIM_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['claims'],
  properties: { claims: { type: 'array', maxItems: MAX_CLAIMS, items: {
    type: 'object', additionalProperties: false, required: ['blockId', 'quote', 'label', 'explanation', 'evidence'],
    properties: { blockId: { type: 'string' }, quote: { type: 'string' }, label: { type: 'string', enum: ['contradicted', 'disputed', 'unverified'] }, explanation: { type: 'string' },
      evidence: { type: 'array', maxItems: 4, items: { type: 'object', additionalProperties: false, required: ['url', 'quote'], properties: { url: { type: 'string' }, quote: { type: 'string' } } } } },
  } } },
};
type SearchReceipt = { url: string; title?: string };
type Options = { apiKey: string; model: string; fetcher?: typeof fetch; fetchPage?: (url: string, signal: AbortSignal) => Promise<SourceCapture>; now?: () => Date; signal?: AbortSignal; requestTimeoutMs?: number; jobTimeoutMs?: number; onUsage?: (usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; status: 'reported'|'partial' }) => void | Promise<void> };
function blocks(document: ArticleDocument) { return document.blocks.filter((b) => b.type !== 'image').map((b) => ({ id: b.id, text: b.type === 'list' ? b.items.join('\n') : b.text })).filter((b) => b.text.trim()).slice(0, 400); }
function outputText(response: any): string {
  if (response?.status !== 'completed' || !Array.isArray(response.output)) throw new Error('fact_check_incomplete_response');
  return response.output.filter((x: any) => x.type === 'message').flatMap((x: any) => x.content ?? []).find((x: any) => x.type === 'output_text')?.text ?? '';
}
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(typeof signal.reason === 'string' ? signal.reason : 'fact_check_aborted');
}
function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
async function readBounded(response: Response, signal: AbortSignal): Promise<string> {
  if(!response.body)return '';
  const reader=response.body.getReader(),decoder=new TextDecoder();let size=0,text='';
  const cancel = () => { void reader.cancel(abortReason(signal)).catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try{while(true){const {done,value}=await raceWithAbort(reader.read(),signal);if(done)break;size+=value.byteLength;if(size>RESPONSE_LIMIT_BYTES){await reader.cancel();throw new Error('fact_check_response_too_large')}text+=decoder.decode(value,{stream:true})}return text+decoder.decode()}finally{signal.removeEventListener('abort',cancel);reader.releaseLock()}
}
function urlKey(value: string) { try { const u = new URL(value); if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return ''; return u.href; } catch { return ''; } }
function exactText(capture: SourceCapture, quote: string): string | null {
  const doc = extractDocument(capture);
  const found = doc.blocks.flatMap((b) => b.type === 'image' ? [] : [b.type === 'list' ? b.items.join('\n') : b.text]);
  return found.find((text) => exactQuoteCount(text, quote) === 1) ?? null;
}
function parseSearch(response: any): { candidates: any[]; receipts: SearchReceipt[] } {
  if (response?.status !== 'completed' || !Array.isArray(response.output)) throw new Error('fact_check_missing_search');
  const calls = response.output.filter((x: any) => x.type === 'web_search_call' && x.status === 'completed');
  const receipts = calls.flatMap((call: any) => call.action?.sources ?? []).map((s: any) => ({ url: urlKey(s.url), title: typeof s.title === 'string' ? s.title.slice(0, 240) : '' })).filter((s: SearchReceipt) => s.url).slice(0, MAX_URLS);
  if (!calls.length || !receipts.length) throw new Error('fact_check_missing_search_receipt');
  const text = outputText(response);
  let parsed: any; try { parsed = JSON.parse(text); } catch { throw new Error('fact_check_invalid_result'); }
  if (!parsed || Object.keys(parsed).length !== 1 || !Array.isArray(parsed.claims) || parsed.claims.length > MAX_CLAIMS) throw new Error('fact_check_invalid_result');
  for(const claim of parsed.claims){
    if(!claim||typeof claim!=='object'||Object.keys(claim).some(k=>!['blockId','quote','label','explanation','evidence'].includes(k))||Object.keys(claim).length!==5||typeof claim.blockId!=='string'||typeof claim.quote!=='string'||claim.quote.length>MAX_QUOTE||!['contradicted','disputed','unverified'].includes(claim.label)||typeof claim.explanation!=='string'||claim.explanation.length>500||!Array.isArray(claim.evidence)||claim.evidence.length>4)throw new Error('fact_check_invalid_result');
    for(const evidence of claim.evidence)if(!evidence||typeof evidence!=='object'||Object.keys(evidence).length!==2||Object.keys(evidence).some(k=>!['url','quote'].includes(k))||typeof evidence.url!=='string'||typeof evidence.quote!=='string'||evidence.quote.length>MAX_QUOTE)throw new Error('fact_check_invalid_result');
  }
  return { candidates: parsed.claims, receipts };
}

export async function runFactCheck(input: { articleId: string; revisionId: string; inputHash: string; document: ArticleDocument; metadata?: Record<string, unknown> }, lease: JobLease, options: Options): Promise<FactCheckResult & { provenance: Record<string, unknown> }> {
  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort(externalSignal?.reason ?? new Error('fact_check_aborted'));
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const deadline = setTimeout(() => controller.abort(new Error('fact_check_timeout')), options.jobTimeoutMs ?? JOB_LIMIT_MS);
  try {
    return await raceWithAbort(runFactCheckJob(input, lease, { ...options, signal: controller.signal }), controller.signal);
  } finally {
    clearTimeout(deadline);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

async function runFactCheckJob(input: { articleId: string; revisionId: string; inputHash: string; document: ArticleDocument; metadata?: Record<string, unknown> }, lease: JobLease, options: Options): Promise<FactCheckResult & { provenance: Record<string, unknown> }> {
  if (lease.stage !== 'fact_check' || lease.articleId !== input.articleId || lease.revisionId !== input.revisionId || lease.inputHash !== input.inputHash) throw new Error('analysis_envelope_mismatch');
  if (!options.apiKey.trim() || !options.model.trim()) throw new Error('fact_check_backend_configuration_required');
  if (!lease.policySnapshot || lease.policySnapshot.promptVersion !== 'fact-check-v1' || lease.policySnapshot.model !== options.model) throw new Error('fact_check_policy_snapshot_unavailable');
  const prompt = await readFile(new URL('../../prompts/fact-check.md', import.meta.url), 'utf8');
  if (createHash('sha256').update(prompt).digest('hex') !== lease.policySnapshot.promptHash) throw new Error('fact_check_policy_snapshot_unavailable');
  const now = options.now ?? (() => new Date()), started = Date.now(), signal = options.signal ?? new AbortController().signal;
  const abort = () => { if (signal.aborted) throw abortReason(signal); if (Date.now() - started > JOB_LIMIT_MS) throw new Error('fact_check_timeout'); };
  abort();
  const packet = JSON.stringify({ revisionId: input.revisionId, inputHash: input.inputHash, metadata: input.metadata ?? {}, blocks: blocks(input.document) });
  if(Buffer.byteLength(packet,'utf8')>REQUEST_LIMIT_BYTES)throw new Error('fact_check_request_too_large');
  const body=JSON.stringify({ model: options.model, store: false, instructions: prompt,
      input: packet,
      tools: [{ type: 'web_search', search_context_size: 'medium', external_web_access: true }], tool_choice: 'required', max_tool_calls: 8,
      include: ['web_search_call.results', 'web_search_call.action.sources'],
      text: { format: { type: 'json_schema', name: 'fact_claims', strict: true, schema: CLAIM_SCHEMA } } });
  if(Buffer.byteLength(body,'utf8')>REQUEST_LIMIT_BYTES)throw new Error('fact_check_request_too_large');
  const requestController=new AbortController(),deadline=setTimeout(()=>requestController.abort(new Error('fact_check_request_timeout')),options.requestTimeoutMs ?? REQUEST_LIMIT_MS),onAbort=()=>requestController.abort(signal.reason);
  if(signal.aborted)onAbort();else signal.addEventListener('abort',onAbort,{once:true});
  let responseText:string;
  try {
    const response=await raceWithAbort((options.fetcher ?? fetch)('https://api.openai.com/v1/responses', { method: 'POST', signal:requestController.signal, headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' }, body }),requestController.signal);
    if (!response.ok) {
      if (response.status === 401) throw new Error('responses_authentication_failed');
      if (response.status === 429) {const header=response.headers.get('retry-after');const parsed=header?Number(header):NaN;const retry=Number.isFinite(parsed)?parsed:header?Math.max(0,Math.ceil((Date.parse(header)-Date.now())/1000)):undefined;throw new ProcessorHttpError(429,'responses_rate_limited',retry)}
      throw new Error('fact_check_search_unavailable');
    }
    responseText=await readBounded(response, requestController.signal);
  } catch(error) {
    if(signal.aborted)throw abortReason(signal);
    if(requestController.signal.aborted)throw abortReason(requestController.signal);
    throw error;
  } finally {clearTimeout(deadline);signal.removeEventListener('abort',onAbort)}
  let responseEnvelope:any;try{responseEnvelope=JSON.parse(responseText)}catch(error){if(error instanceof Error&&error.message==='fact_check_response_too_large')throw error;throw new Error('fact_check_invalid_response')}
  const rawUsage=responseEnvelope?.usage;
  if(rawUsage&&typeof rawUsage==='object'){
    const count=(value:unknown)=>Number.isSafeInteger(value)&&Number(value)>=0?Number(value):undefined;
    const inputTokens=count(rawUsage.input_tokens),outputTokens=count(rawUsage.output_tokens),
      cachedInputTokens=count(rawUsage.input_tokens_details&&typeof rawUsage.input_tokens_details==='object'?(rawUsage.input_tokens_details as Record<string,unknown>).cached_tokens:undefined);
    await options.onUsage?.({...(inputTokens===undefined?{}:{inputTokens}),...(outputTokens===undefined?{}:{outputTokens}),...(cachedInputTokens===undefined?{}:{cachedInputTokens}),
      status:inputTokens!==undefined&&outputTokens!==undefined&&cachedInputTokens!==undefined?'reported':'partial'});
  }
  const { candidates, receipts } = parseSearch(responseEnvelope);
  const allowed = new Map(receipts.map((r) => [r.url, r]));
  const textById = new Map(blocks(input.document).map((b) => [b.id, b.text]));
  const fetchedPages=new Map<string,SourceCapture|null>();
  const claims: FactClaim[] = [];
  for (const candidate of candidates) {
    abort();
    if (!candidate || typeof candidate !== 'object' || typeof candidate.blockId !== 'string' || typeof candidate.quote !== 'string' || !['contradicted', 'disputed', 'unverified'].includes(candidate.label) || typeof candidate.explanation !== 'string') continue;
    const sourceText = textById.get(candidate.blockId);
    if (!sourceText || exactQuoteCount(sourceText, candidate.quote) !== 1 || candidate.quote.length > MAX_QUOTE) continue;
    const evidence = [];
    for (const item of Array.isArray(candidate.evidence) ? candidate.evidence.slice(0, 4) : []) {
      const requestedUrl = urlKey(item?.url), receipt = allowed.get(requestedUrl);
      const quote = typeof item?.quote === 'string' ? item.quote.slice(0, MAX_QUOTE) : '';
      if (!receipt || !quote) { evidence.push({ requestedUrl, finalUrl: null, title: receipt?.title ?? '', quote, retrievalStatus: 'unavailable' as const, retrievedAt: now().toISOString() }); continue; }
      try {
        let fetched=fetchedPages.get(requestedUrl);
        if(fetched===undefined){
          if(fetchedPages.size>=MAX_URLS)throw new Error('fact_check_url_limit');
          fetched = await raceWithAbort((options.fetchPage ?? (async (url: string, fetchSignal: AbortSignal) => fetchSource(url, { includeImages: false, signal: fetchSignal })))(requestedUrl, signal), signal);
          fetchedPages.set(requestedUrl,fetched);
        }
        if(!fetched)throw new Error('fact_check_page_unavailable');
        const finalUrl = fetched.finalUrl ?? null; const matched = fetched.status !== null && fetched.status >= 200 && fetched.status < 300 && !!fetched.rawHtml && exactText(fetched, quote) !== null;
        evidence.push({ requestedUrl, finalUrl, title: receipt.title ?? '', quote, retrievalStatus: matched ? 'matched' as const : fetched.rawHtml ? 'mismatch' as const : 'unavailable' as const, retrievedAt: now().toISOString() });
      } catch (error) { if (signal.aborted) throw abortReason(signal); fetchedPages.set(requestedUrl,null); evidence.push({ requestedUrl, finalUrl: null, title: receipt.title ?? '', quote, retrievalStatus: 'unavailable' as const, retrievedAt: now().toISOString() }); }
    }
    const supported = evidence.some((e) => e.retrievalStatus === 'matched');
    claims.push({ blockId: candidate.blockId, quote: candidate.quote, label: candidate.label === 'unverified' || supported ? candidate.label : 'unverified', explanation: candidate.explanation.slice(0, 500), checkedAt: now().toISOString(), evidence });
  }
  abort();
  const result = { revisionId: input.revisionId, inputHash: input.inputHash, status: 'complete' as const, claims };
  return { ...result, provenance: { stage: 'fact_check', revisionId: input.revisionId, inputHash: input.inputHash, model: options.model, promptVersion: lease.policySnapshot.promptVersion, promptHash: lease.policySnapshot.promptHash, packetHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'), backend: 'responses_web_search', store: false, durationMs: Date.now() - started } };
}
