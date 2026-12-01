import { describe, expect, it, vi } from 'vitest';
import type { JobLease, SourceCapture } from '../../src/shared/contracts.ts';
import { createCaptureHandler } from '../../src/processor/capture.ts';
import { FetchError } from '../../src/processor/fetch.ts';
import type { LeasedCaptureInput, ProcessorClient } from '../../src/processor/main.ts';

const lease: JobLease = { id: 'capture-job', captureId: 'capture-id', articleId: null, revisionId: null, stage: 'capture', attempt: 1,
  leaseToken: 'token-0123456789-abcdefghij', leaseExpiresAt: '2026-11-30T00:10:00Z', inputHash: null };
const input = (values: Partial<LeasedCaptureInput> = {}): LeasedCaptureInput => ({ captureId: 'capture-id', submittedUrl: null, capturedAt: '2026-11-30T00:00:00Z', forwardedText: 'Cafe\u0301 😀', mediaJson: '[]', rawUpdateJson: '{"update_id":1,"message":{"forward_origin":{"type":"user"},"text":"Cafe\\u0301 😀"}}', ...values });
function clientFor(values: LeasedCaptureInput) {
  const published: Record<string, unknown>[] = [];
  const png = Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
  const client = { readCapture: vi.fn(async () => values), readTelegramMedia: vi.fn(async () => ({ bytes: png, contentType: 'image/png' })),
    publishSource: vi.fn(async (_lease, payload) => { published.push(payload); return true; }) } as unknown as ProcessorClient;
  return { client, published };
}

