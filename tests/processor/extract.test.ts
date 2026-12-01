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

  it('keeps mixed image and text order inside lists and figures', () => {
    const html = '<article><h1>Illustrated post</h1><ol start="4"><li><a href="/guide"><span>Before <img data-src="/step.png" alt="Step diagram"> after the image</span></a></li><li value="9">Next step</li><li>Third step</li></ol><figure>Opening note <img src="/figure.jpg" alt="Figure illustration"> closing note<figcaption>Figure caption</figcaption></figure></article>';
    const doc = extractDocument(capture({ rawHtml: html }));
    expect(doc.blocks.map((block) => block.type === 'image' ? `image:${block.sourceUrl}` : block.type === 'list' ? `list:${block.items.join('|')}` : textOf(block))).toEqual([
      'Illustrated post', 'list:Before', 'image:https://example.test/step.png', 'list:after the image', 'list:Next step|Third step', 'Opening note ', 'image:https://example.test/figure.jpg', ' closing note',
    ]);
    expect(doc.blocks.find((block) => block.type === 'image' && block.sourceUrl?.endsWith('/figure.jpg'))).toMatchObject({ caption: 'Figure caption' });
    expect(doc.blocks.filter((block) => block.type === 'list')).toMatchObject([{ ordered: true, start: 4, items: ['Before'], links: [{ exactText: 'Before', url: 'https://example.test/guide', start: 0, end: 6 }] }, { ordered: true, start: 4, continuation: true, items: ['after the image'], links: [{ exactText: 'after the image', url: 'https://example.test/guide', start: 0, end: 15 }] }, { ordered: true, start: 9, itemValues: [9, null], items: ['Next step','Third step'] }]);
  });

  it('keeps an image-led article complete and resolves the downloaded responsive image URL', async () => {
    const png = Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]); const requested: string[] = [];
    const source = await fetchSource('https://example.test/gallery', { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (url) => {
      if (url.pathname === '/gallery') return { status: 200, headers: { 'content-type': 'text/html' }, bytes: new TextEncoder().encode('<article><h1>Diagram-first notes</h1><figure><img alt="System diagram" srcset="/small.jpg 400w, /full.png 1600w"><figcaption>Source caption</figcaption></figure></article>') };
      requested.push(url.href); return { status: 200, headers: { 'content-type': 'image/png' }, bytes: png };
    } });
    const doc = extractDocument(source);
    expect(requested).toEqual(['https://example.test/full.png']);
    expect(doc).toMatchObject({ completeness: 'complete' });
    expect(doc.blocks.filter(block => block.type === 'image')).toMatchObject([{ objectKey: 'image-1', sourceUrl: 'https://example.test/full.png', caption: 'Source caption', alt: 'System diagram' }]);
  });

  it('filters explicit byline, button, and ad assets while keeping small authored illustrations in order', async () => {
    const png = Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]); const requested: string[] = [];
    const html = '<article id="user-guide" class="user-content"><header><div class="byline"><img class="author-avatar" width="24" height="24" src="/avatar.png"><span>Author name</span></div></header><p>First the diagram.</p><figure><img src="/diagram.png" width="40" height="30" alt="A small authored diagram"><figcaption>Diagram caption</figcaption></figure><div class="ad-slot"><img src="/ad.png" alt="Advertisement"></div><button><img src="/button.png" width="20" height="20" alt=""></button><p><img src="/small-photo.png" width="24" height="24" alt="A small seed illustration"> Last note.</p></article>';
    const source = await fetchSource('https://example.test/illustrated', { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (url) => {
      if (url.pathname === '/illustrated') return { status: 200, headers: { 'content-type': 'text/html' }, bytes: new TextEncoder().encode(html) };
      requested.push(url.pathname); return { status: 200, headers: { 'content-type': 'image/png' }, bytes: png };
    } });
    const doc = extractDocument(source);
    expect(requested).toEqual(['/diagram.png','/small-photo.png']);
    expect(doc.blocks.filter(block => block.type === 'image').map(block => [block.sourceUrl, block.alt, block.caption])).toEqual([
      ['https://example.test/diagram.png','A small authored diagram','Diagram caption'], ['https://example.test/small-photo.png','A small seed illustration',null],
    ]);
    expect(doc.completeness).toBe('complete');
  });

  it('captures public X syndication JSON, exact visible caption, entity links, and every photo in order', async () => {
    const text = 'Read 😀 this: https://t.co/a'; const linkStart = text.indexOf('https://t.co/a');
    const body = { id_str: '1234567890123456789', text, display_text_range: [0, text.length],
      entities: { urls: [{ url: 'https://t.co/a', expanded_url: 'https://example.test/guide', indices: [linkStart, text.length] }] },
      created_at: '2026-11-25T22:01:00.000Z', user: { name: 'Example Author', screen_name: 'example_author' },
      photos: [{ url: 'https://pbs.twimg.com/media/example-panel-1.jpg', width: 1632, height: 2112 }, { url: 'https://pbs.twimg.com/media/example-panel-2.png', width: 1632, height: 2112 }],
      mediaDetails: [{ type: 'photo', media_url_https: 'https://pbs.twimg.com/media/example-panel-1.jpg', ext_alt_text: 'First panel' }, { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/example-panel-2.png', ext_alt_text: 'Second panel' }] };
    const raw = new TextEncoder().encode(JSON.stringify(body)); const png = Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]); const requested: string[] = [];
    const original = 'https://x.com/example_author/status/1234567890123456789/photo/1?ref=reader';
    const source = await fetchSource(original, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (target) => {
      if (target.hostname === 'cdn.syndication.twimg.com') return { status: 200, headers: { 'content-type': 'application/json' }, bytes: raw };
      requested.push(target.href); return { status: 200, headers: { 'content-type': 'image/png' }, bytes: png };
    } });
    const doc = extractDocument(source);
    expect(source).toMatchObject({ submittedUrl: original, contentType: 'application/json', captureUrl: expect.stringContaining('cdn.syndication.twimg.com'), rawHtml: null });
    expect(source.rawBytes).toEqual(raw); expect(requested).toEqual(['https://pbs.twimg.com/media/example-panel-1.jpg?name=4096x4096', 'https://pbs.twimg.com/media/example-panel-2.png?name=4096x4096']);
    expect(doc.blocks.map((block) => block.type === 'image' ? `${block.id}:${block.alt}` : block.type === 'paragraph' ? block.text : '')).toEqual(['Read 😀 this: https://t.co/a', 'x-image-1:First panel', 'x-image-2:Second panel']);
    expect(doc.blocks[0]).toMatchObject({ links: [{ exactText: 'https://t.co/a', url: 'https://example.test/guide', start: 14, end: 28 }] });
    expect(doc.sourceMetadata).toMatchObject({ author: 'Example Author @example_author', siteName: 'X', publishedAt: '2026-11-25T22:01:00.000Z' });
  });

  it('prefers a full note body when public syndication includes it', async () => {
    const noteText = 'Full note body 😀 with https://t.co/a'; const noteStart = noteText.indexOf('https://t.co/a');
    const body = { id_str: '1234567890123456789', text: 'Short preview', note_tweet: { text: noteText, display_text_range: [0, noteText.length], entities: { urls: [{ url: 'https://t.co/a', expanded_url: 'https://example.test/guide', indices: [noteStart, noteText.length] }] } }, user: { screen_name: 'example' } };
    const raw = new TextEncoder().encode(JSON.stringify(body));
    const source = await fetchSource('https://x.com/example/status/1234567890123456789', { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: raw }) });
    expect(extractDocument(source)).toMatchObject({ completeness: 'complete', blocks: [{ type: 'paragraph', text: noteText, links: [{ exactText: 'https://t.co/a', url: 'https://example.test/guide', start: noteStart, end: noteText.length }] }] });
    expect(source.rawBytes).toEqual(raw);
  });

  it('uses the bounded public FX fallback only for a pointer-only note and retains raw text plus verified link facets', async () => {
    const id = '1234567890123456789'; const original = `https://x.com/example/status/${id}?s=35`;
    const preview = new TextEncoder().encode(JSON.stringify({ id_str: id, text: 'Short preview…', note_tweet: { id }, user: { screen_name: 'example' } }));
    const full = '😀 First entry https://t.co/a\nSecond entry, exact.';
    const linkStart = full.indexOf('https://t.co/a');
    const fxRaw = new TextEncoder().encode(JSON.stringify({ code: 200, tweet: { id, url: `https://x.com/example/status/${id}`, is_note_tweet: true, quote: { url: 'https://x.com/quoted/status/9876543210987654321', article: { title: 'Quoted article title', preview_text: 'Do not import this preview body.' } }, raw_text: { text: full, display_text_range: [0, full.length], facets: [
      { indices: [linkStart, linkStart + 'https://t.co/a'.length], original: 'https://t.co/a', replacement: 'https://example.test/guide' },
      { indices: [0, 4], original: 'stale', replacement: 'https://example.test/wrong' },
    ] }, text: 'Provider rewritten text must not be used', author: { name: 'Example Author', screen_name: 'example' } } }));
    const calls: string[] = [];
    const source = await fetchSource(original, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (target) => {
      calls.push(target.href);
      if (target.hostname === 'cdn.syndication.twimg.com') return { status: 200, headers: { 'content-type': 'application/json' }, bytes: preview };
      return { status: 200, headers: { 'content-type': 'application/json' }, bytes: fxRaw };
    } });
    const doc = extractDocument(source);
    expect(calls.map((value) => new URL(value).hostname)).toEqual(['cdn.syndication.twimg.com', 'api.fxtwitter.com']);
    expect(source).toMatchObject({ submittedUrl: original, captureUrl: `https://api.fxtwitter.com/example/status/${id}`, contentType: 'application/json', rawHtml: null });
    expect(source.rawBytes).toEqual(fxRaw);
    expect(doc.completeness).toBe('complete');
    expect(doc.blocks[0]).toMatchObject({ type: 'paragraph', text: full, links: [{ exactText: 'https://t.co/a', url: 'https://example.test/guide', start: linkStart, end: linkStart + 'https://t.co/a'.length }] });
    expect(doc.blocks[1]).toMatchObject({ type: 'paragraph', text: 'Quoted article title', links: [{ exactText: 'Quoted article title', url: 'https://x.com/quoted/status/9876543210987654321' }] });
    expect(JSON.stringify(doc)).not.toContain('Do not import this preview body.');
    expect(doc.blocks[0]).not.toMatchObject({ text: 'Provider rewritten text must not be used' });
  });

  it('fetches X Article wrappers by their status identity and keeps title, exact DraftJS text, cover, inline media order, and Unicode links', async () => {
    const wrapperId = '2054989194414465222';
    const articleId = '2054969837961519104';
    const original = `https://x.com/mattepstein/article/${wrapperId}`;
    const articleResponse = {
      code: 200,
      tweet: {
        id: wrapperId,
        url: `https://x.com/mattepstein/status/${wrapperId}`,
        author: { name: 'Example Author', screen_name: 'example' },
        created_at: '2026-11-30T12:00:00.000Z',
        article: {
          id: articleId,
          title: 'Source article title',
          created_at: '2026-11-30T12:00:00.000Z',
          cover_media: { media_id: 'cover', media_info: { original_img_url: 'https://pbs.twimg.com/media/cover.jpg', original_img_width: 425, original_img_height: 170 } },
          content: {
            // Entries are deliberately out of key order: DraftJS keys are references, not array positions.
            entityMap: [
              { key: '8', value: { type: 'DIVIDER', mutability: 'Immutable', data: {} } },
              { key: '5', value: { type: 'MEDIA', mutability: 'Immutable', data: { mediaItems: [{ mediaId: 'inline' }] } } },
              { key: '2', value: { type: 'LINK', mutability: 'MUTABLE', data: { url: 'https://example.test/guide' } } },
            ],
            blocks: [
              { key: 'a', type: 'unstyled', text: '😀 Read source', entityRanges: [{ key: 2, offset: 2, length: 4 }], inlineStyleRanges: [], data: {} },
              { key: 'b', type: 'atomic', text: ' ', entityRanges: [{ key: 5, offset: 0, length: 1 }], inlineStyleRanges: [], data: {} },
              { key: 'c', type: 'blockquote', text: 'Quoted wording stays exact.', entityRanges: [], inlineStyleRanges: [], data: {} },
              { key: 'd', type: 'atomic', text: ' ', entityRanges: [{ key: 8, offset: 0, length: 1 }], inlineStyleRanges: [], data: {} },
              { key: 'e', type: 'unstyled', text: 'Visit Shownmedia.com', entityRanges: [], inlineStyleRanges: [], data: { urls: [{ fromIndex: 6, toIndex: 20, text: 'Shownmedia.com' }] } },
              { key: 'f', type: 'ordered-list-item', text: 'First step', entityRanges: [], inlineStyleRanges: [], data: { urls: [{ fromIndex: 0, toIndex: 5, text: 'First', url: 'https://guide.test/first' }] } },
              { key: 'g', type: 'ordered-list-item', text: 'Second step', entityRanges: [], inlineStyleRanges: [], data: {} },
            ],
          },
          media_entities: [{ media_id: 'inline', media_info: { original_img_url: 'https://pbs.twimg.com/media/inline.jpg', original_img_width: 764, original_img_height: 1200 } }],
        },
      },
    };
    const articleBytes = new TextEncoder().encode(JSON.stringify(articleResponse));
    const imageBytes = Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
    const requested: string[] = [];
    const source = await fetchSource(original, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (target) => {
      requested.push(target.href);
      if (target.hostname === 'api.fxtwitter.com') return { status: 200, headers: { 'content-type': 'application/json' }, bytes: articleBytes };
      return { status: 200, headers: { 'content-type': 'image/png' }, bytes: imageBytes };
    } });
    expect(requested.map((value) => new URL(value).hostname)).toEqual(['api.fxtwitter.com', 'pbs.twimg.com', 'pbs.twimg.com']);
    expect(source).toMatchObject({ submittedUrl: original, finalUrl: `https://x.com/i/article/${articleId}`, canonicalUrl: `https://x.com/i/article/${articleId}`, captureUrl: `https://api.fxtwitter.com/status/${wrapperId}`, contentType: 'application/json' });
    expect(source.rawBytes).toEqual(articleBytes);
    expect(source.media.map((item) => item.id)).toEqual(['x-article-image-1', 'x-article-image-2']);
    expect(source.document).toMatchObject({ completeness: 'complete', sourceMetadata: { title: 'Source article title', author: 'Example Author @example' }, blocks: [
      { type: 'image', sourceUrl: 'https://pbs.twimg.com/media/cover.jpg?name=4096x4096', width: 425, height: 170, objectKey: 'x-article-image-1' },
      { type: 'paragraph', text: '😀 Read source', links: [{ exactText: 'Read', url: 'https://example.test/guide', start: 3, end: 7 }] },
      { type: 'image', sourceUrl: 'https://pbs.twimg.com/media/inline.jpg?name=4096x4096', width: 764, height: 1200, objectKey: 'x-article-image-2' },
      { type: 'quote', text: 'Quoted wording stays exact.' },
      { type: 'paragraph', text: 'Visit Shownmedia.com', links: [{ exactText: 'Shownmedia.com', url: 'https://shownmedia.com/', start: 6, end: 20 }] },
      { type: 'list', ordered: true, items: ['First step', 'Second step'], links: [{ exactText: 'First', url: 'https://guide.test/first', start: 0, end: 5, itemIndex: 0 }] },
    ] });
  });

  it('binds a status-linked X Article response to both the wrapper ID and syndicated article ID', async () => {
    const original = 'https://x.com/example/status/2054989194414465222';
    const syndication = new TextEncoder().encode(JSON.stringify({ id_str: '2054989194414465222', text: 'Short wrapper preview', article: { rest_id: '2054969837961519104' } }));
    const invalidResponses = [
      JSON.stringify({ code: 200, tweet: { id: '2054989194414465223', url: 'https://x.com/example/status/2054989194414465223', article: { id: '2054969837961519104', title: 'Wrong wrapper', content: { blocks: [{ type: 'unstyled', text: 'Wrong article body.' }] } } } }),
      JSON.stringify({ code: 200, tweet: { id: '2054989194414465222', url: 'https://x.com/example/status/2054989194414465222', article: { id: '2054969837961519105', title: 'Wrong article', content: { blocks: [{ type: 'unstyled', text: 'Wrong article body.' }] } } } }),
    ];
    for (const invalid of invalidResponses) {
      const source = await fetchSource(original, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (target) => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: target.hostname === 'cdn.syndication.twimg.com' ? syndication : new TextEncoder().encode(invalid) }) });
      expect(source.submittedUrl).toBe(original);
      expect(source.document).toMatchObject({ completeness: 'incomplete', warnings: ['long_post_body_unavailable'], blocks: [{ type: 'paragraph', text: 'Short wrapper preview' }] });
      expect(JSON.stringify(source.document)).not.toContain('Wrong article body.');
    }
  });

  it('does not treat a direct X article entity ID as a tweet wrapper ID', async () => {
    const url = 'https://x.com/i/article/2054969837961519104';
    const requests: string[] = [];
    const source = await fetchSource(url, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (target) => {
      requests.push(target.href);
      return { status: 200, headers: { 'content-type': 'text/html' }, bytes: new TextEncoder().encode('<html><body><main>Sign in to X</main></body></html>') };
    } });
    expect(requests).toEqual([url]);
    expect(extractDocument(source)).toMatchObject({ completeness: 'incomplete', blocks: [] });
  });

  it('keeps an article alias incomplete when FX fails even if the syndication preview is available', async () => {
    const url = 'https://x.com/example/article/2054989194414465222';
    const syndication = new TextEncoder().encode(JSON.stringify({ id_str: '2054989194414465222', text: 'Short wrapper preview', article: { rest_id: '2054969837961519104' } }));
    const source = await fetchSource(url, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (target) => target.hostname === 'api.fxtwitter.com'
      ? { status: 503, headers: { 'content-type': 'application/json' }, bytes: new Uint8Array() }
      : { status: 200, headers: { 'content-type': 'application/json' }, bytes: syndication } });
    expect(source.document).toMatchObject({ completeness: 'incomplete', warnings: ['long_post_body_unavailable'], blocks: [{ type: 'paragraph', text: 'Short wrapper preview' }] });
  });

  it('marks unknown atomic entities incomplete without dropping the article text', async () => {
    const url = 'https://x.com/example/article/2054989194414465222';
    const response = new TextEncoder().encode(JSON.stringify({ code: 200, tweet: { id: '2054989194414465222', url: 'https://x.com/example/status/2054989194414465222', article: { id: '2054969837961519104', title: 'Source title', content: {
      entityMap: [{ key: '0', value: { type: 'DIVIDER', data: {} } }, { key: '1', value: { type: 'MARKDOWN', data: {} } }],
      blocks: [{ type: 'unstyled', text: 'Retained exact body.' }, { type: 'atomic', text: ' ', entityRanges: [{ key: 0, offset: 0, length: 1 }, { key: 1, offset: 0, length: 1 }] }],
    } } } }));
    const source = await fetchSource(url, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: response }) });
    expect(source.document).toMatchObject({ completeness: 'incomplete', warnings: ['article_block_unavailable'], blocks: [{ type: 'paragraph', text: 'Retained exact body.' }] });
  });

  it('marks a pointer-only note incomplete when public full text is unavailable', async () => {
    const id = '1234567890123456789'; const original = `https://x.com/example/status/${id}`;
    const preview = new TextEncoder().encode(JSON.stringify({ id_str: id, text: 'Visible preview only', note_tweet: { id }, user: { screen_name: 'example' } }));
    const source = await fetchSource(original, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (target) => {
      if (target.hostname === 'cdn.syndication.twimg.com') return { status: 200, headers: { 'content-type': 'application/json' }, bytes: preview };
      return { status: 503, headers: { 'content-type': 'application/json' }, bytes: new Uint8Array() };
    } });
    expect(source.rawBytes).toEqual(preview);
    expect(extractDocument(source)).toMatchObject({ completeness: 'incomplete', warnings: ['long_post_body_unavailable'], blocks: [{ type: 'paragraph', text: 'Visible preview only' }] });
  });

  it('rejects a matching but still truncated provider preview and preserves the official preview as incomplete', async () => {
    const id = '1234567890123456789'; const original = `https://x.com/example/status/${id}`;
    const previewText = 'Short preview';
    const preview = new TextEncoder().encode(JSON.stringify({ id_str: id, text: previewText, note_tweet: { id }, user: { screen_name: 'example' } }));
    const fx = new TextEncoder().encode(JSON.stringify({ code: 200, tweet: { id, url: `https://x.com/example/status/${id}`, is_note_tweet: true, raw_text: { text: previewText, display_text_range: [0, previewText.length] } } }));
    const source = await fetchSource(original, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (target) => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: target.hostname === 'cdn.syndication.twimg.com' ? preview : fx }) });
    expect(source.rawBytes).toEqual(preview);
    expect(extractDocument(source)).toMatchObject({ completeness: 'incomplete', warnings: ['long_post_body_unavailable'], blocks: [{ type: 'paragraph', text: previewText }] });
  });

  it('keeps all raw provider text when its display range is stale and marks the capture incomplete', async () => {
    const id = '1234567890123456789'; const original = `https://x.com/example/status/${id}`;
    const preview = new TextEncoder().encode(JSON.stringify({ id_str: id, text: 'Preview', note_tweet: { id }, user: { screen_name: 'example' } }));
    const fullText = 'Full source text must stay intact.';
    const fx = new TextEncoder().encode(JSON.stringify({ code: 200, tweet: { id, url: `https://x.com/example/status/${id}`, is_note_tweet: true, raw_text: { text: fullText, display_text_range: [0, 7] } } }));
    const source = await fetchSource(original, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (target) => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: target.hostname === 'cdn.syndication.twimg.com' ? preview : fx }) });
    expect(source.rawBytes).toEqual(fx);
    expect(extractDocument(source)).toMatchObject({ completeness: 'incomplete', warnings: ['long_post_range_uncertain'], blocks: [{ type: 'paragraph', text: fullText }] });
  });

  it('does not trust an FX response whose status code or URL identifies a different result', async () => {
    const id = '1234567890123456789'; const original = `https://x.com/example/status/${id}`;
    const preview = new TextEncoder().encode(JSON.stringify({ id_str: id, text: 'Preview', note_tweet: { id }, user: { screen_name: 'example' } }));
    const invalidResponses = [
      new TextEncoder().encode(JSON.stringify({ code: 200, tweet: { id, url: 'https://x.com/example/status/9876543210987654321', is_note_tweet: true, raw_text: { text: 'Some longer text.', display_text_range: [0, 17] } } })),
      new TextEncoder().encode(JSON.stringify({ code: 404, tweet: { id, url: `https://x.com/example/status/${id}`, is_note_tweet: true, raw_text: { text: 'Some longer text.', display_text_range: [0, 17] } } })),
    ];
    for (const fx of invalidResponses) {
      const source = await fetchSource(original, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (target) => ({ status: 200, headers: { 'content-type': 'application/json' }, bytes: target.hostname === 'cdn.syndication.twimg.com' ? preview : fx }) });
      expect(source.rawBytes).toEqual(preview);
      expect(extractDocument(source)).toMatchObject({ completeness: 'incomplete', warnings: ['long_post_body_unavailable'], blocks: [{ type: 'paragraph', text: 'Preview' }] });
    }
  });

  it('marks an X login shell incomplete but keeps a real target post even if its wording mentions signing in', () => {
    const url = 'https://x.com/person/status/1234567890123456789/photo/1';
    const shell = '<html><body><main><h1>Post</h1><p>Log in to X</p><p>Sign up</p><p>Conversation</p><button>Accept all cookies</button></main></body></html>';
    expect(extractDocument(capture({ submittedUrl: url, finalUrl: url, rawHtml: shell }))).toMatchObject({ blocks: [], completeness: 'incomplete', warnings: ['source_blocked'] });
    const post = '<html><body><main><article data-testid="tweet"><a href="/person/status/1234567890123456789">time</a><div data-testid="tweetText">Sign in to get more details about this topic.</div></article></main></body></html>';
    expect(extractDocument(capture({ submittedUrl: url, finalUrl: url, rawHtml: post })).blocks.some(block => block.type === 'paragraph' && block.text === 'Sign in to get more details about this topic.')).toBe(true);
  });

  it('extracts only the identity-matched public LinkedIn post, its links, and delayed authored media despite page login chrome', async () => {
    const url = 'https://www.linkedin.com/posts/example_a-useful-post-1234567890123456789-AB12/';
    const html = `<html><head><title>Page title</title><script type="application/ld+json">${JSON.stringify({ '@type': 'DiscussionForumPosting', headline: 'Useful source headline', articleBody: 'The exact public post wording. See the guide, then continue.', author: { '@type': 'Person', name: 'Post author' }, datePublished: '2026-05-01T10:00:00Z' })}</script></head><body><nav><a>Sign in</a><button>Join now</button></nav><main><h1>Outside section chrome</h1><article class="main-feed-activity-card" data-activity-urn="urn:li:activity:9999999999999999999" data-attributed-urn="urn:li:share:1234567890123456789"><header><img data-delayed-url="/profile.png" alt="View profile for Author"><a>Author name</a></header><p data-test-id="main-feed-activity-card__commentary">The exact public post wording. See <a href="https://example.test/guide">the guide</a>, then continue.</p><ul data-test-id="feed-images-content"><li><img data-delayed-url="https://media.licdn.com/dms/image/example.png" alt="An authored diagram"></li></ul><div class="main-feed-activity-card__social-actions"><img data-delayed-url="https://static.licdn.com/icon.png" width="16" height="16" alt=""></div><section class="comment"><p>Unrelated comment text</p><img data-delayed-url="https://media.licdn.com/comment-avatar.png" alt="Commenter"></section><p>To view or add a comment, sign in.</p></article><article data-attributed-urn="urn:li:share:1111111111111111111"><p data-test-id="main-feed-activity-card__commentary">A different post.</p></article></main></body></html>`;
    const png = Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]); const requested: string[] = [];
    const source = await fetchSource(url, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (target) => {
      if (target.href === url) return { status: 200, headers: { 'content-type': 'text/html' }, bytes: new TextEncoder().encode(html) };
      requested.push(target.href); return { status: 200, headers: { 'content-type': 'image/png' }, bytes: png };
    } });
    const doc = extractDocument(source);
    expect(requested).toEqual(['https://media.licdn.com/dms/image/example.png']);
    expect(doc.completeness).toBe('complete');
    expect(doc.blocks).toMatchObject([
      { type: 'heading', text: 'Useful source headline' },
      { type: 'paragraph', text: 'The exact public post wording. See the guide, then continue.', links: [{ exactText: 'the guide', url: 'https://example.test/guide' }] },
      { type: 'image', sourceUrl: 'https://media.licdn.com/dms/image/example.png', alt: 'An authored diagram', objectKey: 'image-1' },
    ]);
    expect(doc.sourceMetadata).toMatchObject({ title: 'Useful source headline', author: 'Post author', siteName: 'LinkedIn', publishedAt: '2026-05-01T10:00:00.000Z' });
    expect(JSON.stringify(doc)).not.toMatch(/Sign in|Join now|Unrelated comment|different post|Author name|Outside section chrome/);
  });

  it('keeps LinkedIn login-only shells incomplete without extracting their chrome', () => {
    const shell = '<html><body><nav>Sign in Join LinkedIn</nav><main><h1>Join LinkedIn</h1><p>Sign in to see more posts.</p></main></body></html>';
    expect(extractDocument(capture({ submittedUrl: 'https://www.linkedin.com/posts/example_a-post-1234567890123456789-AB12/', finalUrl: 'https://www.linkedin.com/posts/example_a-post-1234567890123456789-AB12/', rawHtml: shell }))).toMatchObject({ blocks: [], completeness: 'incomplete', warnings: ['source_blocked'] });
  });

  it('does not apply the LinkedIn shell guard to an unrelated host whose path contains its name', () => {
    const url = 'https://example.test/linkedin.com-guide';
    expect(extractDocument(capture({ submittedUrl: url, finalUrl: url, rawHtml: '<article><p>Ordinary article body.</p></article>' })).blocks).toMatchObject([{ type: 'paragraph', text: 'Ordinary article body.' }]);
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
