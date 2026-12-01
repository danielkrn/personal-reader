// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/web/App';
import type { ArticleDetail, ArticleSummary, CaptureStatus, Category } from '../../src/shared/contracts';

const categories: Category[] = [{ id: 'cat-work', name: 'Work' }, { id: 'cat-outdoors', name: 'Outdoors' }];
const captures: CaptureStatus[] = [
  { id: 'capture-queued', submittedUrl: 'https://fieldnotes.example/waiting', capturedAt: '2026-11-30T10:00:00Z', status: 'queued' },
  { id: 'capture-failed', submittedUrl: 'https://fieldnotes.example/unavailable', capturedAt: '2026-11-30T09:00:00Z', status: 'failed', errorCode:'source_storage_limit' },
];
const summaries: ArticleSummary[] = [
  { id: 'a1', title: 'A useful article', generatedTitle: false, sourceName: 'Field Notes', author: 'Mira', publishedAt: '2026-11-20T00:00:00Z', capturedAt: '2026-11-30T00:00:00Z', readingMinutes: 5, archived: false, bookmarked: false, assessmentsVisible: true, categoryId: 'cat-work', topics: ['Design'], manualOrder: 0, readingPosition: { revisionId: 'v1', blockId: 'p1', fraction: 0.45 } },
  { id: 'a2', title: 'An archived piece', generatedTitle: false, sourceName: 'Field Notes', author: null, publishedAt: '2026-11-18T00:00:00Z', capturedAt: '2026-11-29T00:00:00Z', readingMinutes: 4, archived: true, bookmarked: true, assessmentsVisible: false, categoryId: 'cat-outdoors', topics: ['Walking'], manualOrder: 1, readingPosition: null },
];
const detail: ArticleDetail = {
  ...summaries[0], currentVersionId: 'v1', originalTitle: 'A useful article', originalUrl: 'https://fieldnotes.example/original?ref=telegram', canonicalUrl: 'https://fieldnotes.example/canonical',
  document: { blocks: [{ id: 'p1', type: 'paragraph', text: 'The exact source wording stays unchanged.' }, { id: 'p2', type: 'paragraph', text: 'Useful context before. A retained promotional line. Useful context after.' }, { id: 'list-1', type: 'list', ordered: false, items: ['Read the reference guide'], links: [{ exactText: 'reference guide', url: 'https://fieldnotes.example/reference' }] }, { id: 'code-1', type: 'code', text: 'const guide = "reference";', links: [{ exactText: 'reference', url: 'https://fieldnotes.example/code-reference' }, { exactText: 'const', url: 'javascript:alert(1)' }] }, { id: 'image-1', type: 'image', objectKey: 'articles/a1/image.png', alt: 'Mountain valley', caption: 'An image caption', sourceUrl: 'https://images.example/photo' }], completeness: 'complete' },
  assessments: ['Promotional signals were detected.'], cleanup: { runId: 'run-1', revisionId: 'v1', inputHash: 'hash', promptVersion: 'p2', model: 'offline', decisions: [{ blockId: 'p2', hide: true, quote: 'A retained promotional line.', reason: 'promotion', confidence: 0.9 }], categorySuggestions: [], topicSuggestions: [] },
};