describe('serial capture stage', () => {
  it('publishes forwarded post text verbatim and retains its raw Telegram envelope separately', async () => {
    const { client, published } = clientFor(input());
    const fetch = vi.fn(async () => { throw new Error('forwarded posts are not recursively fetched'); });
    const handler = createCaptureHandler(client, { fetchSource: fetch });
    const result = await handler(lease, new AbortController().signal);
    expect(fetch).not.toHaveBeenCalled();
    expect(published[0].rawUpdateJson).toBe(input().rawUpdateJson);
    expect((published[0].document as { blocks: { text?: string }[] }).blocks[0].text).toBe('Cafe\u0301 😀');
    expect(result.published).toBe(true);
  });

  it('fetches a shared URL while retaining the personal note only in the original capture archive', async () => {
    const original = input({ submittedUrl: 'https://example.test/article?x=1', forwardedText: 'My note — https://example.test/article?x=1', rawUpdateJson: '{"update_id":2,"message":{"text":"My note — https://example.test/article?x=1"}}' });
    const { client, published } = clientFor(original);
    const fetch = vi.fn(async (url: string): Promise<SourceCapture> => ({ submittedUrl: url, finalUrl: url, status: 200, contentType: 'text/html', rawBytes: new TextEncoder().encode('<p>source</p>'), rawHtml: '<article><p>Source words.</p></article>', text: null, media: [], capturedAt: original.capturedAt }));
    await createCaptureHandler(client, { fetchSource: fetch as never })(lease, new AbortController().signal);
    expect(fetch).toHaveBeenCalledWith('https://example.test/article?x=1', { capturedAt: original.capturedAt, signal: expect.any(AbortSignal) });
    expect(published[0].rawUpdateJson).toContain('My note');
    expect((published[0].document as { blocks: { text?: string }[] }).blocks.some((block) => block.text?.includes('My note'))).toBe(false);
  });

  it('does not load more than thirty Telegram image assets and reports incomplete capture', async () => {
    const files = Array.from({ length: 32 }, (_, index) => ({ fileId: `file-${index}`, fileUniqueId: null, kind: 'photo', mimeType: null }));
    const { client, published } = clientFor(input({ mediaJson: JSON.stringify(files), forwardedText: 'Post text' }));
    await createCaptureHandler(client)(lease, new AbortController().signal);
    expect(client.readTelegramMedia).toHaveBeenCalledTimes(30);
    expect(published[0].media).toHaveLength(30);
    expect((published[0].document as { completeness: string }).completeness).toBe('incomplete');
  });

  it('publishes explicit incomplete state when a bounded source fetch is refused', async () => {
    const linked = input({ submittedUrl: 'https://example.test/large', forwardedText: null, rawUpdateJson: '{"update_id":3,"message":{"text":"https://example.test/large"}}' });
    const { client, published } = clientFor(linked);
    await createCaptureHandler(client, { fetchSource: async () => { throw new FetchError('response_too_large'); } })(lease, new AbortController().signal);
    expect((published[0].document as { completeness: string; warnings: string[] })).toMatchObject({ completeness: 'incomplete', warnings: ['response_too_large'] });
    expect(published[0].rawHtmlBase64).toBeNull();
  });

  it('keeps unknown linked-page author/date null but preserves known forward-origin attribution', async () => {
    const linked = input({ submittedUrl: 'https://example.test/post', forwardedText: null, rawUpdateJson: '{"message":{"text":"https://example.test/post","from":{"first_name":"Reader"},"date":123}}' });
    const linkedClient = clientFor(linked);
    await createCaptureHandler(linkedClient.client, { fetchSource: async () => ({ submittedUrl: linked.submittedUrl, finalUrl: linked.submittedUrl, status: 200, contentType: 'text/html', rawBytes: new Uint8Array(), rawHtml: '<article><p>Linked page body.</p></article>', text: null, media: [], capturedAt: linked.capturedAt }), extractDocument: () => ({ blocks: [{ id: 'p1', type: 'paragraph', text: 'Linked page body.' }], completeness: 'complete', sourceMetadata: { title: 'Linked page', author: null, siteName: null, publishedAt: null } }) })(lease, new AbortController().signal);
    expect(linkedClient.published[0]).toMatchObject({ author: null, publishedAt: null, sourceName: null });

    const forwarded = input({ forwardedText: 'Forwarded words.', rawUpdateJson: JSON.stringify({ message: { text: 'Forwarded words.', forward_origin: { type: 'channel', chat: { title: 'Original channel' }, author_signature: 'Original author', date: 1_700_000_000 } } }) });
    const forwardedClient = clientFor(forwarded);
    await createCaptureHandler(forwardedClient.client)(lease, new AbortController().signal);
    expect(forwardedClient.published[0]).toMatchObject({ sourceName: 'Original channel', author: 'Original author', publishedAt: new Date(1_700_000_000 * 1000).toISOString() });
  });

  it('keeps only Telegram text_link targets in the typed block and keeps them out of note rewriting', async () => {
    const value = input({ forwardedText: 'Read next', rawUpdateJson: JSON.stringify({ message: { text: 'Read next', entities: [{ type: 'text_link', offset: 5, length: 4, url: 'https://example.test/next' }], forward_origin: { type: 'hidden_user', sender_user_name: 'Unknown source', date: 100 } } }) });
    const { client, published } = clientFor(value);
    await createCaptureHandler(client)(lease, new AbortController().signal);
    expect((published[0].document as { blocks: { links?: unknown[] }[] }).blocks[0].links).toEqual([{ exactText: 'next', url: 'https://example.test/next', start: 5, end: 9 }]);
  });

  it('keeps supplied caption and photo readable when the linked body is blocked, with honest metadata', async () => {
    const value=input({submittedUrl:'https://example.test/private',forwardedText:'My field notes 😀 https://example.test/private',mediaJson:JSON.stringify([{fileId:'photo',fileUniqueId:null,kind:'photo',mimeType:null}]),rawUpdateJson:JSON.stringify({message:{caption:'My field notes 😀 https://example.test/private',caption_entities:[{type:'url',offset:20,length:27}],photo:[{file_id:'photo'}],from:{first_name:'Sender'},date:123}})});
    const {client,published}=clientFor(value);const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
    (client.readTelegramMedia as ReturnType<typeof vi.fn>).mockResolvedValue({bytes:png,contentType:'image/png'});
    await createCaptureHandler(client,{fetchSource:async(url,options)=>({submittedUrl:url,finalUrl:url,status:403,contentType:'text/html',rawBytes:null,rawHtml:null,text:null,media:[],capturedAt:options?.capturedAt??value.capturedAt,incompleteReason:'source_blocked'})})(lease,new AbortController().signal);
    const payload=published[0];const document=payload.document as {blocks:{type:string;text?:string;objectKey?:string;caption?:string;sourceUrl?:string|null}[];completeness:string;warnings:string[];sourceMetadata?:unknown;captureKind:string};
    expect(document.blocks.find(block=>block.text)?.text).toBe('My field notes 😀 https://example.test/private');
    expect(document.blocks.find(block=>block.type==='image')).toMatchObject({objectKey:'telegram-image-1',caption:'My field notes 😀 https://example.test/private'});
    expect(document).toMatchObject({completeness:'incomplete',warnings:['source_blocked'],captureKind:'supplied_fallback'});
    expect(payload.author).toBeNull();expect(payload.publishedAt).toBeNull();expect(payload.sourceName).toBeNull();
    expect((payload.media as {id:string;base64:string}[])[0].id).toBe('telegram-image-1');
  });

  it('uses supplied caption and photo when HTTP-200 login HTML has no readable body',async()=>{
    const caption='My exact 😀 supplied post https://www.linkedin.com/posts/example';
    const value=input({submittedUrl:'https://www.linkedin.com/posts/example',forwardedText:caption,mediaJson:JSON.stringify([{fileId:'photo',fileUniqueId:null,kind:'photo',mimeType:null}]),rawUpdateJson:JSON.stringify({message:{caption,caption_entities:[{type:'url',offset:caption.indexOf('https://'),length:'https://www.linkedin.com/posts/example'.length}],photo:[{file_id:'photo'}],from:{first_name:'Sender'},date:123}})});
    const {client,published}=clientFor(value);
    await createCaptureHandler(client,{fetchSource:async(url,options)=>({submittedUrl:url,finalUrl:url,status:200,contentType:'text/html',rawBytes:new TextEncoder().encode('<html><body>Sign in to LinkedIn</body></html>'),rawHtml:'<html><body>Sign in to LinkedIn</body></html>',text:null,media:[],capturedAt:options?.capturedAt??value.capturedAt})})(lease,new AbortController().signal);
    const payload=published[0];const document=payload.document as {blocks:{type:string;text?:string;objectKey?:string;caption?:string}[];completeness:string;warnings:string[];captureKind:string};
    expect(payload.rawUpdateJson).toBe(value.rawUpdateJson);expect(payload.rawHtmlBase64).toBe(btoa('<html><body>Sign in to LinkedIn</body></html>'));
    expect(document).toMatchObject({completeness:'incomplete',warnings:['source_blocked'],captureKind:'supplied_fallback'});
    expect(document.blocks[0]).toMatchObject({text:caption,links:[{exactText:'https://www.linkedin.com/posts/example',url:'https://www.linkedin.com/posts/example',start:caption.indexOf('https://'),end:caption.length}]});
    expect(document.blocks[1]).toMatchObject({type:'image',objectKey:'telegram-image-1',caption});
    expect(payload.author).toBeNull();expect(payload.publishedAt).toBeNull();expect(payload.sourceName).toBeNull();
  });

  it('treats explicit unforwarded /post as supplied text and rebases Unicode Telegram entities',async()=>{
    const body='😀 Personal post links to https://example.test/story';const text=`/post ${body}`;const rawUpdateJson=JSON.stringify({message:{text,entities:[{type:'url',offset:text.indexOf('https://'),length:'https://example.test/story'.length}]}});
    const value=input({submittedUrl:'https://example.test/story',forwardedText:text,rawUpdateJson});const {client,published}=clientFor(value);const fetch=vi.fn();
    await createCaptureHandler(client,{fetchSource:fetch as never})(lease,new AbortController().signal);
    const document=published[0].document as {blocks:{text?:string;links?:unknown[]}[];captureKind:string};
    expect(fetch).not.toHaveBeenCalled();expect(published[0].rawUpdateJson).toBe(rawUpdateJson);expect(document.captureKind).toBe('telegram_post');
    expect(document.blocks[0]).toMatchObject({text:body,links:[{exactText:'https://example.test/story',url:'https://example.test/story',start:body.indexOf('https://'),end:body.length}]});
  });

  it('does not strip /post from a forwarded source post',async()=>{
    const text='/post this is the original forwarded wording';const value=input({forwardedText:text,rawUpdateJson:JSON.stringify({message:{text,forward_origin:{type:'channel',chat:{title:'Source'}}}})});const {client,published}=clientFor(value);
    await createCaptureHandler(client)(lease,new AbortController().signal);
    expect((published[0].document as {blocks:{text?:string}[]}).blocks[0].text).toBe(text);
  });

  it('keeps fetched article prose when only a retained image fails', async () => {
    const value=input({submittedUrl:'https://example.test/story',forwardedText:'Personal note https://example.test/story',rawUpdateJson:JSON.stringify({message:{text:'Personal note https://example.test/story'}})});
    const {client,published}=clientFor(value);
    await createCaptureHandler(client,{fetchSource:async(url,options)=>({submittedUrl:url,finalUrl:url,status:200,contentType:'text/html',rawBytes:new TextEncoder().encode('<html>'),rawHtml:'<article><p>The fetched story remains the source.</p><img src="https://images.example/nope.png"></article>',text:null,media:[],capturedAt:options?.capturedAt??value.capturedAt,incompleteReason:'one_or_more_images_unavailable'})})(lease,new AbortController().signal);
    const document=published[0].document as {blocks:{type:string;text?:string;objectKey?:string}[];captureKind:string};
    expect(document.blocks.find(block=>block.text)?.text).toBe('The fetched story remains the source.');expect(document.captureKind).toBe('fetched_link');
    expect(document.blocks.some(block=>block.text?.includes('Personal note'))).toBe(false);
  });

  it('preserves a supplied photo for a bare blocked link without presenting the URL as article prose',async()=>{
    const url='https://example.test/private';const value=input({submittedUrl:url,forwardedText:url,mediaJson:JSON.stringify([{fileId:'photo',fileUniqueId:null,kind:'photo',mimeType:null}]),rawUpdateJson:JSON.stringify({message:{text:url,photo:[{file_id:'photo'}]}})});
    const {client,published}=clientFor(value);const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
    (client.readTelegramMedia as ReturnType<typeof vi.fn>).mockResolvedValue({bytes:png,contentType:'image/png'});
    await createCaptureHandler(client,{fetchSource:async(link,options)=>({submittedUrl:link,finalUrl:link,status:403,contentType:'text/html',rawBytes:null,rawHtml:null,text:null,media:[],capturedAt:options?.capturedAt??value.capturedAt,incompleteReason:'source_blocked'})})(lease,new AbortController().signal);
    const document=published[0].document as {blocks:{type:string;text?:string;objectKey?:string}[];completeness:string};
    expect(document.blocks).toEqual([{id:'telegram-image-1',type:'image',objectKey:'telegram-image-1',alt:null,caption:null,sourceUrl:null}]);
    expect(document.completeness).toBe('incomplete');
  });

  it('caps aggregate image wire bytes during collection and publishes readable incomplete content', async () => {
    const files = Array.from({ length: 3 }, (_, index) => ({ fileId: `large-${index}`, fileUniqueId: null, kind: 'photo', mimeType: null }));
    const value = input({ mediaJson: JSON.stringify(files), forwardedText: 'The post stays readable.' });
    const { client, published } = clientFor(value);
    const eightMiB = new Uint8Array(8 * 1024 * 1024); eightMiB.set([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
    (client.readTelegramMedia as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ bytes: eightMiB, contentType: 'image/png' }));
    await createCaptureHandler(client)(lease, new AbortController().signal);
    const payload = published[0]; const assets = payload.media as Record<string, unknown>[];
    expect(assets).toHaveLength(2);
    expect(assets.every((asset) => !('bytes' in asset))).toBe(true);
    expect(assets.reduce((sum, asset) => sum + String(asset.base64).length, 0)).toBeLessThanOrEqual(28 * 1024 * 1024);
    expect((payload.document as { completeness: string }).completeness).toBe('incomplete');
    expect((payload.document as { blocks: { text?: string }[] }).blocks[0].text).toBe('The post stays readable.');
  });
});
