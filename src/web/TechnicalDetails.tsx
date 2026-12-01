import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DiagnosticEvent, DiagnosticSeverity, DiagnosticStage, DiagnosticsResponse, DiagnosticSummary } from '../shared/diagnostics';
import { diagnosticStages } from '../shared/diagnostics';
import Icon from './Icon';
import './TechnicalDetails.css';

type Props = { activeArticleId: string | null; onBack(): void };
type Filters = { severity: DiagnosticSeverity | ''; stage: DiagnosticStage | ''; articleOnly: boolean };
const emptySummary: DiagnosticSummary = { inputTokens: null, outputTokens: null, cachedInputTokens: null, totalTokens: null, recordedInputTokens: 0, recordedOutputTokens: 0, recordedCachedInputTokens: 0, recordedTotalTokens: 0, reportedRuns: 0, partialRuns: 0, unknownRuns: 0, failedRuns: 0, legacyUnknownRuns: 0 };
const severityOptions: DiagnosticSeverity[] = ['error', 'warning', 'info', 'debug'];
const stageLabel = (stage: string) => stage.replaceAll('_', ' ');
const numberLabel = (value: number | null | undefined) => value == null ? 'Unknown' : value.toLocaleString();
const dateLabel = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
};
const tokensFor = (event: DiagnosticEvent) => [event.inputTokens, event.outputTokens, event.cachedInputTokens].some(value => value != null);

