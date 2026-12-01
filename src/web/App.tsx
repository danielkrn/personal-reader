import { useCallback, useEffect, useRef, useState } from 'react';
import type { ArticleDetail, ArticlePreferencesPatch, ArticleSummary, CaptureStatus, Category, ReadingPosition } from '../shared/contracts';
import Articles from './Articles';
import Reader from './Reader';
import TechnicalDetails from './TechnicalDetails';
import { articlePath, parseReaderRoute, type ReaderRoute } from './article-route';

export default function App() {
  const [route, setRoute] = useState<ReaderRoute>(() => parseReaderRoute(window.location.pathname));
  const [articleRouteStatus, setArticleRouteStatus] = useState<'loading' | 'not-found' | 'error' | 'invalid'>('loading');
  const [articleRouteError, setArticleRouteError] = useState('');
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
  const routeRef = useRef(route);
  routeRef.current = route;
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
  useEffect(() => {
    const syncRoute = () => {
      navigationGeneration.current++;
      const next = parseReaderRoute(window.location.pathname);
      setRoute(next);
      setActive(null);
      setArticleRouteError('');
      if (next.kind === 'invalid') setArticleRouteStatus('invalid');
    };
    window.addEventListener('popstate', syncRoute);
    return () => window.removeEventListener('popstate', syncRoute);
  }, []);
  useEffect(() => {
    if (route.kind !== 'article') {
      setActive(null);
      if (route.kind === 'invalid') setArticleRouteStatus('invalid');
      return;
    }
    const generation = ++navigationGeneration.current;
    let cancelled = false;
    setActive(null);
    setArticleRouteStatus('loading');
    setArticleRouteError('');
    const loadArticle = async () => {
      try {
        const response = await fetch(`/api/articles/${encodeURIComponent(route.id)}`, { credentials: 'same-origin', cache: 'no-store' });
        if (cancelled || generation !== navigationGeneration.current) return;
        if (response.status === 404) { setArticleRouteStatus('not-found'); return; }
        if (!response.ok) {
          setArticleRouteError(response.status === 503 ? 'Private access is not configured yet.' : response.status === 401 || response.status === 403 ? 'Sign in through your private access gate to open this article.' : 'The article could not be loaded. Try again.');
          setArticleRouteStatus('error');
          return;
        }
        const article = await response.json() as ArticleDetail;
        if (cancelled || generation !== navigationGeneration.current) return;
        if (article.id !== route.id) { setArticleRouteStatus('not-found'); return; }
        setActive(article);
        setArticleRouteStatus('loading');
      } catch {
        if (!cancelled && generation === navigationGeneration.current) {
          setArticleRouteError('The article could not be loaded. Check your connection and try again.');
          setArticleRouteStatus('error');
        }
      }
    };
    void loadArticle();
    return () => { cancelled = true; };
  }, [route]);
  const open = (id: string) => {
    navigationGeneration.current++;
    window.history.pushState({ personalReader: true, articleFromList: true, articleId: id }, '', articlePath(id));
    setRoute({ kind: 'article', id });
  };
  const requestFactCheck=async(id:string)=>{const generation=navigationGeneration.current;const response=await fetch(`/api/articles/${encodeURIComponent(id)}/fact-check`,{method:'POST',credentials:'same-origin'});if(!response.ok)throw new Error('Fact checking is unavailable.');if(generation!==navigationGeneration.current)return;const detailResponse=await fetch(`/api/articles/${encodeURIComponent(id)}`,{credentials:'same-origin',cache:'no-store'});if(detailResponse.ok){const article=await detailResponse.json() as ArticleDetail;if(generation===navigationGeneration.current)setActive(current=>current?.id===id?article:current)}};
  useEffect(()=>{if(!active)return;const generation=navigationGeneration.current;let stopped=false;const poll=async()=>{try{const response=await fetch(`/api/articles/${encodeURIComponent(active.id)}`,{credentials:'same-origin',cache:'no-store'});if(stopped||generation!==navigationGeneration.current)return;if(response.status===404){setActive(null);setArticleRouteStatus('not-found');return}if(!response.ok)return;const article=await response.json() as ArticleDetail;if(!stopped&&generation===navigationGeneration.current)setActive(current=>current?.id===active.id&&generation===navigationGeneration.current?article:current)}catch{}};const timer=window.setInterval(()=>{if(document.visibilityState==='visible')void poll()},30_000);return()=>{stopped=true;window.clearInterval(timer)}},[active?.id]);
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
  const returnToArticles = () => {
    navigationGeneration.current++;
    const state = window.history.state as { articleFromList?: unknown } | null;
    setRoute({ kind: 'library' }); setActive(null); setArticleRouteError('');
    if (state?.articleFromList === true) { window.history.back(); void refresh(); return; }
    window.history.replaceState({ personalReader: true, route: 'library' }, '', '/');
    void refresh();
  };
  const deleteArticle = async (id: string) => {
    const generation = navigationGeneration.current;
    const response = await fetch(`/api/articles/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'same-origin' });
    if (!response.ok) {
      if (response.status === 503) {
        const failure = await response.json().catch(() => null) as { code?: unknown } | null;
        if (typeof failure?.code === 'string' && failure.code.startsWith('deletion_')) {
          const stillOnRequestedArticle = generation === navigationGeneration.current && routeRef.current.kind === 'article' && routeRef.current.id === id;
          if (stillOnRequestedArticle) setActive(current => current?.id === id ? { ...current, deletionPending: true } : current);
          throw new Error('Article deletion is incomplete. Retry cleanup; the article remains open.');
        }
        throw new Error('Could not confirm deletion status. Refresh your private access and try again; the article remains open.');
      }
      if (response.status === 404) throw new Error('This article is no longer available to delete.');
      throw new Error('The article could not be deleted. Try again.');
    }
    const acknowledgement = await response.json().catch(() => null) as { ok?: unknown } | null;
    if (acknowledgement?.ok !== true) throw new Error('Deletion could not be confirmed. Refresh your access and retry; the article remains open.');
    const shouldNavigate = generation === navigationGeneration.current && routeRef.current.kind === 'article' && routeRef.current.id === id;
    if (shouldNavigate) {
      positionGeneration.current.set(id, (positionGeneration.current.get(id) ?? 0) + 1);
      positionIntent.current.delete(id);
      setPendingPosition(current => current?.id === id ? null : current);
      setArticles(current => current.filter(article => article.id !== id));
      navigationGeneration.current++;
      window.history.replaceState({ personalReader: true, route: 'library' }, '', '/');
      setRoute({ kind: 'library' }); setActive(null); setArticleRouteError(''); setError('');
    }
    await refresh({ silent: true });
  };
  if (route.kind === 'library' && error && articles.length === 0 && !loading) return <main className="gate-state"><div className="brand"><span aria-hidden="true">◒</span> Personal Reader</div><h1>Private reading, kept close.</h1><p>{error}</p><button className="button" onClick={() => void refresh()}>Try again</button></main>;
  return <div className="app-shell">
    <div aria-hidden={technicalDetailsOpen || undefined} inert={technicalDetailsOpen}>
      {route.kind === 'invalid' ? <main className="gate-state"><div className="brand"><span aria-hidden="true">◒</span> Personal Reader</div><h1>This article link is invalid.</h1><p>Open a saved article from your private library.</p><button className="button" onClick={returnToArticles}>Go to Articles</button></main>
        : route.kind === 'article' ? active ? <Reader article={active} categories={categories} onBack={returnToArticles} onSave={save} onPositionSaveFailure={positionSaveFailed} onCreateCategory={createCategory} onRequestFactCheck={requestFactCheck} onTechnicalDetails={openTechnicalDetails} onDeleteArticle={deleteArticle} />
          : articleRouteStatus === 'loading' ? <main className="gate-state" role="status"><div className="brand"><span aria-hidden="true">◒</span> Personal Reader</div><p>Opening article…</p></main>
            : <main className="gate-state"><div className="brand"><span aria-hidden="true">◒</span> Personal Reader</div><h1>{articleRouteStatus === 'not-found' ? 'Article not found.' : 'Article unavailable.'}</h1><p>{articleRouteStatus === 'not-found' ? 'This saved article may have been removed or its link may be incorrect.' : articleRouteError}</p>{articleRouteStatus === 'error'&&<button className="button" onClick={()=>setRoute({...route})}>Try again</button>}<button className="text-button" onClick={returnToArticles}>Go to Articles</button></main>
        : <Articles articles={articles} captureStatuses={captureStatuses} categories={categories} loading={loading} includeArchived={includeArchived} query={query} onArchivedChange={setIncludeArchived} onOpen={open} onBookmark={(article) => void save(article.id, { bookmarked: !article.bookmarked }).catch(() => setError('Bookmark could not be saved.'))} onSearch={setQuery} onSave={save} onMove={move} onCreateCategory={createCategory} onTechnicalDetails={openTechnicalDetails} />}
      {(error||pendingPosition) && <div className="inline-error" role="alert"><span>{pendingPosition?'Reading position could not be saved.':error}</span>{pendingPosition&&<button className="text-button" onClick={()=>void retryPosition()}>Retry reading position</button>}</div>}
    </div>
    {technicalDetailsOpen && <TechnicalDetails activeArticleId={active?.id ?? null} onBack={closeTechnicalDetails} />}
  </div>;
}
