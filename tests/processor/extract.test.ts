import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SourceCapture } from '../../src/shared/contracts.ts';
import { extractDocument } from '../../src/processor/extract.ts';
import { fetchSource } from '../../src/processor/fetch.ts';

const fixture = (name: string) => readFileSync(resolve('tests/processor/fixtures', name), 'utf8');
const capture = (values: Partial<SourceCapture> = {}): SourceCapture => ({ submittedUrl: 'https://example.test/article?ref=a', finalUrl: 'https://example.test/article?ref=a', status: 200, contentType: 'text/html', rawBytes: null, rawHtml: fixture('normal-article.html'), text: null, media: [], capturedAt: '2026-11-30T00:00:00.000Z', ...values });
const textOf = (block: import('../../src/shared/contracts.ts').ArticleBlock) => 'text' in block ? block.text : '';

describe('verbatim source extraction', () => {
  it('preserves repeated exact paragraph text, image caption association and safe links', () => {
    const doc = extractDocument(capture());
    expect(doc.blocks.filter((b) => b.type === 'paragraph').map(textOf)).toEqual(['Repeated phrase. Repeated phrase.', 'Visible text with useful link.']);
    expect(doc.blocks.find((b) => b.type === 'paragraph' && b.text.includes('useful'))).toMatchObject({ links: [{ exactText: 'useful link', url: 'https://example.test/next' }] });
    expect(doc.blocks.find((b) => b.type === 'image')).toMatchObject({ type: 'image', alt: 'A lake', caption: 'Morning light', width: 1200, height: 800 });
    expect(doc.blocks.filter((b) => b.type === 'quote').map(textOf)).toEqual(['“Same quote.”', '“Same quote.”']);
    expect(doc.sourceMetadata).toMatchObject({ title: 'Exact title', author: 'A. Author', publishedAt: '2025-03-04' });
    expect(doc.blocks.some((b) => textOf(b).includes('evil'))).toBe(false);
    expect(doc.completeness).toBe('complete');
  });

  it('keeps Telegram wording, emoji, decomposed Unicode, and media captions unchanged', () => {
    const text = 'First line 😀\nCafe\u0301 stays decomposed.\n\nRepeated quote: “same”';
    const doc = extractDocument(capture({ rawHtml: null, text, media: [{ id: 'media-1', bytes: new Uint8Array([1]), contentType: 'image/jpeg', caption: 'Original caption', alt: null, sourceUrl: null }] }));
    expect(doc.blocks.slice(0, 2).map(textOf)).toEqual(['First line 😀\nCafe\u0301 stays decomposed.', 'Repeated quote: “same”']);
    expect(doc.blocks.at(-1)).toMatchObject({ type: 'image', caption: 'Original caption' });
  });

  it('marks login-only and missing content as incomplete without inventing text', () => {
    const blocked = extractDocument(capture({ rawHtml: fixture('blocked-linkedin.html'), submittedUrl: 'https://www.linkedin.com/posts/example', finalUrl: 'https://www.linkedin.com/posts/example' }));
    expect(blocked).toMatchObject({ blocks: [], completeness: 'incomplete', warnings: ['source_blocked'] });
    expect(extractDocument(capture({ rawHtml: null, incompleteReason: 'source_blocked' }))).toMatchObject({ blocks: [], completeness: 'incomplete' });
  });

  it('keeps absent author and date unknown', () => {
    const doc = extractDocument(capture({ rawHtml: fixture('no-metadata.html') }));
    expect(doc.sourceMetadata).toMatchObject({ author: null, publishedAt: null });
    const body = doc.blocks.find((block) => block.type === 'paragraph');
    expect(body ? textOf(body) : '').toContain('No author or publication date is present.');
  });

  it('preserves ordered unwrapped text, inline and repeated figure images, sanitized scripts, and links on titles and lists', () => {
    const html = `<!doctype html><article><h1><a href="/title">Linked title</a></h1><script>secret script text</script><style>.secret { color: red; }</style>Unwrapped <a href="/first">opening link</a><p>Before <img src="/inline.png" alt="Inline"> after.</p><figure><img src="/figure-one.jpg" alt="One"><img src="/figure-two.jpg" alt="Two"><figcaption>Two image caption</figcaption></figure><h2><a href="/heading">Heading link</a></h2><ul><li>Read <a href="/chapter">next chapter</a></li></ul></article>`;
    const doc = extractDocument(capture({ rawHtml: html }));
    expect(doc.blocks.map((block) => block.type === 'image' ? `image:${block.alt}:${block.caption}` : block.type === 'list' ? block.items.join(' ') : textOf(block))).toEqual([
      'Linked title', 'Unwrapped opening link', 'Before ', 'image:Inline:null', ' after.', 'image:One:Two image caption', 'image:Two:Two image caption', 'Heading link', 'Read next chapter',
    ]);
    expect(doc.blocks.find((block) => block.type === 'heading' && block.text === 'Linked title')).toMatchObject({ links: [{ exactText: 'Linked title', url: 'https://example.test/title' }] });
    expect(doc.blocks.find((block) => block.type === 'heading' && block.text === 'Heading link')).toMatchObject({ links: [{ exactText: 'Heading link', url: 'https://example.test/heading' }] });
    expect(doc.blocks.find((block) => block.type === 'list')).toMatchObject({ links: [{ exactText: 'next chapter', url: 'https://example.test/chapter' }] });
    expect(JSON.stringify(doc)).not.toContain('secret ');
  });

  it('retains useful article-local header, aside, and footer text and onward links while excluding scripts and styles', () => {
    const html = `<!doctype html><article><h1>Prototype notes</h1><header><p>I nearly gave up after the third failed prototype.</p><a href="/notes">Lab notes and data</a></header><p>The final version worked.</p><aside><p>For more detail, read <a href="/part-two">part two</a>.</p></aside><footer><p>Field notes from the workshop.</p></footer><script>tracking payload</script><style>.tracking { display:none }</style></article>`;
    const doc = extractDocument(capture({ rawHtml: html }));
    const paragraphs = doc.blocks.filter((block) => block.type === 'paragraph');
    expect(paragraphs.map(textOf)).toContain('I nearly gave up after the third failed prototype.');
    expect(paragraphs.map(textOf)).toContain('For more detail, read part two.');
    expect(paragraphs.map(textOf)).toContain('Field notes from the workshop.');
    expect(doc.blocks.find((block) => block.type === 'paragraph' && block.text.includes('part two'))).toMatchObject({ links: [{ exactText: 'part two', url: 'https://example.test/part-two' }] });
    expect(doc.blocks.find((block) => block.type === 'paragraph' && block.text.includes('Lab notes'))).toMatchObject({ links: [{ exactText: 'Lab notes and data', url: 'https://example.test/notes' }] });
    expect(JSON.stringify(doc)).not.toMatch(/tracking payload|tracking \{/);
    expect(doc.completeness).toBe('complete');
  });

  it('maps Telegram entity offsets to repeated text block links without losing link targets', () => {
    const text = 'Read next\n\nRead next';
    const doc = extractDocument(capture({ rawHtml: null, text, links: [{ exactText: 'next', url: 'https://example.test/one', start: 5, end: 9 }, { exactText: 'next', url: 'https://example.test/two', start: 16, end: 20 }] }));
    expect(doc.blocks.filter((block) => block.type === 'paragraph')).toMatchObject([
      { text: 'Read next', links: [{ exactText: 'next', url: 'https://example.test/one', start: 5, end: 9 }] },
      { text: 'Read next', links: [{ exactText: 'next', url: 'https://example.test/two', start: 5, end: 9 }] },
    ]);
  });

  it('preserves distinct verified HTML link occurrences, including UTF-16 offsets and per-list-item ranges',()=>{
    const html='<article><p>😀 The report appears here; then <a href="/one">the report</a> and <a href="/two">the report</a>. <a href="javascript:alert(1)">unsafe</a></p><ul><li>Read <a href="/a">the report</a></li><li>Then <a href="/b">the report</a></li></ul></article>';
    const doc=extractDocument(capture({rawHtml:html}));
    const paragraph=doc.blocks.find(block=>block.type==='paragraph'&&block.text.includes('unsafe'))!;
    if(paragraph.type==='paragraph'){
      expect(paragraph.links).toEqual([{exactText:'the report',url:'https://example.test/one',start:33,end:43},{exactText:'the report',url:'https://example.test/two',start:48,end:58}]);
      expect(paragraph.text.slice(paragraph.links![0].start,paragraph.links![0].end)).toBe('the report');
      expect(JSON.stringify(paragraph.links)).not.toContain('javascript:');
    }
    const list=doc.blocks.find(block=>block.type==='list');
    expect(list).toMatchObject({items:['Read the report','Then the report'],links:[{url:'https://example.test/a',start:5,end:15,itemIndex:0},{url:'https://example.test/b',start:5,end:15,itemIndex:1}]});
  });

  it('keeps same-label heading and same-item list destinations at their exact UTF-16 occurrences',()=>{
    const html='<article><h2>😀 the report before <a href="/one">the report</a> then <a href="/two">the report</a></h2><ul><li>😀 the report plain, then <a href="/three">the report</a> and <a href="/four">the report</a></li></ul></article>';
    const doc=extractDocument(capture({rawHtml:html}));
    const heading=doc.blocks.find(block=>block.type==='heading')!;
    const list=doc.blocks.find(block=>block.type==='list')!;
    expect(heading).toMatchObject({text:'😀 the report before the report then the report',links:[
      {exactText:'the report',url:'https://example.test/one',start:21,end:31},
      {exactText:'the report',url:'https://example.test/two',start:37,end:47},
    ]});
    expect(list).toMatchObject({items:['😀 the report plain, then the report and the report'],links:[
      {exactText:'the report',url:'https://example.test/three',start:26,end:36,itemIndex:0},
      {exactText:'the report',url:'https://example.test/four',start:41,end:51,itemIndex:0},
    ]});
  });
});

describe('safe source fetch', () => {
  it('rechecks redirects and pins the vetted public address into the transport', async () => {
    const urls: string[] = []; const pinned: string[] = [];
    const capture = await fetchSource('https://example.test/start', {
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      request: async (url, address) => { urls.push(url.href); pinned.push(address.address); return urls.length === 1 ? { status: 302, headers: { location: '/story', 'content-type': 'text/html' }, bytes: new Uint8Array() } : { status: 200, headers: { 'content-type': 'text/html; charset=windows-1252' }, bytes: Uint8Array.from(Array.from('<article>caf\u00e9</article>', (char) => char === 'é' ? 0xe9 : char.charCodeAt(0))) }; },
    });
    expect(urls).toEqual(['https://example.test/start', 'https://example.test/story']);
    expect(pinned).toEqual(['93.184.216.34', '93.184.216.34']);
    expect(capture.rawHtml).toContain('café');
    expect(capture.submittedUrl).toBe('https://example.test/start');
  });

  it('downloads only the article image bytes and restores their caption association', async () => {
    const png = Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]); let requests = 0;
    const source = await fetchSource('https://example.test/story', { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async () => {
      requests++;
      return requests === 1 ? { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, bytes: new TextEncoder().encode(fixture('normal-article.html')) }
        : { status: 200, headers: { 'content-type': 'image/png' }, bytes: png };
    } });
    const image = extractDocument(source).blocks.find((block) => block.type === 'image');
    expect(source.media).toHaveLength(1);
    expect(source.media[0].bytes).toEqual(png);
    expect(image).toMatchObject({ type: 'image', objectKey: 'image-1', alt: 'A lake', caption: 'Morning light', sourceUrl: 'https://example.test/photo.jpg' });
  });

  it('fetches exactly retained local header, aside, and footer images and reports a failed retained image',async()=>{
    const png=Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);const urls:string[]=[];
    const html='<main><nav><img src="https://images.example/nav.png"></nav><header><img src="https://images.example/header.png"><p>Header text.</p></header><p>Story body.</p><aside><figure><img src="https://images.example/aside.png"><figcaption>Useful aside.</figcaption></figure></aside><footer><img src="https://images.example/footer.png"></footer></main>';
    const source=await fetchSource('https://example.test/story',{resolve:async()=>[{address:'93.184.216.34',family:4}],request:async(url)=>{
      if(url.pathname==='/story')return{status:200,headers:{'content-type':'text/html'},bytes:new TextEncoder().encode(html)};
      urls.push(url.href);return url.pathname==='/aside.png'?{status:403,headers:{'content-type':'image/png'},bytes:new Uint8Array()}:{status:200,headers:{'content-type':'image/png'},bytes:png};
    }});
    expect(urls).toEqual(['https://images.example/header.png','https://images.example/aside.png','https://images.example/footer.png']);
    const doc=extractDocument(source);expect(doc.blocks.filter(block=>block.type==='image')).toHaveLength(3);
    expect(doc.blocks.filter(block=>block.type==='image')).toMatchObject([{objectKey:'image-1'},{objectKey:'',caption:'Useful aside.'},{objectKey:'image-3'}]);
    expect(source.incompleteReason).toBe('one_or_more_images_unavailable');
    expect(doc.completeness).toBe('incomplete');
  });

  it('rejects private resolutions and does not follow a redirect to a private destination', async () => {
    await expect(fetchSource('http://localhost/', { resolve: async () => [{ address: '127.0.0.1', family: 4 }], request: async () => { throw new Error('must not connect'); } })).rejects.toMatchObject({ code: 'unsafe_destination' });
    let calls = 0;
    await expect(fetchSource('https://example.test/', { resolve: async (host) => host === 'example.test' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '10.0.0.1', family: 4 }], request: async () => { calls++; return { status: 302, headers: { location: 'http://router.local/' }, bytes: new Uint8Array() }; } })).rejects.toMatchObject({ code: 'unsafe_destination' });
    expect(calls).toBe(1);
  });
});
