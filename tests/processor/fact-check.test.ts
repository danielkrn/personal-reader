import { describe, expect, it, vi } from 'vitest';
import type { JobLease, SourceCapture } from '../../src/shared/contracts.ts';
import { FACT_CHECK_PROMPT_HASH } from '../../src/shared/reader-policy.ts';
import { exactQuoteCount } from '../../src/shared/analysis.ts';
import { runFactCheck } from '../../src/processor/fact-check.ts';

const input = { articleId:'a1', revisionId:'v1', inputHash:'source-hash', metadata:{publishedAt:'2020-01-01'}, document:{blocks:[{id:'p1',type:'paragraph' as const,text:'As of 2020, the city had 5 bridges, the author says.'}]}};
const lease:JobLease={id:'j1',captureId:null,articleId:'a1',revisionId:'v1',inputHash:'source-hash',stage:'fact_check',attempt:1,leaseToken:'x'.repeat(24),leaseExpiresAt:new Date(Date.now()+600000).toISOString(),policySnapshot:{version:'reader-fact-check-v1',promptVersion:'fact-check-v1',promptHash:FACT_CHECK_PROMPT_HASH,categories:[],preferences:[],model:'fixture-model'}};
const candidate={blockId:'p1',quote:'As of 2020, the city had 5 bridges, the author says.',label:'contradicted',explanation:'A dated public record lists four bridges for 2020.',evidence:[{url:'https://public.example/report',quote:'The 2020 register records four bridges.'}]};
function modelFetch(claims:unknown[], receipts:[string,string][]=[['https://public.example/report','Public report']], usage?:unknown) {
  return vi.fn(async (_url:string|URL|Request,init?:RequestInit)=>{
    const body=JSON.parse(String(init?.body));
    expect(body).toMatchObject({model:'fixture-model',store:false,tool_choice:'required',tools:[{type:'web_search',search_context_size:'medium',external_web_access:true}],max_tool_calls:8});
    expect(body.input).toContain('As of 2020'); expect(body.input).not.toContain('other article');
    expect(body).not.toHaveProperty('previous_response_id'); expect(body).not.toHaveProperty('conversation');
    const sources=receipts.map(([url,title])=>({url,title}));
    return Response.json({status:'completed',...(usage?{usage}:{}),output:[{type:'web_search_call',status:'completed',action:{sources}},{type:'message',content:[{type:'output_text',text:JSON.stringify({claims})}]}]});
  });
}
const sourcePage:SourceCapture={submittedUrl:'https://public.example/report',finalUrl:'https://public.example/report',status:200,contentType:'text/html',rawBytes:null,rawHtml:'<html><head><title>Public report</title></head><body><article><h1>Public report</h1><p>The 2020 register records four bridges.</p><img src="https://public.example/chart.png"></article></body></html>',text:null,media:[],capturedAt:'2026-11-30T00:00:00.000Z'};