export default function TechnicalDetails({ activeArticleId, onBack }: Props) {
  const [filters, setFilters] = useState<Filters>({ severity: '', stage: '', articleOnly: false });
  const [data, setData] = useState<DiagnosticsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [exportNotice, setExportNotice] = useState('');
  const [copied, setCopied] = useState('');
  const sequence = useRef(0);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const filterKey = useMemo(() => JSON.stringify([filters.severity, filters.stage, filters.articleOnly ? activeArticleId : '']), [filters, activeArticleId]);

  const load = useCallback(async (signal?: AbortSignal) => {
    const requestId = ++sequence.current;
    const query = new URLSearchParams({ limit: '100' });
    if (filters.severity) query.set('level', filters.severity);
    if (filters.stage) query.set('stage', filters.stage);
    if (filters.articleOnly && activeArticleId) query.set('articleId', activeArticleId);
    setLoading(true); setError('');
    try {
      const response = await fetch(`/api/diagnostics?${query}`, { credentials: 'same-origin', cache: 'no-store', signal });
      if (!response.ok) throw new Error(response.status === 503 ? 'Private access is not available right now.' : 'Technical details could not be loaded.');
      const result = await response.json() as DiagnosticsResponse;
      if (requestId === sequence.current && !signal?.aborted) { setData(result); setError(''); }
    } catch (cause) {
      if (requestId === sequence.current && !signal?.aborted) setError(cause instanceof Error && cause.name !== 'AbortError' ? cause.message : 'Technical details could not be loaded.');
    } finally { if (requestId === sequence.current && !signal?.aborted) setLoading(false); }
  }, [filters, activeArticleId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => { controller.abort(); sequence.current++; };
  }, [load, filterKey]);
  useEffect(() => { titleRef.current?.focus(); }, []);

  const copy = async (value: string, label: string) => {
    try { await navigator.clipboard.writeText(value); setCopied(label); window.setTimeout(() => setCopied(''), 1800); }
    catch { setCopied('Copy unavailable'); window.setTimeout(() => setCopied(''), 2200); }
  };

  const exportJson = async () => {
    setExporting(true); setExportError('');
    try {
      const query = new URLSearchParams();
      if (filters.severity) query.set('level', filters.severity);
      if (filters.stage) query.set('stage', filters.stage);
      if (filters.articleOnly && activeArticleId) query.set('articleId', activeArticleId);
      const suffix = query.size ? `?${query}` : '';
      const response = await fetch(`/api/diagnostics/export${suffix}`, { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) throw new Error('The JSON export could not be downloaded.');
      let cutoff = false;
      try { cutoff = Boolean((await response.clone().json() as { truncated?: unknown }).truncated); } catch { /* The browser still downloads a valid non-JSON attachment. */ }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a'); link.href = url; link.download = 'personal-reader-diagnostics.json'; link.style.display = 'none';
      document.body.append(link); link.click(); link.remove(); URL.revokeObjectURL(url);
      setExportNotice(cutoff ? 'Downloaded the latest 5,000 matching events. The export reports that older events were omitted.' : 'Diagnostics JSON downloaded.');
    } catch (cause) { setExportError(cause instanceof Error ? cause.message : 'The JSON export could not be downloaded.'); }
    finally { setExporting(false); }
  };

  const summary = data?.summary ?? emptySummary;
  const events = data?.events ?? [];
  return <main className="technical-page" aria-labelledby="technical-title">
    <header className="technical-header">
      <button className="technical-back" type="button" onClick={onBack} aria-label="Back to previous screen"><Icon name="chevron-left" /><span>Back</span></button>
      <button className="technical-export" type="button" onClick={() => void exportJson()} disabled={exporting}><Icon name="download" /><span>{exporting ? 'Preparing…' : 'Download JSON'}</span></button>
    </header>
    <section className="technical-content">
      <p className="technical-eyebrow">PRIVATE READER · PROCESSING LOGS</p>
      <div className="technical-title-row"><div><h1 id="technical-title" ref={titleRef} tabIndex={-1}>Technical details</h1><p className="technical-intro">Processing activity and model token usage.</p></div></div>

      <section className="usage-panel" aria-labelledby="usage-title">
        <div className="panel-heading"><div><h2 id="usage-title">Known recorded subtotals</h2><p>These add up counters recorded so far. Partial runs may contribute known counters; missing counters are excluded. Token totals follow stage and article filters; level filters activity only.</p></div><Icon name="activity" /></div>
        <div className="usage-grid">
          <div className="usage-stat"><span>Input tokens</span><strong>{summary.recordedInputTokens.toLocaleString()}</strong></div>
          <div className="usage-stat"><span>Output tokens</span><strong>{summary.recordedOutputTokens.toLocaleString()}</strong></div>
          <div className="usage-stat"><span>Cached input <i>included in input</i></span><strong>{summary.recordedCachedInputTokens.toLocaleString()}</strong></div>
          <div className="usage-stat usage-total"><span>Recorded total</span><strong>{summary.recordedTotalTokens.toLocaleString()}</strong></div>
        </div>
        <p className="usage-completeness"><strong>Complete all-run aggregate:</strong> input {numberLabel(summary.inputTokens)} · output {numberLabel(summary.outputTokens)} · cached {numberLabel(summary.cachedInputTokens)} · total {numberLabel(summary.totalTokens)}. Partial or unknown runs can make it incomplete.</p>
        <div className="run-counts" aria-label="Model run counts">
          <span><b>{summary.reportedRuns.toLocaleString()}</b> reported</span><span><b>{summary.partialRuns.toLocaleString()}</b> partial</span><span><b>{summary.unknownRuns.toLocaleString()}</b> unknown</span><span><b>{summary.failedRuns.toLocaleString()}</b> failed</span>
        </div>
        {summary.legacyUnknownRuns > 0 && <p className="legacy-usage-note">{summary.legacyUnknownRuns.toLocaleString()} older {summary.legacyUnknownRuns === 1 ? 'run predates' : 'runs predate'} usage logging; their token counts are unknown.</p>}
      </section>

      <section className="diagnostic-log" aria-labelledby="log-title">
        <div className="log-heading"><div><h2 id="log-title">Recent activity</h2><p>Latest 100 matching events</p></div><button className="refresh-button" type="button" onClick={() => void load()} disabled={loading} aria-label="Refresh activity"><Icon name="refresh-cw" /></button></div>
        <div className="diagnostic-filters" aria-label="Filter activity">
          <label><span>Level</span><select value={filters.severity} onChange={event => setFilters(current => ({ ...current, severity: event.target.value as Filters['severity'] }))}><option value="">All levels</option>{severityOptions.map(level => <option key={level} value={level}>{level[0].toUpperCase() + level.slice(1)}</option>)}</select></label>
          <label><span>Stage</span><select value={filters.stage} onChange={event => setFilters(current => ({ ...current, stage: event.target.value as DiagnosticStage | '' }))}><option value="">All stages</option>{diagnosticStages.map(stage => <option key={stage} value={stage}>{stageLabel(stage)}</option>)}</select></label>
          {activeArticleId && <label className="article-filter"><input type="checkbox" checked={filters.articleOnly} onChange={event => setFilters(current => ({ ...current, articleOnly: event.target.checked }))} /><span>Active article only</span></label>}
        </div>
        {!data && error ? <div className="technical-state technical-error" role="alert"><p>{error}</p><button type="button" onClick={() => void load()}>Try again</button></div> : loading && !data ? <div className="technical-state" role="status">Loading activity…</div> : <>
        {error && data && <div className="technical-stale-note" role="status">{error} Showing the last loaded activity. <button type="button" onClick={() => void load()}>Retry</button></div>}
        {events.length === 0 ? <div className="technical-state"><strong>No recorded activity</strong><p>Events appear here as processing runs are recorded.</p></div> : <ol className="event-list" aria-live="polite">{events.map(event => <li className="event-item" key={event.id}>
          <div className="event-topline"><span className={`severity-badge severity-${event.severity}`}>{event.severity}</span><span className="event-stage">{stageLabel(event.stage)}</span><time dateTime={event.eventAt}>{dateLabel(event.eventAt)}</time></div>
          <div className="event-code-row"><code>{event.code}</code><button type="button" aria-label={`Copy event ID ${event.id}`} onClick={() => void copy(event.id, event.id)}><Icon name="copy" /><span>Copy ID</span></button></div>
          <div className="event-meta"><span>{stageLabel(event.kind)}</span>{event.model && <span>Model {event.model}</span>}{event.backend && <span>Backend {event.backend}</span>}{event.durationMs != null && <span>{event.durationMs.toLocaleString()} ms</span>}{event.attempt != null && <span>Attempt {event.attempt}</span>}</div>
          {(event.runId || event.articleId || event.kind === 'model_usage' || tokensFor(event)) && <dl className="event-details">
            {event.runId && <div><dt>Run</dt><dd><code>{event.runId}</code></dd></div>}
            {event.articleId && <div><dt>Article</dt><dd><code>{event.articleId}</code></dd></div>}
            {(event.kind === 'model_usage' || tokensFor(event)) && <div><dt>Tokens</dt><dd>In {numberLabel(event.inputTokens)} · out {numberLabel(event.outputTokens)} · cached {numberLabel(event.cachedInputTokens)}{event.usageStatus ? ` · ${event.usageStatus}` : ''}</dd></div>}
          </dl>}
        </li>)}</ol>}
        </>}
        {exportError && <p className="technical-export-error" role="alert">{exportError}</p>}
        {exportNotice && <p className="technical-export-note" role="status">{exportNotice}</p>}
        {copied && <span className="technical-copy-status" role="status">{copied === 'Copy unavailable' ? copied : `Copied ID ${copied}`}</span>}
        <p className="technical-privacy-note">Logs contain run metadata and usage counts. Article text and credentials are not shown. JSON downloads include up to 5,000 matching events and indicate when older events were omitted.</p>
      </section>
    </section>
  </main>;
}
