// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/web/Articles', async () => {
  const React = await import('react');
  return { default: (props: { onOpen(id: string): void }) => React.createElement('main', { className: 'library' }, React.createElement('button', { onClick: () => props.onOpen('article_1') }, 'Open article')) };
});
vi.mock('../../src/web/Reader', async () => {
  const React = await import('react');
  return { default: (props: { onTechnicalDetails(): void }) => React.createElement('main', { className: 'reader' }, React.createElement('div', { 'data-testid': 'reader-body' }, 'A long article'), React.createElement('button', { onClick: props.onTechnicalDetails }, 'Technical details')) };
});
import App from '../../src/web/App';

let root: Root | undefined;
let host: HTMLDivElement;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
afterEach(async () => { vi.restoreAllMocks(); if (root) await act(async () => root!.unmount()); root = undefined; host?.remove(); });

describe('technical details navigation', () => {
  it('keeps the active Reader mounted and restores focus when returning', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/captures/status')) return json([]);
      if (url.includes('/api/categories')) return json([]);
      if (url.includes('/api/diagnostics')) return json({ events: [], summary: { inputTokens: null, outputTokens: null, cachedInputTokens: null, totalTokens: null, recordedInputTokens: 0, recordedOutputTokens: 0, recordedCachedInputTokens: 0, recordedTotalTokens: 0, reportedRuns: 0, partialRuns: 0, unknownRuns: 0, failedRuns: 0, legacyUnknownRuns: 0 } });
      if (url.includes('/api/articles/article_1')) return json({ id: 'article_1' });
      if (url.includes('/api/articles')) return json([]);
      return json({});
    }));
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => { root!.render(<App />); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => { host.querySelector<HTMLButtonElement>('.library button')!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    const body = host.querySelector('[data-testid="reader-body"]');
    const trigger = host.querySelector<HTMLButtonElement>('.reader button')!;
    trigger.focus();
    await act(async () => { trigger.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector('.technical-page')).not.toBeNull();
    expect(host.querySelector('[data-testid="reader-body"]')).toBe(body);
    expect(host.querySelector('.reader')?.parentElement?.hasAttribute('inert')).toBe(true);
    await act(async () => { host.querySelector<HTMLButtonElement>('.technical-back')!.click(); await new Promise(resolve => window.requestAnimationFrame(() => resolve(undefined))); });
    expect(host.querySelector('[data-testid="reader-body"]')).toBe(body);
    expect(host.querySelector('.technical-page')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
