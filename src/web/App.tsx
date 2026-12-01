import { useCallback, useEffect, useRef, useState } from 'react';
import type { ArticleDetail, ArticlePreferencesPatch, ArticleSummary, CaptureStatus, Category, ReadingPosition } from '../shared/contracts';
import Articles from './Articles';
import Reader from './Reader';
import TechnicalDetails from './TechnicalDetails';

export default function App() {
  const [articles, setArticles] = useState<ArticleSummary[]>([]);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [active, setActive] = useState<ArticleDetail | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [categories, setCategories] = useState<Category[]>([]);
  const [query, setQuery] = useState('');
  const [captureStatuses, setCaptureStatuses] = useState<CaptureStatus[]>([]);
  const [pendingPosition, setPendingPosition] = useState<{ id: string; position: ReadingPosition; generation: number } | null>(null);
  const [technicalDetailsOpen, setTechnicalDetailsOpen] = useState(false);
  const technicalDetailsReturnFocus = useRef<HTMLElement | null>(null);
  const navigationGeneration = useRef(0);
  const listGeneration = useRef(0);
  const positionGeneration = useRef(new Map<string, number>());
  const positionIntent = useRef(new Map<string, ReadingPosition>());
  const positionQueues = useRef(new Map<string, Promise<void>>());
  const activeListParams = useRef({ includeArchived, query });
  activeListParams.current = { includeArchived, query };
  const refresh = useCallback(async (options: { silent?: boolean } = {}) => {
    const paramsAtStart = activeListParams.current;
    const paramsKey = JSON.stringify(paramsAtStart);
    const generation = ++listGeneration.current;
    if (!options.silent) setLoading(true);
    try {
      const params = new URLSearchParams(); if (paramsAtStart.includeArchived) params.set('includeArchived', 'true'); if (paramsAtStart.query.trim()) params.set('q', paramsAtStart.query.trim());
      const encoded = params.toString();
      const [response, captureResponse] = await Promise.all([
        fetch(`/api/articles${encoded ? `?${encoded}` : ''}`, { credentials: 'same-origin', cache: 'no-store' }),
        fetch('/api/captures/status', { credentials: 'same-origin', cache: 'no-store' }),
      ]);
      if (!response.ok) throw new Error(response.status === 503 ? 'Private access is not configured yet.' : 'Sign in through your private access gate to open your library.');
      const results = await response.json() as ArticleSummary[];
      const statuses = captureResponse.ok ? await captureResponse.json() as CaptureStatus[] : null;
      if (generation !== listGeneration.current || paramsKey !== JSON.stringify(activeListParams.current)) return;
      setArticles(results); setError(''); if (statuses) setCaptureStatuses(statuses);
    } catch (cause) { if (generation === listGeneration.current && paramsKey === JSON.stringify(activeListParams.current)) setError(cause instanceof Error ? cause.message : 'The library could not be loaded.'); }
    finally { if (generation === listGeneration.current && paramsKey === JSON.stringify(activeListParams.current)) setLoading(false); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh, includeArchived, query]);
  useEffect(() => {
    const poll=()=>{if(document.visibilityState==='visible')void refresh({silent:true})};
    const timer=window.setInterval(poll,30_000);document.addEventListener('visibilitychange',poll);
    return()=>{window.clearInterval(timer);document.removeEventListener('visibilitychange',poll)};
  },[refresh]);
  useEffect(() => { void fetch('/api/categories', { credentials: 'same-origin', cache: 'no-store' }).then(async r => { if (!r.ok) throw new Error(); setCategories(await r.json() as Category[]); }).catch(() => setError('Categories could not be loaded.')); }, []);
  const open = async (id: string) => {
    const generation = ++navigationGeneration.current;
    const response = await fetch(`/api/articles/${encodeURIComponent(id)}`, { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) { setError('This article could not be opened.'); return; }
    const article = await response.json() as ArticleDetail;
    if (generation === navigationGeneration.current) setActive(article);
  };
  const requestFactCheck=async(id:string)=>{const generation=navigationGeneration.current;const response=await fetch(`/api/articles/${encodeURIComponent(id)}/fact-check`,{method:'POST',credentials:'same-origin'});if(!response.ok)throw new Error('Fact checking is unavailable.');if(generation!==navigationGeneration.current)return;const detailResponse=await fetch(`/api/articles/${encodeURIComponent(id)}`,{credentials:'same-origin',cache:'no-store'});if(detailResponse.ok){const article=await detailResponse.json() as ArticleDetail;if(generation===navigationGeneration.current)setActive(current=>current?.id===id?article:current)}};
  useEffect(()=>{if(!active)return;const generation=navigationGeneration.current;let stopped=false;const poll=async()=>{try{const response=await fetch(`/api/articles/${encodeURIComponent(active.id)}`,{credentials:'same-origin',cache:'no-store'});if(!response.ok)return;const article=await response.json() as ArticleDetail;if(!stopped&&generation===navigationGeneration.current)setActive(current=>current?.id===active.id&&generation===navigationGeneration.current?article:current)}catch{}};const timer=window.setInterval(()=>{if(document.visibilityState==='visible')void poll()},30_000);return()=>{stopped=true;window.clearInterval(timer)}},[active?.id]);
  const save = async (id: string, patch: ArticlePreferencesPatch) => {
    const position = patch.readingPosition;
    const generation = position !== undefined ? (positionGeneration.current.get(id) ?? 0) + 1 : 0;
    if (position !== undefined) {
      positionGeneration.current.set(id, generation);
      if (position) positionIntent.current.set(id, position); else positionIntent.current.delete(id);
      setPendingPosition(current => current?.id === id ? null : current);
    }
    const write = async () => {
      if (position !== undefined && positionGeneration.current.get(id) !== generation) return;
      const response = await fetch(`/api/articles/${encodeURIComponent(id)}`, { method: 'PATCH', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
      if (!response.ok) throw new Error('Your changes could not be saved.');
      const updated = await response.json() as ArticleDetail;
      if (position === undefined || positionGeneration.current.get(id) === generation) setActive(current => current?.id === id ? updated : current);
      await refresh();
    };
    if (position === undefined) return write();
    const previous = positionQueues.current.get(id) ?? Promise.resolve();
    const queued = previous.catch(() => undefined).then(write);
    positionQueues.current.set(id, queued);
    try { await queued; }
    finally { if (positionQueues.current.get(id) === queued) positionQueues.current.delete(id); }
  };
  const positionSaveFailed = (id: string, position: ReadingPosition) => {
    if (JSON.stringify(positionIntent.current.get(id)) !== JSON.stringify(position)) return;
    const generation = positionGeneration.current.get(id) ?? 0;
    setPendingPosition({ id, position, generation }); setError('Reading position could not be saved.');
  };
  const retryPosition = async () => {
    const pending = pendingPosition; if (!pending) return;
    if (positionGeneration.current.get(pending.id) !== pending.generation || JSON.stringify(positionIntent.current.get(pending.id)) !== JSON.stringify(pending.position)) { setPendingPosition(null); return; }
    const write = save(pending.id, { readingPosition: pending.position });
    const retryGeneration = positionGeneration.current.get(pending.id);
    try {
      await write;
      setPendingPosition(current => current?.id === pending.id && JSON.stringify(current.position) === JSON.stringify(pending.position) ? null : current);
      setError('');
    } catch {
      if (positionGeneration.current.get(pending.id) === retryGeneration && JSON.stringify(positionIntent.current.get(pending.id)) === JSON.stringify(pending.position)) {
        setPendingPosition({ id: pending.id, position: pending.position, generation: retryGeneration ?? pending.generation });
      }
      setError('Reading position could not be saved. Try again.');
    }
  };
  const openTechnicalDetails = () => {
    technicalDetailsReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTechnicalDetailsOpen(true);
  };
  const closeTechnicalDetails = () => {
    setTechnicalDetailsOpen(false);
    window.requestAnimationFrame(() => {
      const target = technicalDetailsReturnFocus.current;
      if (target?.isConnected) target.focus();
      else document.querySelector<HTMLElement>('.reader-toolbar .back, .library-header .technical-details-trigger')?.focus();
    });
  };
  const createCategory = async (name: string) => {
    const response = await fetch('/api/categories', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
    if (!response.ok) throw new Error('Category could not be saved.');
    const category = await response.json() as Category; setCategories(current => current.some(c => c.id === category.id) ? current : [...current, category].sort((a,b)=>a.name.localeCompare(b.name)));
  };
  const move = async (id: string, neighborId:string, direction: 'up'|'down') => {
    const response = await fetch(`/api/articles/${encodeURIComponent(id)}/move`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ direction,neighborId }) });
    if (!response.ok) throw new Error('Reading order could not be saved.');
    await refresh();
  };
  if (error && articles.length === 0 && !loading) return <main className="gate-state"><div className="brand"><span aria-hidden="true">◒</span> Personal Reader</div><h1>Private reading, kept close.</h1><p>{error}</p><button className="button" onClick={() => void refresh()}>Try again</button></main>;
  return <div className="app-shell">
    <div aria-hidden={technicalDetailsOpen || undefined} inert={technicalDetailsOpen}>
      {active ? <Reader article={active} categories={categories} onBack={() => { navigationGeneration.current++; setActive(null); void refresh(); }} onSave={save} onPositionSaveFailure={positionSaveFailed} onCreateCategory={createCategory} onRequestFactCheck={requestFactCheck} onTechnicalDetails={openTechnicalDetails} /> : <Articles articles={articles} captureStatuses={captureStatuses} categories={categories} loading={loading} includeArchived={includeArchived} query={query} onArchivedChange={setIncludeArchived} onOpen={open} onBookmark={(article) => void save(article.id, { bookmarked: !article.bookmarked }).catch(() => setError('Bookmark could not be saved.'))} onSearch={setQuery} onSave={save} onMove={move} onCreateCategory={createCategory} onTechnicalDetails={openTechnicalDetails} />}
      {(error||pendingPosition) && <div className="inline-error" role="alert"><span>{pendingPosition?'Reading position could not be saved.':error}</span>{pendingPosition&&<button className="text-button" onClick={()=>void retryPosition()}>Retry reading position</button>}</div>}
    </div>
    {technicalDetailsOpen && <TechnicalDetails activeArticleId={active?.id ?? null} onBack={closeTechnicalDetails} />}
  </div>;
}
