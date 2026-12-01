// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TechnicalDetails from '../../src/web/TechnicalDetails';

let root: Root | undefined;
let host: HTMLDivElement;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const payload = (events: unknown[] = [], summary: Record<string, unknown> = {}) => ({
  events,
  summary: { inputTokens: null, outputTokens: null, cachedInputTokens: null, totalTokens: null, recordedInputTokens: 0, recordedOutputTokens: 0, recordedCachedInputTokens: 0, recordedTotalTokens: 0, reportedRuns: 0, partialRuns: 0, unknownRuns: 0, failedRuns: 0, legacyUnknownRuns: 0, ...summary },
});
const event = (id: string, code = 'stage_finished') => ({ id, eventAt: '2026-11-30T12:00:00.000Z', stage: 'extract', kind: 'stage_completed', severity: 'info', code });
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
async function mount(activeArticleId: string | null = null, onBack = vi.fn()) {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<TechnicalDetails activeArticleId={activeArticleId} onBack={onBack} />));
  return onBack;
}
afterEach(async () => { vi.restoreAllMocks(); if (root) await act(async () => root!.unmount()); root = undefined; host?.remove(); });

describe('technical details', () => {
  it('shows missing usage as unknown and keeps reported zero distinct from missing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(payload([event('zero-run', 'usage_reported'), event('unknown-run', 'usage_missing')], {
      inputTokens: null, outputTokens: null, cachedInputTokens: null, totalTokens: null, recordedInputTokens: 0, recordedOutputTokens: 0, recordedCachedInputTokens: 0, recordedTotalTokens: 0, reportedRuns: 1, unknownRuns: 3, legacyUnknownRuns: 2,
    }))));
    await mount();
    expect(host.querySelector('.usage-total strong')?.textContent).toBe('0');
    expect(host.querySelector('.usage-stat strong')?.textContent).toBe('0');
    expect(host.querySelector('.usage-completeness')?.textContent).toContain('input Unknown');
    expect(host.textContent).toContain('1 reported');
    expect(host.textContent).toContain('3 unknown');
    expect(host.textContent).toContain('2 older runs predate usage logging');
  });

  it('shows known subtotals while clearly marking partial and unknown coverage', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(payload([], {
      inputTokens: null, outputTokens: null, cachedInputTokens: null, totalTokens: null,
      recordedInputTokens: 0, recordedOutputTokens: 20, recordedCachedInputTokens: 5, recordedTotalTokens: 20,
      partialRuns: 1, unknownRuns: 2, legacyUnknownRuns: 1,
    }))));
    await mount();
    expect(host.querySelector('.usage-completeness')?.textContent).toContain('total Unknown');
    expect(host.querySelector('.usage-total strong')?.textContent).toBe('20');
    expect(host.textContent).toContain('1 partial');
    expect(host.textContent).toContain('2 unknown');
    expect(host.textContent).toContain('1 older run predates usage logging');
    expect(host.textContent).toContain('Partial runs may contribute known counters; missing counters are excluded.');
  });

  it('requests article and stage filters and ignores a stale response', async () => {
    let resolveInitial!: (value: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('stage=extract')) return Promise.resolve(response(payload([event('new-event', 'new_stage_event')])));
      return new Promise<Response>(resolve => { resolveInitial = resolve; });
    });
    vi.stubGlobal('fetch', fetchMock);
    await mount('article_123');
    const activeOnly = host.querySelector<HTMLInputElement>('.article-filter input')!;
    await act(async () => { activeOnly.click(); await Promise.resolve(); });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('articleId=article_123'))).toBe(true);
    const stage = host.querySelectorAll<HTMLSelectElement>('.diagnostic-filters select')[1];
    await act(async () => { stage.value = 'extract'; stage.dispatchEvent(new Event('change', { bubbles: true })); await Promise.resolve(); });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('stage=extract'))).toBe(true);
    await act(async () => { resolveInitial(response(payload([event('old-event', 'stale_event')]))); await Promise.resolve(); });
    expect(host.textContent).toContain('new_stage_event');
    expect(host.textContent).not.toContain('stale_event');
  });

  it('returns through Back and reports export failures accessibly', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input).includes('/export') ? response({ error: 'failed' }, 500) : response(payload([])));
    vi.stubGlobal('fetch', fetchMock);
    const onBack = await mount();
    await act(async () => host.querySelector<HTMLButtonElement>('.technical-export')!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('The JSON export could not be downloaded.');
    await act(async () => host.querySelector<HTMLButtonElement>('.technical-back')!.click());
    expect(onBack).toHaveBeenCalledOnce();
  });
});