describe('restricted factual assessments',()=>{
  it('accepts an exact source excerpt only from a search receipt and text-only public retrieval',async()=>{
    const fetcher=modelFetch([candidate]); const fetchPage=vi.fn(async()=>sourcePage);
    const result=await runFactCheck(input,lease,{apiKey:'fixture-key',model:'fixture-model',fetcher:fetcher as unknown as typeof fetch,fetchPage,now:()=>new Date('2026-11-30T12:00:00.000Z')});
    expect(fetcher).toHaveBeenCalledOnce(); expect(fetchPage).toHaveBeenCalledWith('https://public.example/report',expect.any(AbortSignal));
    expect(result.claims[0]).toMatchObject({blockId:'p1',quote:candidate.quote,label:'contradicted',checkedAt:'2026-11-30T12:00:00.000Z'});
    expect(result.claims[0].evidence[0]).toMatchObject({requestedUrl:'https://public.example/report',finalUrl:'https://public.example/report',retrievalStatus:'matched'});
    expect(result.provenance).toMatchObject({backend:'responses_web_search',store:false,promptHash:FACT_CHECK_PROMPT_HASH});
  });

  it('records nested cached input usage exactly and leaves absent cache usage unknown',async()=>{
    const onUsage=vi.fn();
    await runFactCheck(input,lease,{apiKey:'fixture-key',model:'fixture-model',fetcher:modelFetch([candidate],[['https://public.example/report','Public report']],
      {input_tokens:100,output_tokens:20,input_tokens_details:{cached_tokens:30}}) as unknown as typeof fetch,fetchPage:async()=>sourcePage,onUsage});
    expect(onUsage).toHaveBeenCalledOnce();expect(onUsage).toHaveBeenCalledWith({inputTokens:100,outputTokens:20,cachedInputTokens:30,status:'reported'});
    const partial=vi.fn();
    await runFactCheck(input,lease,{apiKey:'fixture-key',model:'fixture-model',fetcher:modelFetch([candidate],[['https://public.example/report','Public report']],
      {input_tokens:100,output_tokens:20}) as unknown as typeof fetch,fetchPage:async()=>sourcePage,onUsage:partial});
    expect(partial).toHaveBeenCalledWith({inputTokens:100,outputTokens:20,status:'partial'});
  });

  it('does not mark opinions as lies and downgrades an unavailable source excerpt to unverified',async()=>{
    const opinion={...candidate,label:'unverified',quote:'As of 2020, the city had 5 bridges, the author says.'};
    const result=await runFactCheck(input,lease,{apiKey:'fixture-key',model:'fixture-model',fetcher:modelFetch([opinion]) as unknown as typeof fetch,fetchPage:async()=>{throw new Error('blocked')}});
    expect(result.claims[0].label).toBe('unverified'); expect(result.claims[0].evidence[0].retrievalStatus).toBe('unavailable');
  });

  it('does not trust a model citation URL absent from actual search receipts',async()=>{
    const result=await runFactCheck(input,lease,{apiKey:'fixture-key',model:'fixture-model',fetcher:modelFetch([candidate],[['https://public.example/other','Other result']]) as unknown as typeof fetch,fetchPage:vi.fn()});
    expect(result.claims[0].label).toBe('unverified'); expect(result.claims[0].evidence[0].retrievalStatus).toBe('unavailable');
  });

  it('sends opinion, negation, historical, as-of and attribution context without treating fixtures as accuracy evidence',async()=>{
    const contextInput={...input,metadata:{publishedAt:'2019-04-02'},document:{blocks:[
      {id:'opinion',type:'paragraph' as const,text:'In my view, this is the best bridge in the region.'},
      {id:'negation',type:'paragraph' as const,text:'The report does not say the bridge was closed.'},
      {id:'historical',type:'paragraph' as const,text:'In 1998, the old crossing was dismantled.'},
      {id:'asof',type:'paragraph' as const,text:'As of 2020, the city listed five bridges.'},
      {id:'attribution',type:'paragraph' as const,text:'The mayor said the new bridge would open in spring.'},
    ]}};
    const claims=['opinion','negation','historical','asof','attribution'].map((blockId)=>({blockId,quote:contextInput.document.blocks.find((b)=>b.id===blockId)!.text,label:'unverified',explanation:'No matching evidence was recovered.',evidence:[]}));
    let packet='';
    const fetcher=vi.fn(async (_url:string|URL|Request,init?:RequestInit)=>{const body=JSON.parse(String(init?.body));packet=JSON.stringify(body.input);return Response.json({status:'completed',output:[{type:'web_search_call',status:'completed',action:{sources:[{url:'https://context.example/receipt',title:'Context search receipt'}]}},{type:'message',content:[{type:'output_text',text:JSON.stringify({claims})}]}]});});
    const result=await runFactCheck(contextInput,lease,{apiKey:'fixture-key',model:'fixture-model',fetcher:fetcher as unknown as typeof fetch});
    for(const phrase of ['In my view','does not say','In 1998','As of 2020','The mayor said','2019-04-02'])expect(packet).toContain(phrase);
    expect(result.claims.map((claim)=>claim.label)).toEqual(['unverified','unverified','unverified','unverified','unverified']);
    expect(result.claims.map((claim)=>claim.blockId)).toEqual(['opinion','negation','historical','asof','attribution']);
  });

  it('rejects stale revisions and fails closed without search-call receipts',async()=>{
    const fetcher=modelFetch([candidate],[]);
    await expect(runFactCheck(input,{...lease,revisionId:'stale'},{apiKey:'fixture-key',model:'fixture-model',fetcher:fetcher as unknown as typeof fetch})).rejects.toThrow('analysis_envelope_mismatch');
    await expect(runFactCheck(input,lease,{apiKey:'fixture-key',model:'fixture-model',fetcher:fetcher as unknown as typeof fetch})).rejects.toThrow('fact_check_missing_search_receipt');
  });

  it('aborts a stalled provider body when the lease signal is cancelled',async()=>{
    const controller=new AbortController();let canceled=false;let bodyStarted!:()=>void;const started=new Promise<void>(resolve=>{bodyStarted=resolve});
    const body=new ReadableStream<Uint8Array>({pull(){bodyStarted();return new Promise<void>(()=>{})},cancel(){canceled=true}},{highWaterMark:0});
    const fetcher=vi.fn(async()=>new Response(body,{status:200}));
    const pending=runFactCheck(input,lease,{apiKey:'fixture-key',model:'fixture-model',fetcher:fetcher as unknown as typeof fetch,signal:controller.signal});
    await started;controller.abort(new Error('lease_lost'));
    await expect(pending).rejects.toThrow('lease_lost');expect(canceled).toBe(true);
  });

  it('enforces the provider deadline through a stalled response body',async()=>{
    let canceled=false;let bodyStarted!:()=>void;const started=new Promise<void>(resolve=>{bodyStarted=resolve});
    const body=new ReadableStream<Uint8Array>({pull(){bodyStarted();return new Promise<void>(()=>{})},cancel(){canceled=true}},{highWaterMark:0});
    const fetcher=vi.fn(async()=>new Response(body,{status:200}));
    await expect(runFactCheck(input,lease,{apiKey:'fixture-key',model:'fixture-model',fetcher:fetcher as unknown as typeof fetch,requestTimeoutMs:20})).rejects.toThrow('fact_check_request_timeout');
    await started;expect(canceled).toBe(true);
  });

  it('enforces an overall job deadline while evidence retrieval is stalled',async()=>{
    let evidenceSignal!:AbortSignal;
    const fetchPage=vi.fn((_url:string,signal:AbortSignal)=>{evidenceSignal=signal;return new Promise<SourceCapture>(()=>{})});
    await expect(runFactCheck(input,lease,{apiKey:'fixture-key',model:'fixture-model',fetcher:modelFetch([candidate]) as unknown as typeof fetch,fetchPage,jobTimeoutMs:25})).rejects.toThrow('fact_check_timeout');
    expect(evidenceSignal.aborted).toBe(true);
  });

  it('counts overlapping exact quote anchors as ambiguous',()=>expect(exactQuoteCount('aaaa','aaa')).toBe(2));
});
