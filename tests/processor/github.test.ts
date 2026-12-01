import { describe, expect, it } from 'vitest';
import type { SourceCapture } from '../../src/shared/contracts.ts';
import { extractDocument } from '../../src/processor/extract.ts';
import { fetchSource } from '../../src/processor/fetch.ts';
import { isGitHubRepositoryUrl } from '../../src/processor/github.ts';
import { isRepositoryDocument } from '../../src/shared/repository.ts';

const githubUrl = 'https://github.com/acme/widget?tab=readme#readme';
const capture = (rawHtml: string, url = githubUrl): SourceCapture => ({
  submittedUrl: url, finalUrl: url, status: 200, contentType: 'text/html', rawBytes: new TextEncoder().encode(rawHtml), rawHtml,
  text: null, media: [], capturedAt: '2026-11-30T00:00:00.000Z',
});

describe('GitHub repository capture', () => {
  it('handles the current About layout without blank rows, branding, consultancy copy or nested usage evidence', () => {
    const raw = `<main><meta name="octolytics-dimension-repository_nwo" content="acme/review-lens">
      <section><h2><span>About</span></h2><p data-component="Text">Review Lens groups AI code changes into review topics.</p></section>
      <article class="markdown-body"><h1>Review Lens</h1>
      <p><img src="/acme/review-lens/raw/main/logo.svg" alt="Review Lens logo" width="96" height="96"></p>
      <blockquote><p>Review the decisions behind code changes.</p></blockquote>
      <p>A plugin for reviewing AI agent decisions, trade-offs and hidden side effects.</p>
      <p><img src="/acme/review-lens/raw/main/review.jpg" alt="Review topics and comments"></p>
      <p><img src="https://camo.githubusercontent.com/hash/encoded" data-canonical-src="https://cdn.example/badges/logo.svg" width="22" height="16" alt=""> Built by a design and engineering consultancy for startups.</p>
      <h2>Usage</h2><h3>Install</h3><p>Install the plugin in your local development environment.</p>
      <h3>Dev Containers</h3><p>Other IDEs may need these environment parameters.</p>
      <h3>Update</h3><p>Then restart the session.</p><h3>Commands</h3><p>Replace the prefix when running each command.</p>
      </article></main>`;
    const doc = extractDocument(capture(raw, 'https://github.com/acme/review-lens'));
    expect(doc.sourceMetadata?.title).toBe('Review Lens');
    expect(doc.blocks.filter(block => 'text' in block && !block.text.trim())).toEqual([]);
    expect(doc.blocks.filter(block => block.type === 'image').map(block => block.alt)).toEqual(['Review topics and comments']);
    const byId = new Map(doc.blocks.map(block => [block.id, block]));
    const evidence = doc.repository!.evidenceBlockIds.map(id => JSON.stringify(byId.get(id))).join(' ');
    expect(evidence).toContain('AI agent decisions');
    expect(evidence).not.toMatch(/consultancy|environment parameters|restart the session|prefix|Install the plugin/);
    const fallback = doc.repository!.fallbackBlockIds.map(id => byId.get(id));
    expect(fallback).toHaveLength(1);
    expect(fallback.every(block => block?.type === 'paragraph')).toBe(true);
  });
  it('accepts repository roots and rejects deceptive, credentialed, reserved, and subpath URLs', () => {
    for (const url of ['https://github.com/acme/widget', 'http://www.github.com/acme/widget.git/', 'https://github.com/Acme/Widget?x=1#readme']) expect(isGitHubRepositoryUrl(url)).toBe(true);
    for (const url of ['https://github.com.evil.test/acme/widget', 'https://github.com@evil.test/acme/widget', 'https://alice:secret@github.com/acme/widget', 'https://github.com:444/acme/widget', 'https://github.com/acme/widget/tree/main', 'https://github.com/login/foo', 'https://github.com/acme']) expect(isGitHubRepositoryUrl(url)).toBe(false);
  });

  it('does not strand a list introduction or mistake an illustrated logo benchmark for branding', () => {
    const raw = '<article class="markdown-body"><h1>Review Lens</h1><p>Review Lens helps reviewers check the following:</p><ul><li>Find changes affecting multiple public API consumers.</li><li>Inspect decisions that introduce hidden side effects.</li></ul><img src="/output.jpg" alt="Logo recognition benchmark output"></article>';
    const doc = extractDocument(capture(raw));
    const fallback = doc.blocks.filter(block => doc.repository!.fallbackBlockIds.includes(block.id));
    expect(fallback).toHaveLength(1);
    expect(fallback[0].type).toBe('list');
    expect(doc.repository!.imageBlockIds).toHaveLength(1);
  });

  it('captures only repository description and rendered README, with clean bounded IDs', () => {
    const raw = `<!doctype html><html><head><title>Widget · GitHub</title><meta name="description" content="A tiny widget toolkit for clear, useful diagrams."></head><body>
      <nav><p>Navigation must never enter the article.</p></nav><main>
      <div id="repository-container-header"><h1>acme / widget</h1><p class="f4 my-3">A tiny widget toolkit for clear, useful diagrams.</p><img src="/assets/stats.svg" alt="Build status"></div>
      <aside><p>Sponsored: buy a premium plan today.</p></aside><div id="readme"><article class="markdown-body"><h1>Widget</h1>
      <p>Widget turns complex datasets into clear interactive diagrams.</p><p>It supports directed graphs, grouped nodes, and keyboard navigation.</p>
      <p>Limited launch offer saves teams 15% off the hosted service plan.</p>
      <p>Click here to start your free trial.</p><p>Download now and get started today.</p>
      <h2>Installation</h2><pre><code>npm install widget</code></pre><p>Configure the API token and set the service endpoint.</p>
      <ul><li>Compare multiple data series in one view</li><li>Export a diagram as PNG</li></ul>
      <figure><img src="https://user-images.githubusercontent.com/100/diagram.png" alt="Diagram showing grouped nodes"><figcaption>Grouped node layout</figcaption></figure>
      <p><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"><a href="/releases"><img src="https://img.shields.io/badge/release-current.svg" alt="Release badge"><span>Read release notes</span></a></p>
      </article></div><section><h2>About</h2><p>License details and repository statistics</p></section></main></body></html>`;
    const doc = extractDocument(capture(raw));
    expect(doc.captureKind).toBe('fetched_link');
    expect(doc.sourceMetadata).toEqual({ title: 'Widget', author: 'acme', siteName: 'GitHub', publishedAt: null });
    expect(doc.blocks.some((block) => 'text' in block && /Navigation must never|Sponsored:|License details/i.test(block.text))).toBe(false);
    expect(doc.blocks.some((block) => block.type === 'image' && /diagram\.png/.test(block.sourceUrl ?? ''))).toBe(true);
    expect(doc.blocks.some((block) => block.type === 'image' && /shields\.io/.test(block.sourceUrl ?? ''))).toBe(false);
    expect(doc.blocks.some((block) => 'text' in block && block.text.includes('Read release notes'))).toBe(true);
    expect(doc.blocks.some((block) => 'text' in block && block.text.includes('Read release notes') && block.links?.some((link) => link.url === 'https://github.com/releases'))).toBe(true);
    expect(doc.repository).toMatchObject({ kind: 'github', name: 'acme/widget', url: 'https://github.com/acme/widget' });
    expect(isRepositoryDocument(doc, githubUrl)).toBe(true);
    expect(doc.repository?.fallbackBlockIds.length).toBeGreaterThan(0);
    expect(doc.repository?.fallbackBlockIds.length).toBeLessThanOrEqual(5);
    const byId = new Map(doc.blocks.map((block) => [block.id, block]));
    expect(doc.repository?.fallbackBlockIds.every((id) => byId.has(id))).toBe(true);
    const fallbackText = doc.repository?.fallbackBlockIds.map((id) => { const block = byId.get(id)!; return 'text' in block ? block.text : block.type === 'list' ? block.items.join(' ') : ''; }).join(' ') ?? '';
    expect(fallbackText).not.toMatch(/install|configure|token|endpoint/i);
    expect(fallbackText).not.toMatch(/Click here to start your free trial|Download now and get started today/i);
    const evidenceText = doc.repository?.evidenceBlockIds.map((id) => { const block = byId.get(id)!; return 'text' in block ? block.text : block.type === 'list' ? block.items.join(' ') : ''; }).join(' ') ?? '';
    expect(evidenceText).not.toMatch(/install|configure|token|endpoint/i);
    expect(evidenceText).not.toMatch(/15% off/i);
    expect(evidenceText).not.toMatch(/Click here to start your free trial|Download now and get started today/i);
  });

  it('captures a repository description when no rendered README is available', () => {
    const doc = extractDocument(capture('<html><head><meta property="og:description" content="A small library that renders accurate charts from local data."><meta name="octolytics-dimension-repository_nwo" content="acme/widget"></head><body><main><h1>acme/widget <span>Public</span></h1><p data-testid="about-description">A small library that renders accurate charts from local data.</p><table><tr><td>12 files</td></tr></table></main></body></html>'));
    expect(doc.repository).toMatchObject({ kind: 'github', name: 'acme/widget', fallbackBlockIds: expect.any(Array) });
    expect(doc.blocks.filter((block) => block.type !== 'heading')).toMatchObject([{ type: 'paragraph', text: 'A small library that renders accurate charts from local data.' }]);
    expect(doc.blocks.some((block) => 'text' in block && /12 files/.test(block.text))).toBe(false);
  });

  it('classifies a shortened external URL by its final GitHub repository root', () => {
    const submittedUrl = 'https://short.example/link?x=1#notes';
    const finalUrl = 'https://github.com/acme/widget';
    const raw = '<main><div id="repository-container-header"><h1>acme/widget</h1><p data-testid="about-description">A small library that renders accurate charts from local data.</p></div><div id="readme"><article class="markdown-body"><p>Render accurate charts from local data across a range of display sizes.</p></article></div></main>';
    const doc = extractDocument({ ...capture(raw, submittedUrl), finalUrl });
    expect(doc).toMatchObject({ captureKind: 'fetched_link', sourceMetadata: { title: 'acme/widget', author: 'acme', siteName: 'GitHub' }, repository: { kind: 'github', name: 'acme/widget', url: finalUrl, submittedUrl } });
    expect(doc.blocks.some((block) => 'text' in block && /repository-container-header|Sponsored/i.test(block.text))).toBe(false);
    expect(isRepositoryDocument(doc, submittedUrl, finalUrl)).toBe(true);
  });

  it('keeps project-purpose CLI descriptions while excluding setup references and parameter screenshots', () => {
    const raw = '<main><div id="repository-container-header"><h1>acme/maps</h1><p data-testid="about-description">A CLI that converts spatial datasets into clear interactive maps.</p></div><div id="readme"><article class="markdown-body"><p>This package provides a command line interface for mapping local transit routes.</p><h2>Settings</h2><p>Set the token parameter and endpoint for each provider.</p><img src="https://user-images.githubusercontent.com/100/settings.png" alt="Configuration settings panel"><h2>Examples</h2><p>Compare transit routes across neighborhoods with colored overlays and accessible labels.</p><img src="https://user-images.githubusercontent.com/100/map.png" alt="Map comparing routes by neighborhood"></article></div></main>';
    const doc = extractDocument(capture(raw, 'https://github.com/acme/maps'));
    expect(doc.repository?.fallbackBlockIds.length).toBeGreaterThan(0);
    expect(doc.repository?.imageBlockIds).toHaveLength(1);
    const map = new Map(doc.blocks.map((block) => [block.id, block]));
    const evidence = doc.repository?.evidenceBlockIds.map((id) => map.get(id)).map((block) => block && 'text' in block ? block.text : '').join(' ') ?? '';
    expect(evidence).toMatch(/CLI|command line/i);
    expect(evidence).not.toMatch(/token parameter|Settings|endpoint/i);
  });

  it('keeps CLI and configuration-management purpose statements while excluding parameter instructions', () => {
    const raw = '<main><div id="repository-container-header"><h1>acme/config-manager</h1><p data-testid="about-description">A command-line tool that manages configuration files across multiple environments.</p></div><div id="readme"><article class="markdown-body"><p>Config Manager provides environment-specific settings files for command-line applications.</p><h2>Parameters</h2><p>Set the token parameter and endpoint for each deployment target.</p><h2>Usage</h2><pre><code>config-manager --config=staging</code></pre></article></div></main>';
    const doc = extractDocument(capture(raw, 'https://github.com/acme/config-manager'));
    const blockMap = new Map(doc.blocks.map((block) => [block.id, block]));
    const evidence = doc.repository?.evidenceBlockIds.map((id) => blockMap.get(id)).map((block) => block && 'text' in block ? block.text : '').join(' ') ?? '';
    expect(evidence).toMatch(/command-line tool that manages configuration files/i);
    expect(evidence).toMatch(/environment-specific settings files/i);
    expect(evidence).not.toMatch(/token parameter|deployment target|--config/i);
    expect(doc.repository?.fallbackBlockIds.length).toBeGreaterThan(0);
  });

  it('keeps noisy headings excluded through nested subsections for text and images', () => {
    const raw = '<main><div id="repository-container-header"><h1>acme/maps</h1><p data-testid="about-description">A map renderer for layered transit and neighborhood data.</p></div><div id="readme"><article class="markdown-body"><h2>Sponsors</h2><h3>Partner</h3><p>Acme Cloud provides fast deployments for this project.</p><img src="https://user-images.githubusercontent.com/100/partner.png" alt="Acme Cloud"></p><h2>Configuration</h2><h3>Defaults</h3><p>The default settings control service endpoints and credentials.</p><img src="https://user-images.githubusercontent.com/100/settings.png" alt="Settings panel"><h2>Features</h2><p>Compare transit routes across neighborhoods with colored overlays and accessible labels.</p><img src="https://user-images.githubusercontent.com/100/map.png" alt="Map comparing routes by neighborhood"></article></div></main>';
    const doc = extractDocument(capture(raw, 'https://github.com/acme/maps'));
    const blockMap = new Map(doc.blocks.map((block) => [block.id, block]));
    const selectedIds = [...(doc.repository?.evidenceBlockIds ?? []), ...(doc.repository?.fallbackBlockIds ?? [])];
    const selectedText = selectedIds.map((id) => blockMap.get(id)).map((block) => block && 'text' in block ? block.text : '').join(' ');
    expect(selectedText).not.toMatch(/Acme Cloud|fast deployments|service endpoints|credentials/i);
    expect(doc.repository?.imageBlockIds.map((id) => blockMap.get(id)).some((block) => block?.type === 'image' && /partner|settings/i.test(block.alt ?? ''))).toBe(false);
    expect(doc.repository?.imageBlockIds.map((id) => blockMap.get(id)).some((block) => block?.type === 'image' && /map comparing/i.test(block.alt ?? ''))).toBe(true);
  });

  it('excludes a mixed setup list and long list from bounded evidence and fallback IDs', () => {
    const longItems = Array.from({ length: 250 }, (_, index) => `<li>Feature ${index} supports mapping layered geographic data with precise labels.</li>`).join('');
    const html = `<main><div id="repository-container-header"><h1>acme/widget</h1><p data-testid="about-description">A useful widget for drawing maps from local data.</p></div><div id="readme"><article class="markdown-body"><ul><li>Render layered data with map markers.</li><li>Set the API token and configure the endpoint.</li></ul><h2>Parameters</h2><p>Choose the request page size and set the service endpoint for each map layer.</p><table><tr><td>token</td><td>Set the access token parameter when sending a request.</td></tr></table><h2>Project structure</h2><ul><li>src/components/MapLayer.tsx</li><li>package.json</li></ul><h2>Features</h2><ul>${longItems}</ul></article></div></main>`;
    const doc = extractDocument(capture(html));
    const selected = doc.repository!;
    const blockMap = new Map(doc.blocks.map((block) => [block.id, block]));
    expect(selected.evidenceBlockIds.every((id) => !blockMap.get(id) || blockMap.get(id)?.type !== 'list' || (blockMap.get(id) as Extract<typeof doc.blocks[number], { type: 'list' }>).items.length < 250)).toBe(true);
    expect(selected.evidenceBlockIds.some((id) => { const block = blockMap.get(id)!; return 'text' in block && /page size|service endpoint|token parameter|access token/i.test(block.text); })).toBe(false);
    expect(selected.fallbackBlockIds.some((id) => { const block = blockMap.get(id)!; return 'text' in block && /page size|service endpoint|token parameter|access token/i.test(block.text); })).toBe(false);
    const fallbackChars = selected.fallbackBlockIds.reduce((total, id) => { const block = blockMap.get(id)!; return total + ('text' in block ? block.text.length : block.type === 'list' ? block.items.join(' ').length : 0); }, 0);
    expect(fallbackChars).toBeLessThanOrEqual(1_000);
    expect(selected.evidenceBlockIds.reduce((total, id) => { const block = blockMap.get(id)!; return total + ('text' in block ? block.text.length : block.type === 'list' ? block.items.join(' ').length : 0); }, 0)).toBeLessThanOrEqual(12_000);
    expect(selected.fallbackBlockIds.map((id) => blockMap.get(id)).some((block) => block?.type === 'list' && block.items.some((item) => /API token|endpoint/i.test(item)))).toBe(false);
  });

  it('does not fall back to file lists or generic page text when no meaningful repo content exists', () => {
    const doc = extractDocument(capture('<html><body><main><h1>acme/widget</h1><p>Star this repository on GitHub.</p><table><tr><td>src/index.ts</td></tr></table></main><nav><p>Explore GitHub</p></nav></body></html>'));
    expect(doc).toMatchObject({ blocks: [], completeness: 'incomplete', warnings: ['article_body_not_found'] });
    expect(doc.repository).toBeUndefined();
  });

  it('filters badge downloads before fetch and preserves exact submitted URL and raw bytes', async () => {
    const seen: string[] = []; const html = '<main><div id="repository-container-header"><h1>acme/widget</h1><p data-testid="about-description">A useful widget for drawing maps.</p></div><div id="readme"><article class="markdown-body"><p>Draw clear maps from local data.</p><img src="https://user-images.githubusercontent.com/1/map.png" alt="Map output"><img src="https://img.shields.io/badge/build-passing-green.svg" alt="Build"></article></div></main>';
    const bytes = new TextEncoder().encode(html);
    const fetched = await fetchSource(githubUrl, { resolve: async () => [{ address: '93.184.216.34', family: 4 }], request: async (url) => {
      if (url.hostname === 'github.com') return { status: 200, headers: { 'content-type': 'text/html' }, bytes };
      seen.push(url.href); return { status: 200, headers: { 'content-type': 'image/png' }, bytes: Uint8Array.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]) };
    } });
    expect(fetched.submittedUrl).toBe(githubUrl);
    expect(fetched.rawBytes).toEqual(bytes);
    expect(seen).toEqual(['https://user-images.githubusercontent.com/1/map.png']);
    expect(extractDocument(fetched).repository?.imageBlockIds).toHaveLength(1);
  });

  it('leaves ordinary articles unchanged and rejects malformed repository metadata', () => {
    const ordinary = extractDocument({ ...capture('<article><h1>Ordinary title</h1><p>Ordinary article body.</p></article>', 'https://example.test/article'), submittedUrl: 'https://example.test/article', finalUrl: 'https://example.test/article' });
    expect(ordinary.repository).toBeUndefined();
    expect(isRepositoryDocument({ ...ordinary, repository: { kind: 'github', name: 'fake/repo', url: 'https://github.com/fake/repo', evidenceBlockIds: ['missing'], fallbackBlockIds: [], imageBlockIds: [] } }, 'https://example.test/article')).toBe(false);
  });
});