let root: Root | undefined;
let host: HTMLDivElement;
const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
function response(body: unknown, status = 200) { return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })); }
async function mount(width: number, pathname = '/', options: { deletionPending?: boolean; readerTitle?: string | null } = {}) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.history.replaceState(null, '', pathname);
  window.scrollTo = vi.fn();
  // JSDOM's real RAF uses a timer, so host load can delay the start of Reader's
  // 200ms restoration guard beyond fixed 220ms test waits. Flush one frame in a
  // microtask to keep this harness deterministic without changing app timing.
  let nextFrameId = 0;
  const pendingFrames = new Map<number, FrameRequestCallback>();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    const id = ++nextFrameId;
    pendingFrames.set(id, callback);
    queueMicrotask(() => {
      const frame = pendingFrames.get(id);
      if (!frame) return;
      pendingFrames.delete(id);
      frame(performance.now());
    });
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { pendingFrames.delete(id); });
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const requests: { url: string; method: string; body?: any }[] = [];
  const preferences = { bookmarked: false, assessmentsVisible: true, archived: false, categoryId: 'cat-work', topics: ['Design'], manualOrder: 0, readingPosition: summaries[0].readingPosition };
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input); const method = init?.method ?? 'GET'; const body = init?.body ? JSON.parse(String(init.body)) : undefined; requests.push({ url, method, body });
    if (url.startsWith('/api/articles?') || url === '/api/articles') return response(summaries);
    if (url === '/api/captures/status') return response(captures);
    if (url === '/api/categories' && method === 'POST') return response({ id: 'cat-new', name: body.name }, 201);
    if (url === '/api/categories') return response(categories);
    if (url === '/api/articles/a1' && method === 'GET') return response({ ...detail, ...(Object.hasOwn(options, 'readerTitle') ? { title: options.readerTitle ?? detail.originalTitle ?? detail.title } : {}), generatedTitle: true, deletionPending: options.deletionPending ?? false });
    if (url === '/api/articles/a2' && method === 'GET') return response({ ...detail, ...summaries[1], currentVersionId: 'v2', originalUrl: 'https://fieldnotes.example/archive', document: { blocks: [{ id: 'p1', type: 'paragraph', text: 'Archived article body.' }], completeness: 'complete' } });
    if (url.startsWith('/api/articles/') && method === 'DELETE') return response({ ok: true });
    if (url.endsWith('/move') && method === 'POST') return response({ ok: true });
    if (url.startsWith('/api/articles/') && method === 'PATCH') { Object.assign(preferences, body); return response({ ...detail, ...preferences }); }
    return response({ error: 'missing mock' }, 404);
  }));
  await act(async () => { root!.render(React.createElement(App)); await new Promise(r => setTimeout(r, 0)); });
  return requests;
}
async function click(selector: string) { const target = host.querySelector<HTMLElement>(selector); if (!target) throw new Error(`Missing ${selector}`); await act(async () => target.click()); }
async function type(selector: string, value: string) { const target = host.querySelector<HTMLInputElement>(selector); if (!target) throw new Error(`Missing ${selector}`); await act(async () => { const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!; setter.call(target, value); target.dispatchEvent(new Event('input', { bubbles: true })); target.dispatchEvent(new Event('change', { bubbles: true })); }); }
async function selectValue(selector:string,value:string){const target=host.querySelector<HTMLSelectElement>(selector);if(!target)throw new Error(`Missing ${selector}`);await act(async()=>{Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value')!.set!.call(target,value);target.dispatchEvent(new Event('input',{bubbles:true}));target.dispatchEvent(new Event('change',{bubbles:true}))})}
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; host?.remove(); if(originalClipboardDescriptor)Object.defineProperty(navigator,'clipboard',originalClipboardDescriptor);else delete (navigator as {clipboard?:Clipboard}).clipboard; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('approved reader UI interactions', () => {
  it('collapses blank legacy blocks and fully concealed passages and handles a failed stored image', async () => {
    const savedDocument=detail.document;const savedCleanup=detail.cleanup;
    detail.document={blocks:[
      {id:'blank',type:'paragraph',text:'\n   \n'},
      {id:'ad',type:'paragraph',text:' \nFollow us.\n '},
      {id:'ad-list',type:'list',ordered:false,items:['Follow us.','   ']},
      {id:'retained',type:'paragraph',text:'The exact useful wording.'},
      {id:'failed',type:'image',objectKey:'articles/a1/failed.jpg',alt:'Review screenshot',caption:null,sourceUrl:'https://images.example/review.jpg'},
    ]};
    detail.cleanup={...savedCleanup!,decisions:[
      {blockId:'ad',hide:true,quote:'Follow us.',reason:'promotion',confidence:.99},
      {blockId:'ad-list',hide:true,quote:'Follow us.',reason:'promotion',confidence:.99},
    ]};
    const sourceBefore=JSON.stringify(detail.document);
    try{
      await mount(390,'/articles/a1');
      for(const id of ['blank','ad','ad-list']) expect(host.querySelector<HTMLElement>(`[data-block-id="${id}"]`)?.hidden).toBe(true);
      const figure=host.querySelector<HTMLElement>('[data-block-id="failed"]')!;
      expect(figure.style.aspectRatio).toBe('');
      await act(async()=>figure.querySelector('img')!.dispatchEvent(new Event('error')));
      expect(figure.querySelector('img')).toBeNull();
      expect(figure.querySelector('.image-unavailable')?.textContent).toContain('Image unavailable');
      expect(figure.querySelector('a')?.href).toBe('https://images.example/review.jpg');
      await click('.disclosure-button');
      expect(host.querySelector<HTMLElement>('[data-block-id="ad"]')?.hidden).toBe(false);
      expect(host.querySelector<HTMLElement>('[data-block-id="blank"]')?.hidden).toBe(true);
      expect(JSON.stringify(detail.document)).toBe(sourceBefore);
    }finally{detail.document=savedDocument;detail.cleanup=savedCleanup}
  });
  it('uses only conservative repository fallback blocks before an overview is accepted', async () => {
    const savedDocument=detail.document;const savedCleanup=detail.cleanup;const savedOriginalUrl=detail.originalUrl;const savedCanonicalUrl=detail.canonicalUrl;
    detail.document={
      blocks:[
        {id:'repo-description',type:'paragraph',text:'A command line toolkit for indexing local books.'},
        {id:'readme-full',type:'paragraph',text:'Full README setup instructions and file listing.'},
        {id:'repo-image',type:'image',objectKey:'articles/a1/repo.png',alt:'Repository logo',caption:null},
        {id:'ad-image',type:'image',objectKey:'articles/a1/ad.png',alt:'Sponsor banner',caption:null},
      ],captureKind:'fetched_link',completeness:'complete',repository:{kind:'github',name:'acme/book-indexer',url:'https://github.com/acme/book-indexer',evidenceBlockIds:['repo-description','readme-full'],fallbackBlockIds:['repo-description'],imageBlockIds:['repo-image']}
    };
    detail.originalUrl='https://github.com/acme/book-indexer';detail.canonicalUrl='https://github.com/acme/book-indexer';
    detail.cleanup=null;
    try{
      const requests=await mount(390,'/articles/a1');
      expect(host.textContent).toContain('A command line toolkit for indexing local books.');
      expect(host.textContent).not.toContain('Full README setup instructions');
      expect(host.textContent).not.toContain('Sponsor banner');
      expect(host.querySelector('.disclosure-button')).toBeNull();
      expect(host.querySelector('.reader-menu')).toBeNull();
      expect(host.querySelector('a.repository-canonical-link')).toBeNull();
      expect(host.querySelector('.repository-canonical-link a')?.getAttribute('href')).toBe('https://github.com/acme/book-indexer');
      expect(host.querySelectorAll('.reader-image-trigger')).toHaveLength(1);
      await click('button[aria-label="More article actions"]');
      expect([...host.querySelectorAll('.reader-menu button')].some(button=>button.textContent?.includes('Show hidden passages'))).toBe(false);
      const original=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu button')].find(button=>button.textContent?.includes('View original text'))!;
      await act(async()=>original.click());
      expect(host.textContent).toContain('Full README setup instructions and file listing.');
      expect(host.querySelectorAll('.reader-image-trigger')).toHaveLength(2);
      expect(host.querySelector('.original-notice')?.textContent).toContain('Original text');
    }finally{detail.document=savedDocument;detail.cleanup=savedCleanup;detail.originalUrl=savedOriginalUrl;detail.canonicalUrl=savedCanonicalUrl}
  });

  it('shows an accepted repository overview and only its selected images without source annotations', async () => {
    const savedDocument=detail.document;const savedCleanup=detail.cleanup;const savedOriginalUrl=detail.originalUrl;const savedCanonicalUrl=detail.canonicalUrl;const savedReadingPosition=detail.readingPosition;
    detail.document={
      blocks:[
        {id:'repo-description',type:'paragraph',text:'A local first command line tool that indexes books.'},
        {id:'readme-detail',type:'paragraph',text:'Install with the documented package manager.'},
        {id:'repo-image',type:'image',objectKey:'articles/a1/repo.png',alt:'Project mark',caption:'Project mark'},
        {id:'other-image',type:'image',objectKey:'articles/a1/other.png',alt:'Unrelated badge',caption:'Unrelated badge'},
      ],captureKind:'fetched_link',completeness:'complete',repository:{kind:'github',name:'acme/book-indexer',url:'https://github.com/acme/book-indexer',evidenceBlockIds:['repo-description','readme-detail'],fallbackBlockIds:['repo-description'],imageBlockIds:['repo-image']}
    };
    detail.originalUrl='https://github.com/acme/book-indexer';detail.canonicalUrl='https://github.com/acme/book-indexer';
    detail.readingPosition=null;
    detail.cleanup={...savedCleanup!,repositoryOverview:{text:'A local first command line tool for indexing books and searching collections.',sourceBlockIds:['repo-description','readme-detail'],imageBlockIds:['repo-image']}};
    const oldFactCheck=detail.factCheck;detail.factCheck={revisionId:'v1',inputHash:'hash',claims:[{blockId:'repo-description',quote:'A local first command line tool',label:'unverified',explanation:'Test claim',checkedAt:'2026-11-30T00:00:00Z',evidence:[]}] as any};
    try{
      const requests=await mount(390,'/articles/a1');
      expect(host.querySelector('.prose')?.textContent).toContain('A local first command line tool for indexing books and searching collections.');
      expect(host.querySelector('.prose')?.textContent).not.toContain('Install with the documented package manager.');
      expect(host.querySelector('.prose')?.textContent).not.toContain('Unrelated badge');
      expect(host.querySelectorAll('.fact-marker')).toHaveLength(0);
      expect(host.querySelectorAll('.reader-image-trigger')).toHaveLength(1);
      await click('.reader-image-trigger');
      expect(host.querySelector('.image-lightbox__count')?.textContent).toBe('1 of 1');
      await act(async()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})));
      await click('button[aria-label="More article actions"]');
      const original=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu button')].find(button=>button.textContent?.includes('View original text'))!;
      await act(async()=>original.click());
      expect(host.querySelector('.prose')?.textContent).toContain('Install with the documented package manager.');
      expect(host.querySelectorAll('.reader-image-trigger')).toHaveLength(2);
      await click('button[aria-label="More article actions"]');
      const clean=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu button')].find(button=>button.textContent?.includes('Return to clean view'))!;
      (window.scrollTo as unknown as ReturnType<typeof vi.fn>).mockClear();
      await act(async()=>clean.click());
      expect(window.scrollTo).toHaveBeenCalledWith({top:0,behavior:'instant'});
      expect(requests.some(request=>request.method==='PATCH'&&request.body.readingPosition!==undefined)).toBe(false);
      expect(host.querySelector('.prose')?.textContent).toContain('A local first command line tool for indexing books and searching collections.');
      expect(host.querySelector('.prose')?.textContent).not.toContain('Install with the documented package manager.');
    }finally{detail.document=savedDocument;detail.cleanup=savedCleanup;detail.originalUrl=savedOriginalUrl;detail.canonicalUrl=savedCanonicalUrl;detail.readingPosition=savedReadingPosition;detail.factCheck=oldFactCheck}
  });

  it('shows an unavailable notice and repository link when no safe fallback excerpt exists', async () => {
    const savedDocument=detail.document;const savedOriginalUrl=detail.originalUrl;
    detail.document={blocks:[{id:'readme-full',type:'paragraph',text:'Long README setup and configuration details.'}],captureKind:'fetched_link',completeness:'complete',repository:{kind:'github',name:'acme/book-indexer',url:'https://github.com/acme/book-indexer',evidenceBlockIds:['readme-full'],fallbackBlockIds:[],imageBlockIds:[]}};
    detail.originalUrl='https://github.com/acme/book-indexer';
    try{
      await mount(390,'/articles/a1');
      expect(host.querySelector('.prose')?.textContent).toContain('Overview unavailable');
      expect(host.querySelector('.prose')?.textContent).not.toContain('Long README setup');
      expect(host.querySelector('.repository-canonical-link a')?.getAttribute('href')).toBe('https://github.com/acme/book-indexer');
    }finally{detail.document=savedDocument;detail.originalUrl=savedOriginalUrl}
  });

  it('guards legacy GitHub captures without repository metadata and restores their saved source on request', async () => {
    const savedDocument=detail.document;const savedCleanup=detail.cleanup;const savedOriginalUrl=detail.originalUrl;const savedCanonicalUrl=detail.canonicalUrl;
    detail.document={blocks:[
      {id:'legacy-readme',type:'paragraph',text:'src/main.ts · package.json · README.md'},
      {id:'legacy-config',type:'paragraph',text:'Settings: enable sponsor widgets and telemetry.'},
      {id:'legacy-image',type:'image',objectKey:'articles/a1/legacy.png',alt:'README badge',caption:'Build badge'},
    ],captureKind:'fetched_link',completeness:'complete'};
    detail.cleanup=null;detail.originalUrl='https://github.com/acme/old-project';detail.canonicalUrl='https://github.com/acme/old-project';
    try{
      await mount(390,'/articles/a1');
      expect(host.querySelector('.prose')?.textContent).toContain('Overview unavailable');
      expect(host.querySelector('.prose')?.textContent).not.toContain('src/main.ts');
      expect(host.querySelector('.prose')?.textContent).not.toContain('sponsor widgets');
      expect(host.querySelectorAll('.reader-image-trigger')).toHaveLength(0);
      expect(host.querySelector('.repository-canonical-link a')?.getAttribute('href')).toBe('https://github.com/acme/old-project');
      await click('button[aria-label="More article actions"]');
      const original=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu button')].find(button=>button.textContent?.includes('View original text'))!;
      await act(async()=>original.click());
      expect(host.querySelector('.prose')?.textContent).toContain('src/main.ts · package.json · README.md');
      expect(host.querySelector('.prose')?.textContent).toContain('Settings: enable sponsor widgets and telemetry.');
      expect(host.querySelectorAll('.reader-image-trigger')).toHaveLength(1);
      expect(host.querySelector('.original-notice')?.textContent).toContain('Original text');
    }finally{detail.document=savedDocument;detail.cleanup=savedCleanup;detail.originalUrl=savedOriginalUrl;detail.canonicalUrl=savedCanonicalUrl}
  });

  it('does not turn unsupported repository metadata into an external link', async () => {
    const savedDocument=detail.document;const savedOriginalUrl=detail.originalUrl;const savedCanonicalUrl=detail.canonicalUrl;
    detail.document={blocks:[{id:'p1',type:'paragraph',text:'Ordinary captured content.'}],captureKind:'fetched_link',completeness:'complete',repository:{kind:'github',name:'acme/book-indexer',url:'https://attacker.example/acme/book-indexer',evidenceBlockIds:['p1'],fallbackBlockIds:['p1'],imageBlockIds:[]}};
    detail.originalUrl='https://github.com/acme/book-indexer';detail.canonicalUrl='https://github.com/acme/book-indexer';
    try{
      await mount(390,'/articles/a1');
      expect(host.querySelector('.repository-canonical-link a')?.getAttribute('href')).toBe('https://github.com/acme/book-indexer');
      expect(host.querySelector('a[href="https://attacker.example/acme/book-indexer"]')).toBeNull();
    }finally{detail.document=savedDocument;detail.originalUrl=savedOriginalUrl;detail.canonicalUrl=savedCanonicalUrl}
  });

  it('does not classify a GitHub issue URL as a repository root', async () => {
    const savedDocument=detail.document;const savedOriginalUrl=detail.originalUrl;const savedCanonicalUrl=detail.canonicalUrl;
    detail.document={blocks:[{id:'issue-body',type:'paragraph',text:'The issue discussion and reproduction steps remain readable.'}],captureKind:'fetched_link',completeness:'complete'};
    detail.originalUrl='https://github.com/acme/book-indexer/issues/42';detail.canonicalUrl='https://github.com/acme/book-indexer/issues/42';
    try{
      await mount(390,'/articles/a1');
      expect(host.querySelector('.prose')?.textContent).toContain('The issue discussion and reproduction steps remain readable.');
      expect(host.querySelector('.prose')?.textContent).not.toContain('Overview unavailable');
      expect(host.querySelector('.repository-canonical-link')).toBeNull();
    }finally{detail.document=savedDocument;detail.originalUrl=savedOriginalUrl;detail.canonicalUrl=savedCanonicalUrl}
  });

  it('uses the projected reader title and restores the source title in original view', async () => {
    await mount(390, '/articles/a1', { readerTitle: 'Concise reader title' });
    expect(host.querySelector('.reading-column h1')?.textContent).toBe('Concise reader title');
    await click('button[aria-label="More article actions"]');
    const original = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('View original text'));
    expect(original).toBeDefined(); await act(async () => original!.click());
    expect(host.querySelector('.reading-column h1')?.textContent).toBe('A useful article');
    await click('button[aria-label="More article actions"]');
    const clean = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('Return to clean view'));
    expect(clean).toBeDefined(); await act(async () => clean!.click());
    expect(host.querySelector('.reading-column h1')?.textContent).toBe('Concise reader title');
  });

  it('hides only a matching first source-title heading in clean view and restores it on request', async () => {
    const savedTitle = detail.originalTitle;
    const savedReaderTitle = detail.title;
    const savedBlocks = detail.document.blocks;
    const savedCleanup = detail.cleanup;
    const sourceTitle = 'A long original title with social clutter';
    const readerTitle = 'A concise accepted title';
    detail.originalTitle = sourceTitle;
    detail.title = readerTitle;
    detail.document.blocks = [
      { id: 'source-title-heading', type: 'heading', level: 2, text: sourceTitle },
      { id: 'body-after-title', type: 'paragraph', text: 'The original paragraph remains visible.' },
      { id: 'later-matching-heading', type: 'heading', level: 2, text: sourceTitle },
    ];
    detail.cleanup = { ...detail.cleanup!, decisions: [] };
    try {
      await mount(390, '/articles/a1');
      const firstHeading = host.querySelector<HTMLElement>('[data-block-id="source-title-heading"]')!;
      const laterHeading = host.querySelector<HTMLElement>('[data-block-id="later-matching-heading"]')!;
      expect(host.querySelector('.reading-column h1')?.textContent).toBe(readerTitle);
      expect(firstHeading.hidden).toBe(true);
      expect(laterHeading.hidden).toBe(false);
      expect(host.textContent).toContain('The original paragraph remains visible.');

      await click('.disclosure-button');
      expect(firstHeading.hidden).toBe(false);
      expect(laterHeading.hidden).toBe(false);
      await click('.disclosure-button');
      expect(firstHeading.hidden).toBe(true);

      await click('button[aria-label="More article actions"]');
      const original = [...host.querySelectorAll('button')].find(button => button.textContent?.includes('View original text'))!;
      await act(async () => original.click());
      expect(host.querySelector('.reading-column h1')?.textContent).toBe(sourceTitle);
      expect(firstHeading.hidden).toBe(false);
      expect(laterHeading.hidden).toBe(false);
    } finally {
      detail.originalTitle = savedTitle;
      detail.title = savedReaderTitle;
      detail.document.blocks = savedBlocks;
      detail.cleanup = savedCleanup;
    }
  });

  for (const width of [320, 390, 1280]) it(`keeps library controls and article footer usable at ${width}px`, async () => {
    const requests = await mount(width);
    expect(host.textContent).toContain('Articles'); expect(host.textContent).toContain('A useful article'); expect(host.textContent).not.toContain('An archived piece');
    expect(host.textContent).toContain('Waiting for your laptop');expect(host.textContent).toContain('Source is too large for the article database');
    expect(host.querySelector<HTMLAnchorElement>('a[href="/api/captures/capture-failed/source-archive"]')?.textContent).toBe('Download original capture archive');
    await click('.filter-trigger');
    const archived = host.querySelector<HTMLInputElement>('.filter-toggles label:last-child input[type="checkbox"]');
    expect(archived).not.toBeNull();
    await act(async () => { archived!.click(); await new Promise(r => setTimeout(r, 10)); });
    expect(host.textContent).not.toContain('An archived piece');
    await click('.filter-panel .primary-button');
    expect(host.textContent).toContain('An archived piece');
    await selectValue('.filter-grid label:nth-child(4) select','manual');
    await click('.filter-panel .primary-button');
    expect(host.textContent).toContain('Sorted by manual order');
    const moveDown = host.querySelector<HTMLButtonElement>('button[aria-label="Move A useful article down"]');
    expect(moveDown).not.toBeNull(); await act(async () => { moveDown!.click(); await new Promise(r => setTimeout(r, 0)); });
    expect(requests.some(r => r.method === 'POST' && r.url.endsWith('/move') && r.body.direction === 'down' && r.body.neighborId === 'a2')).toBe(true);
    const bookmark = host.querySelector<HTMLButtonElement>('button[aria-label="Remove bookmark from A useful article"], button[aria-label="Bookmark A useful article"]');
    expect(bookmark).not.toBeNull(); await act(async () => { bookmark!.click(); await new Promise(r => setTimeout(r, 0)); });
    expect(requests.some(r => r.method === 'PATCH' && r.body.bookmarked === true)).toBe(true);
    expect(host.querySelector('.reading-column')).toBeNull(); // A list bookmark must not navigate.
    await click('.article-open');
    const archive = host.querySelector<HTMLButtonElement>('button[aria-label="Archive article"]')!;
    await act(async () => { archive.click(); await new Promise(r => setTimeout(r, 0)); });
    expect(host.textContent).toContain('Archived');
    await click('.notice .text-button');
    expect(requests.some(r => r.method === 'PATCH' && r.body.archived === true)).toBe(true);
    expect(requests.some(r => r.method === 'PATCH' && r.body.archived === false)).toBe(true);
    expect(host.textContent).toContain('The exact source wording stays unchanged.');
    expect(host.querySelector('.original-notice')).toBeNull();
    expect(host.querySelector<HTMLElement>('.prose figure')?.style.aspectRatio).toBe('');
    expect(host.querySelector('.prose figure img')?.getAttribute('loading')).toBe('lazy');
    const partial=host.querySelector<HTMLElement>('[data-block-id="p2"]')!;
    const concealed=partial.querySelector<HTMLElement>('.concealed-passage')!;
    expect(concealed.hidden).toBe(true);expect(concealed.getAttribute('aria-hidden')).toBe('true');
    expect(concealed.textContent).toBe('A retained promotional line.');
    expect(partial.childNodes[0].textContent).toBe('Useful context before. ');
    expect(partial.childNodes[2].textContent).toBe(' Useful context after.');
    await click('.disclosure-button');expect(concealed.hidden).toBe(false);
    await click('.disclosure-button');expect(concealed.hidden).toBe(true);
    expect(host.querySelector('a[href="https://fieldnotes.example/reference"]')?.textContent).toBe('reference guide');
    expect(host.querySelector('a[href="https://fieldnotes.example/code-reference"]')?.textContent).toBe('reference');
    expect(host.querySelector('a[href^="javascript:"]')).toBeNull();
    await click('button[aria-label="More article actions"]');
    const original = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('View original text'));
    expect(original).toBeDefined(); await act(async () => original!.click());
    expect(host.textContent).toContain('Original text'); expect(host.textContent).toContain('A retained promotional line.');
    expect(host.querySelector('a[href="https://fieldnotes.example/original?ref=telegram"]')?.textContent).toBe('https://fieldnotes.example/original?ref=telegram');
    expect(host.querySelector('img[alt="Mountain valley"]')?.getAttribute('src')).toContain('/images/image.png');
    const imageTrigger=host.querySelector<HTMLButtonElement>('.reader-image-trigger')!;imageTrigger.focus();await click('.reader-image-trigger');
    expect(host.querySelector('[role="dialog"][aria-label="Image gallery"]')).not.toBeNull();
    expect(host.querySelector('.image-lightbox__count')?.textContent).toBe('1 of 1');
    await act(async()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})));
    expect(host.querySelector('[role="dialog"][aria-label="Image gallery"]')).toBeNull();expect(document.activeElement).toBe(imageTrigger);
    expect(requests.some(r => r.url.includes('includeArchived=true'))).toBe(true);
  });

  it('keeps ordered list numbers across an interleaved image and explicit item value', async () => {
    const savedBlocks=detail.document.blocks;
    detail.document.blocks=[
      {id:'step-before',type:'list',ordered:true,start:4,items:['Before the figure']},
      {id:'step-image',type:'image',objectKey:'articles/a1/image.png',alt:'Step figure',caption:null},
      {id:'step-after',type:'list',ordered:true,start:4,continuation:true,items:['After the figure']},
      {id:'step-explicit',type:'list',ordered:true,start:9,itemValues:[9,null],items:['Explicit nine','Ten']},
    ];
    try{
      await mount(390);await click('.article-open');
      expect(host.querySelector('ol[start="4"] li')?.textContent).toBe('Before the figure');
      expect(host.querySelector('ol.list-continuation[start="4"] li')?.textContent).toBe('After the figure');
      expect(host.querySelector('ol[start="9"] li[value="9"]')?.textContent).toBe('Explicit nine');
      expect(host.querySelector('ol[start="9"] li:nth-child(2)')?.textContent).toBe('Ten');
    }finally{detail.document.blocks=savedBlocks}
  });

  it('searches on the server, creates categories, persists assessment visibility and restores reading position', async () => {
    const requests = await mount(390);
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search articles"]')!;
    await type('input[aria-label="Search articles"]', 'promotional');
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(requests.some(r => r.url.includes('q=promotional'))).toBe(true);
    await click('button[aria-label="Manage categories"]');
    const categoryDialog=host.querySelector<HTMLElement>('.category-dialog')!;
    expect(categoryDialog.getAttribute('aria-modal')).toBe('true');expect(document.activeElement).toBe(categoryDialog.querySelector('input'));
    expect(host.querySelector<HTMLElement>('.library-header')?.inert).toBe(true);
    const dialogButtons=categoryDialog.querySelectorAll<HTMLButtonElement>('button');dialogButtons[1].focus();
    await act(async()=>document.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true})));expect(document.activeElement).toBe(dialogButtons[0]);
    await act(async()=>document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})));expect(host.querySelector('.category-dialog')).toBeNull();
    expect(host.querySelector<HTMLElement>('.library-header')?.inert).toBe(false);expect(document.activeElement).toBe(host.querySelector('button[aria-label="Manage categories"]'));
    await click('button[aria-label="Manage categories"]');
    await type('.dialog input', 'Reading');
    await click('.dialog form button');
    expect(requests.some(r => r.url === '/api/categories' && r.method === 'POST' && r.body.name === 'Reading')).toBe(true);
    await click('.article-open');
    await act(async () => { await new Promise(r => setTimeout(r, 30)); });
    expect(window.scrollTo).toHaveBeenCalled();
    expect(host.querySelector('.assessment')).not.toBeNull();
    await click('button[aria-label="More article actions"]');
    const menu=host.querySelector<HTMLElement>('.reader-menu')!;const first=menu.querySelectorAll<HTMLButtonElement>('button')[0];const last=menu.querySelectorAll<HTMLButtonElement>('button').item(menu.querySelectorAll('button').length-1);
    last.focus();await act(async()=>document.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true})));expect(document.activeElement).toBe(first);
    await act(async()=>document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})));expect(host.querySelector('.reader-menu')).toBeNull();expect(document.activeElement).toBe(host.querySelector('button[aria-label="More article actions"]'));
    await click('button[aria-label="More article actions"]');
    const hide = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Hide assessments'))!;
    await act(async () => { hide.click(); await new Promise(r => setTimeout(r, 0)); });
    expect(requests.some(r => r.method === 'PATCH' && r.body.assessmentsVisible === false)).toBe(true);
    expect(host.querySelector('.assessment')).toBeNull();
    await click('button[aria-label="More article actions"]');
    const organize = [...host.querySelectorAll('button')].find(b => b.textContent?.includes('Organize article'))!;
    await act(async () => organize.click());
    await selectValue('.reader-menu select', 'cat-work');
    await type('.reader-menu input:not([aria-label])', 'Design, Research');
    await click('.reader-menu .primary-button');
    expect(requests.some(r => r.method === 'PATCH' && r.body.categoryId === 'cat-work' && r.body.topics?.includes('Research'))).toBe(true);
    expect(requests.some(r => r.method === 'PATCH' && r.body.readingPosition)).toBe(false);
    expect(host.textContent).toContain('Show assessments');
  });

  it('keeps the server query visible when returning from an article', async () => {
    const requests=await mount(390);
    await type('input[aria-label="Search articles"]','promotional');
    await act(async()=>{await new Promise(r=>setTimeout(r,0))});
    await click('.article-open');
    await click('.reader-toolbar .back');
    const search=host.querySelector<HTMLInputElement>('input[aria-label="Search articles"]')!;
    expect(search.value).toBe('promotional');expect(host.querySelector<HTMLButtonElement>('.clear-search')?.hidden).toBe(false);
    expect(requests.some(request=>request.url.includes('q=promotional'))).toBe(true);
  });

  it('does not reopen Reader when an article status poll resolves after Back',async()=>{
    await mount(390);const nativeFetch=globalThis.fetch;let resolvePoll!:(response:Response)=>void;let hold=false;const callbacks:Array<()=>void>=[];
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      if(hold&&String(input)==='/api/articles/a1'&&(init?.method??'GET')==='GET')return new Promise<Response>(resolve=>{resolvePoll=resolve});
      return (nativeFetch as typeof fetch)(input,init);
    }));
    vi.spyOn(window,'setInterval').mockImplementation((callback:TimerHandler)=>{if(typeof callback==='function')callbacks.push(callback as ()=>void);return 1 as unknown as ReturnType<typeof window.setInterval>});
    await click('.article-open');hold=true;
    await act(async()=>{callbacks.at(-1)!();await Promise.resolve()});
    expect(resolvePoll).toBeTypeOf('function');await click('.reader-toolbar .back');
    await act(async()=>{resolvePoll(await response(detail));await new Promise(r=>setTimeout(r,0))});
    expect(host.querySelector('.reading-column')).toBeNull();expect(host.querySelector('input[aria-label="Search articles"]')).not.toBeNull();
  });

  it('does not refresh or reopen an old article when a fact-check request resolves after navigation',async()=>{
    const wasEnabled=detail.factCheckEnabled;detail.factCheckEnabled=true;
    try{
      await mount(390);await click('.article-open');const nativeFetch=globalThis.fetch;let resolveQueue!:(response:Response)=>void;let resolveRefresh!:(response:Response)=>void;let holdRefresh=false;
      vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
        const url=String(input);if(url==='/api/articles/a1/fact-check')return new Promise<Response>(resolve=>{resolveQueue=resolve});
        if(holdRefresh&&url==='/api/articles/a1'&&(init?.method??'GET')==='GET')return new Promise<Response>(resolve=>{resolveRefresh=resolve});
        if(url==='/api/articles/a2')return response({...detail,id:'a2',title:'A different article',archived:false});
        return (nativeFetch as typeof fetch)(input,init);
      }));
      await click('.fact-check-panel button');holdRefresh=true;
      await act(async()=>{resolveQueue(await response({status:'queued'}));await new Promise(r=>setTimeout(r,0))});
      expect(resolveRefresh).toBeTypeOf('function');await click('.reader-toolbar .back');
      await click('.filter-trigger');const archived=host.querySelector<HTMLInputElement>('.filter-toggles label:last-child input[type="checkbox"]')!;
      await act(async()=>{archived.click();await new Promise(r=>setTimeout(r,0))});await click('.filter-panel .primary-button');
      const otherArticle=[...host.querySelectorAll<HTMLButtonElement>('.article-open')].find(button=>button.textContent?.includes('An archived piece'))!;
      await act(async()=>{otherArticle.click();await new Promise(r=>setTimeout(r,0))});expect(host.querySelector('.reading-column h1')?.textContent).toBe('A different article');
      await act(async()=>{resolveRefresh(await response(detail));await new Promise(r=>setTimeout(r,0))});
      expect(host.querySelector('.reading-column h1')?.textContent).toBe('A different article');
    }finally{detail.factCheckEnabled=wasEnabled}
  });

  it('keeps a removed filter cleared when the open panel is later applied',async()=>{
    await mount(390);
    await click('.filter-trigger');
    const category=host.querySelector<HTMLSelectElement>('.filter-panel select')!;
    await act(async()=>{category.value='cat-work';category.dispatchEvent(new Event('change',{bubbles:true}));await Promise.resolve()});
    const showArchived=host.querySelector<HTMLInputElement>('.filter-toggles label:last-child input')!;
    await act(async()=>{showArchived.click();await Promise.resolve()});
    await click('.filter-panel .primary-button');
    expect(host.querySelectorAll('.article-open')).toHaveLength(1);
    const categoryChip=[...host.querySelectorAll<HTMLButtonElement>('.active-filters button')].find(button=>button.textContent?.includes('Category:'))!;
    await act(async()=>{categoryChip.click();await Promise.resolve()});
    const sort=host.querySelectorAll<HTMLSelectElement>('.filter-panel select')[3];
    await act(async()=>{sort.value='published';sort.dispatchEvent(new Event('change',{bubbles:true}));await Promise.resolve()});
    await click('.filter-panel .primary-button');
    expect(host.querySelectorAll('.article-open')).toHaveLength(2);
    expect(host.querySelector('.active-filters')?.textContent).not.toContain('Category:');
  });

  it('anchors factual claims to exact source text and hides fact markers and assessment panels together',async()=>{
    const previous=detail.factCheck;const wasEnabled=detail.factCheckEnabled;
    detail.factCheckEnabled=true;detail.factCheck={revisionId:'v1',inputHash:'hash',claims:[{blockId:'p1',quote:'The exact source wording stays unchanged.',label:'disputed',explanation:'The evidence covers a different publication date.',checkedAt:'2026-11-30T12:00:00Z',evidence:[{requestedUrl:'https://fieldnotes.example/evidence',finalUrl:'https://fieldnotes.example/evidence',title:'Evidence',quote:'Dated evidence excerpt.',retrievalStatus:'matched',retrievedAt:'2026-11-30T11:59:00Z'}]}]};
    try{
      await mount(390);await click('.article-open');
      const marker=host.querySelector<HTMLButtonElement>('.fact-marker')!;expect(marker.textContent).toContain('The exact source wording stays unchanged.');
      await act(async()=>marker.click());expect(host.textContent).toContain('Dated evidence excerpt.');expect(host.textContent).toContain('Checked');
      await click('button[aria-label="More article actions"]');const hide=[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('Hide assessments'))!;
      await act(async()=>{hide.click();await new Promise(r=>setTimeout(r,0))});
      expect(host.querySelector('.fact-marker')).toBeNull();expect(host.querySelector('.assessment')).toBeNull();expect(host.textContent).toContain('The exact source wording stays unchanged.');
    }finally{detail.factCheck=previous;detail.factCheckEnabled=wasEnabled}
  });

  it('flushes the latest reading position before leaving the Reader', async()=>{
    const requests=await mount(390);
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
    const block=host.querySelector<HTMLElement>('[data-block-id="p1"]')!;
    block.getBoundingClientRect=()=>({top:35,bottom:135,left:0,right:100,width:100,height:100,x:0,y:35,toJSON(){}} as DOMRect);
    Object.defineProperty(window,'scrollY',{configurable:true,value:250});
    await act(async()=>window.dispatchEvent(new Event('scroll')));
    await click('.reader-toolbar .back');
    const saved=requests.find(request=>request.method==='PATCH'&&request.body.readingPosition);
    expect(saved?.body.readingPosition).toMatchObject({revisionId:'v1',blockId:'p1',fraction:0.55});
    expect(host.querySelector('.reading-column')).toBeNull();
  });

  it('reports a rejected position save while Reader stays open and retries the same position',async()=>{
    await mount(390);const nativeFetch=globalThis.fetch;let positionAttempts=0;const attempted: any[]=[];
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      if(String(input)==='/api/articles/a1'&&init?.method==='PATCH'){
        const body=JSON.parse(String(init.body));if(body.readingPosition){attempted.push(body.readingPosition);positionAttempts++;if(positionAttempts===1)return response({error:'save failed'},500)}
      }
      return (nativeFetch as typeof fetch)(input,init);
    }));
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
    const block=host.querySelector<HTMLElement>('[data-block-id="p1"]')!;
    block.getBoundingClientRect=()=>({top:35,bottom:135,left:0,right:100,width:100,height:100,x:0,y:35,toJSON(){}} as DOMRect);
    Object.defineProperty(window,'scrollY',{configurable:true,value:250});
    await act(async()=>window.dispatchEvent(new Event('scroll')));
    await act(async()=>{await new Promise(r=>setTimeout(r,950))});
    expect(host.querySelector('.reading-column')).not.toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reading position could not be saved');
    await click('.inline-error button');
    expect(positionAttempts).toBe(2);expect(attempted[1]).toEqual(attempted[0]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps a failed position save retryable after Back unmounts Reader',async()=>{
    await mount(390);await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
    const nativeFetch=globalThis.fetch;let rejectFirst!:(response:Response)=>void;let positionAttempts=0;const attempted:any[]=[];
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      if(String(input)==='/api/articles/a1'&&init?.method==='PATCH'){
        const body=JSON.parse(String(init.body));if(body.readingPosition){attempted.push(body.readingPosition);positionAttempts++;if(positionAttempts===1)return new Promise<Response>(resolve=>{rejectFirst=resolve})}
      }
      return (nativeFetch as typeof fetch)(input,init);
    }));
    const block=host.querySelector<HTMLElement>('[data-block-id="p1"]')!;
    block.getBoundingClientRect=()=>({top:35,bottom:135,left:0,right:100,width:100,height:100,x:0,y:35,toJSON(){}} as DOMRect);
    Object.defineProperty(window,'scrollY',{configurable:true,value:250});
    await act(async()=>window.dispatchEvent(new Event('scroll')));
    await click('.reader-toolbar .back');
    expect(host.querySelector('.reading-column')).toBeNull();expect(host.querySelector('input[aria-label="Search articles"]')).not.toBeNull();
    await act(async()=>{rejectFirst(new Response(JSON.stringify({error:'save failed'}),{status:500,headers:{'content-type':'application/json'}}));await new Promise(r=>setTimeout(r,10))});
    expect(host.querySelector('.reading-column')).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reading position could not be saved');
    const retry=[...host.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent==='Retry reading position')!;
    await act(async()=>{retry.click();await new Promise(r=>setTimeout(r,10))});
    expect(positionAttempts).toBe(2);expect(attempted[1]).toEqual(attempted[0]);
    expect(host.querySelector('[role="alert"]')).toBeNull();expect(host.querySelector('.reading-column')).toBeNull();
  });

  it('keeps the same position retryable after repeated Retry failure, polling, and reopening the article',async()=>{
    await mount(390);let positionAttempts=0;const attempted:any[]=[];const nativeFetch=globalThis.fetch;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      if(String(input)==='/api/articles/a1'&&init?.method==='PATCH'){
        const body=JSON.parse(String(init.body));if(body.readingPosition){attempted.push(body.readingPosition);positionAttempts++;if(positionAttempts<3)return response({error:'save failed'},500);return response({...detail,readingPosition:body.readingPosition})}
      }
      return (nativeFetch as typeof fetch)(input,init);
    }));
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
    const block=host.querySelector<HTMLElement>('[data-block-id="p1"]')!;block.getBoundingClientRect=()=>({top:35,bottom:135,left:0,right:100,width:100,height:100,x:0,y:35,toJSON(){}} as DOMRect);
    Object.defineProperty(window,'scrollY',{configurable:true,value:250});await act(async()=>window.dispatchEvent(new Event('scroll')));await act(async()=>{await new Promise(r=>setTimeout(r,950))});
    const intended=attempted[0];expect(intended.fraction).toBe(0.55);await click('.reader-toolbar .back');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reading position could not be saved');
    await click('.inline-error button');expect(positionAttempts).toBe(2);expect(attempted[1]).toEqual(intended);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reading position could not be saved');expect(host.querySelector('.inline-error button')?.textContent).toBe('Retry reading position');
    await act(async()=>{document.dispatchEvent(new Event('visibilitychange'));await new Promise(r=>setTimeout(r,0))});
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,10))});await click('.reader-toolbar .back');
    expect(host.querySelector('.inline-error button')?.textContent).toBe('Retry reading position');
    await click('.inline-error button');expect(positionAttempts).toBe(3);expect(attempted[2]).toEqual(intended);expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps the failed position alert and retry visible through a 30-second library poll',async()=>{
    await mount(390);const nativeFetch=globalThis.fetch;let positionAttempts=0;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      if(String(input)==='/api/articles/a1'&&init?.method==='PATCH'){
        const body=JSON.parse(String(init.body));if(body.readingPosition){positionAttempts++;if(positionAttempts===1)return response({error:'save failed'},500)}
      }
      return (nativeFetch as typeof fetch)(input,init);
    }));
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
    const block=host.querySelector<HTMLElement>('[data-block-id="p1"]')!;block.getBoundingClientRect=()=>({top:35,bottom:135,left:0,right:100,width:100,height:100,x:0,y:35,toJSON(){}} as DOMRect);
    Object.defineProperty(window,'scrollY',{configurable:true,value:250});await act(async()=>window.dispatchEvent(new Event('scroll')));
    await act(async()=>{await new Promise(r=>setTimeout(r,950))});
    expect(positionAttempts).toBe(1);expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reading position could not be saved');
    await click('.reader-toolbar .back');
    // The 30-second interval and visibility event use the same silent refresh handler.
    await act(async()=>{document.dispatchEvent(new Event('visibilitychange'));await new Promise(r=>setTimeout(r,0))});
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reading position could not be saved');
    expect([...host.querySelectorAll('button')].some(button=>button.textContent==='Retry reading position')).toBe(true);
    await click('.inline-error button');expect(positionAttempts).toBe(2);expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps the failed position alert when Back refresh started before rejection returns later',async()=>{
    await mount(390);const nativeFetch=globalThis.fetch;let rejectPosition!:(response:Response)=>void;let resolveRefresh!:(response:Response)=>void;let holdRefresh=false;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);
      if(url==='/api/articles'&&holdRefresh)return new Promise<Response>(resolve=>{resolveRefresh=resolve});
      if(url==='/api/articles/a1'&&init?.method==='PATCH'&&JSON.parse(String(init.body)).readingPosition)return new Promise<Response>(resolve=>{rejectPosition=resolve});
      return (nativeFetch as typeof fetch)(input,init);
    }));
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
    const block=host.querySelector<HTMLElement>('[data-block-id="p1"]')!;block.getBoundingClientRect=()=>({top:35,bottom:135,left:0,right:100,width:100,height:100,x:0,y:35,toJSON(){}} as DOMRect);
    Object.defineProperty(window,'scrollY',{configurable:true,value:250});await act(async()=>window.dispatchEvent(new Event('scroll')));
    holdRefresh=true;await click('.reader-toolbar .back');expect(host.querySelector('.reading-column')).toBeNull();expect(resolveRefresh).toBeTypeOf('function');
    await act(async()=>{rejectPosition(new Response(JSON.stringify({error:'save failed'}),{status:500,headers:{'content-type':'application/json'}}));await new Promise(r=>setTimeout(r,10))});
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reading position could not be saved');
    holdRefresh=false;await act(async()=>{resolveRefresh(await response(summaries));await new Promise(r=>setTimeout(r,10))});
    expect(host.querySelector('.reading-column')).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reading position could not be saved');
    expect([...host.querySelectorAll('button')].some(button=>button.textContent==='Retry reading position')).toBe(true);
  });

  it('serializes per-article position writes and flushes the latest pending position after the first request',async()=>{
    await mount(390);const nativeFetch=globalThis.fetch;let resolveFirst!:(response:Response)=>void;let stored:any=null;const attempted:any[]=[];
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);if(url==='/api/articles/a1'&&init?.method==='PATCH'){
        const body=JSON.parse(String(init.body));if(body.readingPosition){attempted.push(body.readingPosition);if(attempted.length===1)return new Promise<Response>(resolve=>{resolveFirst=resolve});stored=body.readingPosition;return response({...detail,...body,...{readingPosition:stored}})}
      }
      return (nativeFetch as typeof fetch)(input,init);
    }));
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
    const block=host.querySelector<HTMLElement>('[data-block-id="p1"]')!;let top=50;block.getBoundingClientRect=()=>({top,bottom:top+100,left:0,right:100,width:100,height:100,x:0,y:top,toJSON(){}} as DOMRect);
    Object.defineProperty(window,'scrollY',{configurable:true,value:100});await act(async()=>window.dispatchEvent(new Event('scroll')));await act(async()=>{await new Promise(r=>setTimeout(r,930))});
    expect(attempted).toHaveLength(1);top=10;await act(async()=>window.dispatchEvent(new Event('scroll')));await click('.reader-toolbar .back');
    expect(host.querySelector('.reading-column')).toBeNull();expect(attempted).toHaveLength(1);
    await act(async()=>{resolveFirst(await response({...detail,readingPosition:attempted[0]}));await new Promise(r=>setTimeout(r,20))});
    expect(attempted).toHaveLength(2);expect(attempted[1]).not.toEqual(attempted[0]);expect(stored).toEqual(attempted[1]);expect(host.querySelector('.reading-column')).toBeNull();
  });

  it('retires a failed older position after a newer automatic save succeeds',async()=>{
    await mount(390);const nativeFetch=globalThis.fetch;const attempted:any[]=[];let stored:any=null;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      if(String(input)==='/api/articles/a1'&&init?.method==='PATCH'){
        const body=JSON.parse(String(init.body));if(body.readingPosition){attempted.push(body.readingPosition);if(attempted.length===1)return response({error:'save failed'},500);stored=body.readingPosition;return response({...detail,readingPosition:stored})}
      }
      return (nativeFetch as typeof fetch)(input,init);
    }));
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
    const block=host.querySelector<HTMLElement>('[data-block-id="p1"]')!;let top=35;
    block.getBoundingClientRect=()=>({top,bottom:top+100,left:0,right:100,width:100,height:100,x:0,y:top,toJSON(){}} as DOMRect);
    Object.defineProperty(window,'scrollY',{configurable:true,value:250});await act(async()=>window.dispatchEvent(new Event('scroll')));
    await act(async()=>{await new Promise(r=>setTimeout(r,950))});expect(attempted[0].fraction).toBe(0.55);
    expect(host.querySelector('.inline-error button')).not.toBeNull();top=10;
    await act(async()=>window.dispatchEvent(new Event('scroll')));await act(async()=>{await new Promise(r=>setTimeout(r,950))});
    expect(attempted.map(position=>position.fraction)).toEqual([0.55,0.8]);expect(stored.fraction).toBe(0.8);
    expect(host.querySelector('.inline-error')).toBeNull();
  });

  it('serializes a delayed retry before the latest position so the retry cannot commit last',async()=>{
    await mount(390);const nativeFetch=globalThis.fetch;const attempted:any[]=[];let stored:any=null;let finishRetry!:(response:Response)=>void;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      if(String(input)==='/api/articles/a1'&&init?.method==='PATCH'){
        const body=JSON.parse(String(init.body));if(body.readingPosition){attempted.push(body.readingPosition);if(attempted.length===1)return response({error:'save failed'},500);if(attempted.length===2)return new Promise<Response>(resolve=>{finishRetry=resolve});stored=body.readingPosition;return response({...detail,readingPosition:stored})}
      }
      return (nativeFetch as typeof fetch)(input,init);
    }));
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
    const block=host.querySelector<HTMLElement>('[data-block-id="p1"]')!;let top=35;
    block.getBoundingClientRect=()=>({top,bottom:top+100,left:0,right:100,width:100,height:100,x:0,y:top,toJSON(){}} as DOMRect);
    Object.defineProperty(window,'scrollY',{configurable:true,value:250});await act(async()=>window.dispatchEvent(new Event('scroll')));await act(async()=>{await new Promise(r=>setTimeout(r,950))});
    await click('.inline-error button');await act(async()=>{await new Promise(r=>setTimeout(r,0))});expect(attempted.map(x=>x.fraction)).toEqual([0.55,0.55]);
    top=10;await act(async()=>window.dispatchEvent(new Event('scroll')));await act(async()=>{await new Promise(r=>setTimeout(r,950))});
    await act(async()=>{finishRetry(await response({...detail,readingPosition:attempted[1]}));await new Promise(r=>setTimeout(r,20))});
    expect(attempted.map(x=>x.fraction)).toEqual([0.55,0.55,0.8]);expect(stored.fraction).toBe(0.8);
  });

  it('renders the verified original link occurrence and list item destinations, keeping unsafe schemes out',async()=>{
    const oldDocument=detail.document;const oldCleanup=detail.cleanup;
    const text='😀 the report is plain; then the report and the report.';const first=text.indexOf('the report',2);const second=text.indexOf('the report',first+1);const third=text.indexOf('the report',second+1);
    detail.document={blocks:[
      {id:'repeat-links',type:'paragraph',text,links:[{exactText:'the report',url:'https://fieldnotes.example/one',start:second,end:second+10},{exactText:'the report',url:'https://fieldnotes.example/two',start:third,end:third+10},{exactText:'the report',url:'javascript:alert(1)',start:first,end:first+10}]},
      {id:'list-links',type:'list',ordered:false,items:['See the report','Then the report'],links:[{exactText:'the report',url:'https://fieldnotes.example/list-one',start:4,end:14,itemIndex:0},{exactText:'the report',url:'https://fieldnotes.example/list-two',start:5,end:15,itemIndex:1}]},
      {id:'legacy-ambiguous-list',type:'list',ordered:false,items:['See the report','Then the report'],links:[{exactText:'the report',url:'https://fieldnotes.example/legacy-ambiguous'}]},
      {id:'legacy-unique-list',type:'list',ordered:false,items:['Only the report','No link here'],links:[{exactText:'the report',url:'https://fieldnotes.example/legacy-unique'}]},
      {id:'hidden-link',type:'paragraph',text:'Read a specific reference.',links:[{exactText:'specific reference',url:'https://fieldnotes.example/hidden',start:7,end:25}]},
      {id:'known-image',type:'image',objectKey:'articles/a1/known.png',alt:'Known dimensions',caption:null,sourceUrl:null,width:640,height:480},
      {id:'unavailable-image',type:'image',objectKey:'',alt:'Unavailable diagram',caption:'Original diagram caption',sourceUrl:'https://images.example/original'},
    ],completeness:'complete'};
    detail.cleanup={...oldCleanup!,decisions:[{blockId:'hidden-link',hide:true,quote:'specific reference',reason:'filler',confidence:0.9}],revisionId:'v1'};
    try{
      await mount(390);await click('.article-open');
      expect(host.querySelector<HTMLAnchorElement>('a[href="/api/articles/a1/source/telegram"]')?.textContent).toBe('Download original capture');
      const paragraph=host.querySelector('[data-block-id="repeat-links"]')!;
      expect(paragraph.textContent).toBe(text);
      expect([...paragraph.querySelectorAll('a')].map(anchor=>[anchor.textContent,anchor.getAttribute('href')])).toEqual([['the report','https://fieldnotes.example/one'],['the report','https://fieldnotes.example/two']]);
      const list=host.querySelector('[data-block-id="list-links"]')!;
      expect([...list.querySelectorAll('li a')].map(anchor=>anchor.getAttribute('href'))).toEqual(['https://fieldnotes.example/list-one','https://fieldnotes.example/list-two']);
      expect(host.querySelector('[data-block-id="legacy-ambiguous-list"] a')).toBeNull();
      expect(host.querySelector('[data-block-id="legacy-unique-list"] a')?.getAttribute('href')).toBe('https://fieldnotes.example/legacy-unique');
      const hidden=host.querySelector<HTMLElement>('[data-block-id="hidden-link"] .concealed-passage')!;
      expect(hidden.hidden).toBe(true);expect(hidden.querySelector('a')?.getAttribute('href')).toBe('https://fieldnotes.example/hidden');
      const unavailable=host.querySelector<HTMLElement>('[data-block-id="unavailable-image"]')!;
      const known=host.querySelector<HTMLElement>('[data-block-id="known-image"]')!;
      expect(known.querySelector('img')?.getAttribute('style')).toContain('aspect-ratio: 640 / 480');
      expect(known.querySelector('img')?.getAttribute('width')).toBe('640');expect(known.querySelector('img')?.getAttribute('height')).toBe('480');
      expect(unavailable.querySelector('.image-unavailable')?.getAttribute('aria-label')).toBe('Unavailable diagram');
      expect(unavailable.style.aspectRatio).toBe('');
      expect(unavailable.textContent).toContain('Original diagram caption');
      expect(unavailable.querySelector('a.image-source')?.getAttribute('href')).toBe('https://images.example/original');
      await click('.disclosure-button');expect(hidden.hidden).toBe(false);
    }finally{detail.document=oldDocument;detail.cleanup=oldCleanup}
  });

  it('keeps the newest search response when older search and clear requests resolve last',async()=>{
    await mount(390);const pending=new Map<string,(response:Response)=>void>();const nativeFetch=globalThis.fetch;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);if(url==='/api/articles'||url.startsWith('/api/articles?'))return new Promise<Response>(resolve=>pending.set(url,resolve));
      return (nativeFetch as typeof fetch)(input,init);
    }));
    await type('input[aria-label="Search articles"]','first');await act(async()=>{await new Promise(r=>setTimeout(r,0))});
    await type('input[aria-label="Search articles"]','second');await act(async()=>{await new Promise(r=>setTimeout(r,0))});
    const second=summaries.map(item=>({...item,title:'Second search result'}));
    await act(async()=>{pending.get('/api/articles?q=second')!(new Response(JSON.stringify(second),{status:200,headers:{'content-type':'application/json'}}));await new Promise(r=>setTimeout(r,0))});
    await act(async()=>{pending.get('/api/articles?q=first')!(new Response(JSON.stringify(summaries.map(item=>({...item,title:'Stale first result'}))),{status:200,headers:{'content-type':'application/json'}}));await new Promise(r=>setTimeout(r,0))});
    expect(host.textContent).toContain('Second search result');expect(host.textContent).not.toContain('Stale first result');
    await click('button[aria-label="Clear search"]');await act(async()=>{await new Promise(r=>setTimeout(r,0))});
    await click('.filter-trigger');const archived=host.querySelector<HTMLInputElement>('.filter-toggles label:last-child input[type="checkbox"]')!;
    await act(async()=>archived.click());await click('.filter-panel .primary-button');await act(async()=>{await new Promise(r=>setTimeout(r,0))});
    const archivedResult=summaries.map(item=>({...item,title:'Latest archived-filter result'}));
    await act(async()=>{pending.get('/api/articles?includeArchived=true')!(new Response(JSON.stringify(archivedResult),{status:200,headers:{'content-type':'application/json'}}));await new Promise(r=>setTimeout(r,0))});
    await act(async()=>{pending.get('/api/articles')!(new Response(JSON.stringify(summaries.map(item=>({...item,title:'Stale cleared-search result'}))),{status:200,headers:{'content-type':'application/json'}}));await new Promise(r=>setTimeout(r,0))});
    expect(host.textContent).toContain('Latest archived-filter result');expect(host.textContent).not.toContain('Stale cleared-search result');
  });

  it('does not let an older silent error clear or replace current query state',async()=>{
    await mount(390);const nativeFetch=globalThis.fetch;let resolveOld!:(response:Response)=>void;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);if(url==='/api/articles?q=old')return new Promise<Response>(resolve=>{resolveOld=resolve});
      if(url==='/api/articles?q=current')return response({error:'current query failed'},503);
      return (nativeFetch as typeof fetch)(input,init);
    }));
    await type('input[aria-label="Search articles"]','old');await act(async()=>{await new Promise(r=>setTimeout(r,0))});
    await type('input[aria-label="Search articles"]','current');await act(async()=>{await new Promise(r=>setTimeout(r,0))});
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Private access is not configured yet.');
    await act(async()=>{resolveOld(new Response(JSON.stringify(summaries.map(item=>({...item,title:'Obsolete successful poll'}))),{status:200,headers:{'content-type':'application/json'}}));await new Promise(r=>setTimeout(r,0))});
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Private access is not configured yet.');
    expect(host.textContent).not.toContain('Obsolete successful poll');
  });

  it.each(['bookmark','position'] as const)('refreshes current search and archive parameters after a delayed %s mutation',async(kind)=>{
    await mount(390);const nativeFetch=globalThis.fetch;let finishPatch!:(response:Response)=>void;const listRequests:string[]=[];
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);if(url==='/api/articles'||url.startsWith('/api/articles?')){
        listRequests.push(url);
        if(url.includes('q=current'))return response(summaries.map(item=>({...item,title:'Current active filter result'})));
      }
      if(url==='/api/articles/a1'&&init?.method==='PATCH')return new Promise<Response>(resolve=>{finishPatch=resolve});
      return (nativeFetch as typeof fetch)(input,init);
    }));
    if(kind==='bookmark')await click('button[aria-label="Bookmark A useful article"]');
    else {
      await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
      const block=host.querySelector<HTMLElement>('[data-block-id="p1"]')!;block.getBoundingClientRect=()=>({top:35,bottom:135,left:0,right:100,width:100,height:100,x:0,y:35,toJSON(){}} as DOMRect);
      Object.defineProperty(window,'scrollY',{configurable:true,value:250});await act(async()=>window.dispatchEvent(new Event('scroll')));await act(async()=>{await new Promise(r=>setTimeout(r,950))});
      expect(finishPatch).toBeTypeOf('function');await click('.reader-toolbar .back');
    }
    await type('input[aria-label="Search articles"]','current');await act(async()=>{await new Promise(r=>setTimeout(r,10))});
    expect(host.textContent).toContain('Current active filter result');
    await click('.filter-trigger');const archived=host.querySelector<HTMLInputElement>('.filter-toggles label:last-child input[type="checkbox"]')!;
    await act(async()=>archived.click());await click('.filter-panel .primary-button');await act(async()=>{await new Promise(r=>setTimeout(r,10))});
    expect(listRequests.at(-1)).toBe('/api/articles?includeArchived=true&q=current');
    await act(async()=>{finishPatch(await response({...detail,bookmarked:true}));await new Promise(r=>setTimeout(r,10))});
    expect(listRequests.at(-1)).toBe('/api/articles?includeArchived=true&q=current');
    expect(host.textContent).toContain('Current active filter result');expect(host.textContent).not.toContain('An unfiltered result');
  });

  it.each([
    {name:'null position',position:null},
    {name:'stale revision position',position:{revisionId:'v-old',blockId:'old-block',fraction:0.4}},
  ])('resets scroll to the top for a $name',async({position})=>{
    await mount(390);
    const nativeFetch=globalThis.fetch;
    const positionPatches: any[]=[];
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);const method=init?.method??'GET';
      if(url==='/api/articles/a1'&&method==='GET')return response({...detail,readingPosition:position});
      if(url==='/api/articles/a1'&&method==='PATCH'){positionPatches.push(JSON.parse(String(init?.body)));return response({...detail,...JSON.parse(String(init?.body))})}
      return (nativeFetch as typeof fetch)(input,init);
    }));
    Object.defineProperty(window,'scrollY',{configurable:true,value:250});
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,30))});
    expect(window.scrollTo).toHaveBeenCalledWith({top:0,behavior:'instant'});
    if(position)expect(positionPatches.some(patch=>patch.readingPosition===null)).toBe(true);
  });

  it('does not reopen Reader when a save resolves after Back',async()=>{
    await mount(390);await click('.article-open');
    const nativeFetch=globalThis.fetch;let resolvePatch!:(response:Response)=>void;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      if(String(input)==='/api/articles/a1'&&init?.method==='PATCH')return new Promise<Response>(resolve=>{resolvePatch=resolve});
      return (nativeFetch as typeof fetch)(input,init);
    }));
    await click('button[aria-label="Bookmark article"]');
    await click('.reader-toolbar .back');
    expect(host.querySelector('.reading-column')).toBeNull();
    await act(async()=>{resolvePatch(new Response(JSON.stringify({...detail,bookmarked:true}),{status:200,headers:{'content-type':'application/json'}}));await new Promise(r=>setTimeout(r,10))});
    expect(host.querySelector('.reading-column')).toBeNull();expect(host.querySelector('input[aria-label="Search articles"]')).not.toBeNull();
  });

  it('uses stable article URLs and supports browser Back and Forward while copying the same-origin link',async()=>{
    await mount(390);
    const writeText=vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText}});
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,10))});
    expect(window.location.pathname).toBe('/articles/a1');
    expect(host.querySelector('h1')?.textContent).toBe('A useful article');
    expect(host.textContent).not.toContain('Generated title');
    await click('button[aria-label="More article actions"]');
    const copy=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu .menu-option')].find(button=>button.textContent?.includes('Copy article link'))!;
    await act(async()=>{copy.click();await new Promise(r=>setTimeout(r,0))});
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/articles/a1`);
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Article link copied');
    await act(async()=>{window.history.back();await new Promise(r=>setTimeout(r,20))});
    expect(window.location.pathname).toBe('/');expect(host.querySelector('input[aria-label="Search articles"]')).not.toBeNull();
    await act(async()=>{window.history.forward();await new Promise(r=>setTimeout(r,20))});
    expect(window.location.pathname).toBe('/articles/a1');expect(host.querySelector('.reading-column')).not.toBeNull();
    writeText.mockRejectedValueOnce(new Error('clipboard unavailable'));
    await click('button[aria-label="More article actions"]');
    const copyAgain=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu .menu-option')].find(button=>button.textContent?.includes('Copy article link'))!;
    await act(async()=>{copyAgain.click();await new Promise(r=>setTimeout(r,0))});
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Could not copy the article link');
  });

  it('opens a direct archived article permalink and shows a not-found state for missing IDs',async()=>{
    await mount(390,'/articles/a2');await act(async()=>{await new Promise(r=>setTimeout(r,10))});
    expect(host.querySelector('.reading-column h1')?.textContent).toBe('An archived piece');
    expect(host.textContent).toContain('Archived');
    expect((globalThis.fetch as any).mock.calls.some(([url]:[string])=>url==='/api/articles/a2')).toBe(true);
    if(root)await act(async()=>root!.unmount());root=undefined;host?.remove();
    await mount(390,'/articles/missing');await act(async()=>{await new Promise(r=>setTimeout(r,10))});
    expect(host.querySelector('h1')?.textContent).toBe('Article not found.');
    expect(host.querySelector('.reader-toolbar')).toBeNull();
  });

  it('shows an invalid-link state for malformed article paths',async()=>{
    await mount(390,'/articles/%ZZ');await act(async()=>{await new Promise(r=>setTimeout(r,0))});
    expect(host.querySelector('h1')?.textContent).toBe('This article link is invalid.');
    expect((globalThis.fetch as any).mock.calls.some(([url]:[string])=>String(url).startsWith('/api/articles/%'))).toBe(false);
  });

  it('does not let a stale direct-link response replace the newer browser route',async()=>{
    await mount(390);
    let resolveFirst!:(response:Response)=>void;
    const nativeFetch=globalThis.fetch;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>String(input)==='/api/articles/a1'&&(init?.method??'GET')==='GET'?new Promise<Response>(resolve=>{resolveFirst=resolve}):(nativeFetch as typeof fetch)(input,init)));
    window.history.pushState({personalReader:true,articleFromList:true,articleId:'a1'},'','/articles/a1');
    await act(async()=>{window.dispatchEvent(new PopStateEvent('popstate'));await new Promise(r=>setTimeout(r,0))});
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Opening article');
    window.history.pushState({personalReader:true,articleFromList:true,articleId:'a2'},'','/articles/a2');
    await act(async()=>{window.dispatchEvent(new PopStateEvent('popstate'));await new Promise(r=>setTimeout(r,10))});
    expect(host.querySelector('.reading-column h1')?.textContent).toBe('An archived piece');
    await act(async()=>{resolveFirst(await response({...detail,generatedTitle:true}));await new Promise(r=>setTimeout(r,0))});
    expect(window.location.pathname).toBe('/articles/a2');expect(host.querySelector('.reading-column h1')?.textContent).toBe('An archived piece');
  });

  it('shows a private-access error state when a direct article request is denied',async()=>{
    await mount(390);
    const nativeFetch=globalThis.fetch;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>String(input)==='/api/articles/a1'&&(init?.method??'GET')==='GET'?response({error:'denied'},403):(nativeFetch as typeof fetch)(input,init)));
    window.history.pushState({},'','/articles/a1');
    await act(async()=>{window.dispatchEvent(new PopStateEvent('popstate'));await new Promise(r=>setTimeout(r,0))});
    expect(host.querySelector('h1')?.textContent).toBe('Article unavailable.');
    expect(host.textContent).toContain('Sign in through your private access gate');
  });

  it('confirms permanent deletion, replaces the permalink after success, and retains context on cleanup failure',async()=>{
    await mount(390);await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,10))});
    await click('button[aria-label="More article actions"]');
    const remove=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu .menu-option')].find(button=>button.textContent?.includes('Delete permanently'))!;
    await act(async()=>remove.click());
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('A useful article');
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('stored content');
    await click('.delete-confirmation-actions button:first-child');
    expect(window.location.pathname).toBe('/articles/a1');
    expect(host.querySelector('.reading-column h1')?.textContent).toBe('A useful article');
    expect((globalThis.fetch as any).mock.calls.some(([url,init]:[string,RequestInit])=>url==='/api/articles/a1'&&init?.method==='DELETE')).toBe(false);
    const confirmAgain=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu .menu-option')].find(button=>button.textContent?.includes('Delete permanently'))!;
    await act(async()=>confirmAgain.click());
    await click('.delete-confirmation-actions button:last-child');
    expect(window.location.pathname).toBe('/');expect(host.querySelector('.reader-toolbar')).toBeNull();
    expect((globalThis.fetch as any).mock.calls.some(([url,init]:[string,RequestInit])=>url==='/api/articles/a1'&&init?.method==='DELETE')).toBe(true);

    if(root)await act(async()=>root!.unmount());root=undefined;host?.remove();
    await mount(390,'/articles/a1');
    const nativeFetch=globalThis.fetch;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>String(input)==='/api/articles/a1'&&init?.method==='DELETE'?response({error:'cleanup pending',code:'deletion_pending'},503):(nativeFetch as typeof fetch)(input,init)));
    await act(async()=>{await new Promise(r=>setTimeout(r,10))});await click('button[aria-label="More article actions"]');
    const retryRemove=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu .menu-option')].find(button=>button.textContent?.includes('Delete permanently'))!;
    await act(async()=>retryRemove.click());await click('.delete-confirmation-actions button:last-child');await act(async()=>{await new Promise(r=>setTimeout(r,0))});
    expect(host.querySelector('.reading-column h1')?.textContent).toBe('A useful article');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Retry cleanup');
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('Retry cleanup');
    expect(host.querySelector('.delete-confirmation-actions button')?.textContent).not.toContain('Cancel');
  });

  it('restores a pending deletion banner and retry action from the article permalink after reload',async()=>{
    await mount(390,'/articles/a1',{deletionPending:true});await act(async()=>{await new Promise(r=>setTimeout(r,10))});
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Deletion cleanup is pending');
    await click('button[aria-label="More article actions"]');
    const retry=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu .menu-option')].find(button=>button.textContent?.includes('Retry deletion cleanup'))!;
    expect(retry).toBeTruthy();
    await act(async()=>{retry.click();await new Promise(r=>setTimeout(r,10))});
    expect(window.location.pathname).toBe('/');
    expect(host.querySelector('.reading-column')).toBeNull();
  });

  it('keeps the article open unless the delete endpoint returns a valid success acknowledgement',async()=>{
    await mount(390);
    const nativeFetch=globalThis.fetch;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>String(input)==='/api/articles/a1'&&init?.method==='DELETE'?response({ok:false}):(nativeFetch as typeof fetch)(input,init)));
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,10))});
    await click('button[aria-label="More article actions"]');
    const remove=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu .menu-option')].find(button=>button.textContent?.includes('Delete permanently'))!;
    await act(async()=>remove.click());await click('.delete-confirmation-actions button:last-child');await act(async()=>{await new Promise(r=>setTimeout(r,0))});
    expect(window.location.pathname).toBe('/articles/a1');
    expect(host.querySelector('.reading-column h1')?.textContent).toBe('A useful article');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Deletion could not be confirmed');
  });

  it('does not apply a stale deletion failure to a newly opened instance of the same article',async()=>{
    await mount(390);
    const nativeFetch=globalThis.fetch;let resolveDelete!:(response:Response)=>void;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>String(input)==='/api/articles/a1'&&init?.method==='DELETE'?new Promise<Response>(resolve=>{resolveDelete=resolve}):(nativeFetch as typeof fetch)(input,init)));
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,10))});
    await click('button[aria-label="More article actions"]');
    const remove=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu .menu-option')].find(button=>button.textContent?.includes('Delete permanently'))!;
    await act(async()=>remove.click());await click('.delete-confirmation-actions button:last-child');
    expect(resolveDelete).toBeTypeOf('function');
    await act(async()=>{window.history.back();await new Promise(r=>setTimeout(r,20))});
    expect(window.location.pathname).toBe('/');
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,10))});
    expect(window.location.pathname).toBe('/articles/a1');
    await act(async()=>{resolveDelete(await response({error:'cleanup pending',code:'deletion_pending'},503));await new Promise(r=>setTimeout(r,0))});
    expect(host.querySelector('.reading-column h1')?.textContent).toBe('A useful article');
    expect(host.textContent).not.toContain('Deletion cleanup is pending');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('does not clear fresh position or list state when a stale deletion succeeds',async()=>{
    await mount(390);
    const nativeFetch=globalThis.fetch;let resolveDelete!:(response:Response)=>void;let resolvePatch!:(response:Response)=>void;let resolveList!:(response:Response)=>void;let holdList=false;
    vi.stubGlobal('fetch',vi.fn((input:RequestInfo|URL,init?:RequestInit)=>{
      const url=String(input);const method=init?.method??'GET';
      if(url==='/api/articles/a1'&&method==='DELETE')return new Promise<Response>(resolve=>{resolveDelete=resolve});
      if(url==='/api/articles/a1'&&method==='PATCH')return new Promise<Response>(resolve=>{resolvePatch=resolve});
      if(holdList&&(url==='/api/articles'||url.startsWith('/api/articles?')))return new Promise<Response>(resolve=>{resolveList=resolve});
      return (nativeFetch as typeof fetch)(input,init);
    }));
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
    await click('button[aria-label="More article actions"]');
    const remove=[...host.querySelectorAll<HTMLButtonElement>('.reader-menu .menu-option')].find(button=>button.textContent?.includes('Delete permanently'))!;
    await act(async()=>remove.click());await click('.delete-confirmation-actions button:last-child');
    expect(resolveDelete).toBeTypeOf('function');
    await act(async()=>{window.history.back();await new Promise(r=>setTimeout(r,20))});
    await click('.article-open');await act(async()=>{await new Promise(r=>setTimeout(r,220))});
    const block=host.querySelector<HTMLElement>('[data-block-id="p1"]')!;block.getBoundingClientRect=()=>({top:35,bottom:135,left:0,right:100,width:100,height:100,x:0,y:35,toJSON(){}} as DOMRect);
    Object.defineProperty(window,'scrollY',{configurable:true,value:250});
    await act(async()=>window.dispatchEvent(new Event('scroll')));await act(async()=>{await new Promise(r=>setTimeout(r,950))});
    expect(resolvePatch).toBeTypeOf('function');
    holdList=true;
    await act(async()=>{resolveDelete(await response({ok:true}));await new Promise(r=>setTimeout(r,0))});
    expect(resolveList).toBeTypeOf('function');
    await act(async()=>{resolvePatch(new Response(JSON.stringify({error:'position unavailable'}),{status:500,headers:{'content-type':'application/json'}}));await new Promise(r=>setTimeout(r,0))});
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Reading position could not be saved');
    await act(async()=>{window.history.back();await new Promise(r=>setTimeout(r,20))});
    expect(window.location.pathname).toBe('/');
    expect(host.querySelector('.article-open')?.textContent).toContain('A useful article');
    await act(async()=>{resolveList(await response(summaries));await new Promise(r=>setTimeout(r,0))});
  });
});
