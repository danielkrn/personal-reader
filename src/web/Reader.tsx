import React, { useEffect, useRef, useState } from 'react';
import type { ArticleBlock, ArticleDetail, ArticlePreferencesPatch, Category, ReadingPosition } from '../shared/contracts';
import { exactQuoteCount } from '../shared/analysis';
import Icon from './Icon';
import { Copy, Trash2 } from 'lucide-react';
import { articlePath } from './article-route';
import { ImageLightbox } from './ImageLightbox';
import { canonicalGitHubRepositoryUrl, isRepositoryDocument } from '../shared/repository';
interface Props { article: ArticleDetail; categories: Category[]; onBack(): void; onSave(id: string, patch: ArticlePreferencesPatch): Promise<void>; onPositionSaveFailure(id:string,position:ReadingPosition):void; onCreateCategory(name: string): Promise<void>; onRequestFactCheck(id:string):Promise<void>; onDeleteArticle(id: string): Promise<void>; onTechnicalDetails?: () => void }
function safeExternalUrl(value: string): string | null { try { const url = new URL(value); return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null; } catch { return null; } }
function safeGitHubRepositoryUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'github.com' || url.username || url.password) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2 || parts[0].startsWith('.') || parts[1].startsWith('.')) return null;
    return `https://github.com/${parts[0]}/${parts[1].replace(/\.git$/i, '')}`;
  } catch { return null; }
}
function blockText(block: ArticleBlock): string { return block.type === 'list' ? block.items.join('\n') : block.type === 'image' ? block.caption ?? '' : block.text; }
type TextRange = { start: number; end: number };
function visibleText(text: string, ranges: TextRange[]): string {
  if (!ranges.length) return text;
  let visible='';let end=0;
  for(const range of [...ranges].sort((a,b)=>a.start-b.start)){
    visible+=text.slice(end,Math.max(end,range.start));end=Math.max(end,range.end);
  }
  return visible+text.slice(end);
}
const positionWriteQueues=new Map<string,Promise<void>>();
function serializePositionSave(articleId:string,save:()=>Promise<void>):Promise<void>{
  const previous=positionWriteQueues.get(articleId)??Promise.resolve();
  const next=previous.catch(()=>undefined).then(save);positionWriteQueues.set(articleId,next);
  void next.finally(()=>{if(positionWriteQueues.get(articleId)===next)positionWriteQueues.delete(articleId)}).catch(()=>undefined);
  return next;
}
function inlineText(text: string, links?: { exactText: string; url: string; start?: number; end?: number; itemIndex?: number }[], hiddenRanges: TextRange[] = [], conceal = false) {
  const matches = (links ?? []).flatMap(link => {
    if (!safeExternalUrl(link.url) || !link.exactText) return [];
    const start = Number.isInteger(link.start) && Number.isInteger(link.end) && link.end! - link.start! === link.exactText.length && text.slice(link.start, link.end) === link.exactText
      ? link.start! : text.indexOf(link.exactText) >= 0 && text.indexOf(link.exactText, text.indexOf(link.exactText) + 1) < 0 ? text.indexOf(link.exactText) : -1;
    return start < 0 ? [] : [{ ...link, start, end: start + link.exactText.length }];
  }).sort((a,b)=>a.start-b.start);
  const boundaries = [...new Set([0, text.length, ...matches.flatMap(link => [link.start, link.end]), ...hiddenRanges.flatMap(range => [range.start, range.end])])].sort((a,b)=>a-b);
  const out: React.ReactNode[] = [];
  for (let i=0;i<boundaries.length-1;i++) {
    const start=boundaries[i],end=boundaries[i+1];if(end<=start)continue;
    const value=text.slice(start,end);const link=matches.find(candidate=>start>=candidate.start&&end<=candidate.end);
    const node=link?<a href={link.url} target="_blank" rel="noreferrer">{value}</a>:value;
    const isHidden=hiddenRanges.some(range=>start>=range.start&&end<=range.end);
    out.push(isHidden?<span key={`hidden-${start}`} hidden={conceal} aria-hidden={conceal||undefined} className="concealed-passage">{node}</span>:<React.Fragment key={start}>{node}</React.Fragment>);
  }
  return out;
}
export default function Reader({ article, categories, onBack, onSave, onPositionSaveFailure, onCreateCategory, onRequestFactCheck, onDeleteArticle, onTechnicalDetails }: Props) {
  const [font, setFont] = useState(19); const [showOriginal, setShowOriginal] = useState(false); const [showHidden, setShowHidden] = useState(false); const [menu, setMenu] = useState<'more'|'appearance'|'organize'|'confirm-delete'|null>(null); const [saving, setSaving] = useState(false); const [error, setError] = useState(''); const [copyLinkStatus, setCopyLinkStatus] = useState(''); const [deletePending, setDeletePending] = useState(false); const deletePendingRef=useRef(false); deletePendingRef.current=deletePending; const [topicsText,setTopicsText]=useState(article.topics.join(', ')); const [categoryId,setCategoryId]=useState(article.categoryId??''); const [newCategory,setNewCategory]=useState(''); const restoring=useRef(false); const saveTimer=useRef<ReturnType<typeof setTimeout>|null>(null); const returnFocus=useRef<HTMLElement|null>(null);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [failedImages, setFailedImages] = useState<Set<string>>(new Set());
  const [expandedClaims,setExpandedClaims]=useState<Set<number>>(new Set());
  const decisions = article.cleanup?.revisionId === article.currentVersionId ? article.cleanup.decisions : [];
  const validRepositoryDocument = isRepositoryDocument(article.document, article.originalUrl ?? article.canonicalUrl);
  const sourceRepository = canonicalGitHubRepositoryUrl(article.originalUrl ?? article.canonicalUrl ?? '');
  const legacyGitHubCapture = !validRepositoryDocument && article.document.captureKind === 'fetched_link' && !!sourceRepository;
  const isRepository = validRepositoryDocument || legacyGitHubCapture;
  const repository = validRepositoryDocument ? article.document.repository : undefined;
  const repositoryOverview = article.cleanup?.revisionId === article.currentVersionId ? article.cleanup.repositoryOverview : null;
  const sourceBlockIds = new Set(article.document.blocks.map(block => block.id));
  const evidenceBlockIds = new Set(repository?.evidenceBlockIds ?? []);
  const overviewHasEvidence = !!repositoryOverview?.sourceBlockIds?.some(id => sourceBlockIds.has(id) && evidenceBlockIds.has(id));
  const overviewText = repositoryOverview && overviewHasEvidence && typeof repositoryOverview.text === 'string' ? repositoryOverview.text.trim() : '';
  const overviewImageIds = new Set(repositoryOverview?.imageBlockIds ?? []);
  const fallbackIds = new Set(repository?.fallbackBlockIds ?? []);
  const repositoryImageIds = new Set(repository?.imageBlockIds ?? []);
  const fallbackHasExcerpt = article.document.blocks.some(block => fallbackIds.has(block.id) && block.type !== 'image' && blockText(block).trim().length > 0);
  const selectedRepositoryBlocks = isRepository && !showOriginal
    ? overviewText
      ? article.document.blocks.filter(block => overviewImageIds.has(block.id) && repositoryImageIds.has(block.id) && block.type === 'image').slice(0, 3)
      : fallbackHasExcerpt ? article.document.blocks.filter(block => fallbackIds.has(block.id) || (repositoryImageIds.has(block.id) && block.type === 'image')).filter((block, index, all) => block.type !== 'image' || all.filter(item => item.type === 'image').indexOf(block) < 3) : []
    : article.document.blocks;
  const useRepositoryOverview = isRepository && !showOriginal;
  const preserveSourcePosition = useRepositoryOverview;
  const githubRepositoryUrl = validRepositoryDocument ? safeGitHubRepositoryUrl(repository?.url) : sourceRepository?.url ?? null;
  const hasAssessmentContent = article.assessments.length > 0 || !!article.factCheckEnabled;
  const hideDecisions = (block: ArticleBlock) => decisions.filter(d => d.blockId===block.id && d.hide && (!d.quote || (block.type!=='image' && exactQuoteCount(blockText(block),d.quote)===1)));
  const concealedImages = !showHidden && !showOriginal;
  const originalDisplayTitle = article.originalTitle ?? article.title;
  const firstBlock = article.document.blocks[0];
  const duplicateTitleHeading = article.title !== originalDisplayTitle && firstBlock?.type === 'heading' && firstBlock.text === originalDisplayTitle ? firstBlock : null;
  const galleryImages = selectedRepositoryBlocks.flatMap((block) => block.type === 'image' && block.objectKey && !failedImages.has(block.objectKey) && !(concealedImages && !isRepository && hideDecisions(block).some(decision => !decision.quote)) ? [{ id: block.id, src: `/api/articles/${encodeURIComponent(article.id)}/images/${encodeURIComponent(block.objectKey.split('/').at(-1) ?? '')}`, alt: block.alt, caption: block.caption }] : []);
  const update = async (patch: ArticlePreferencesPatch): Promise<boolean> => { setSaving(true);setError('');try{await onSave(article.id,patch);return true}catch{setError('Your changes could not be saved.');return false}finally{setSaving(false)} };
  const openMenu=(next:'more'|'appearance'|'organize'|'confirm-delete',opener?:HTMLElement)=>{if(!menu)returnFocus.current=opener??document.activeElement as HTMLElement|null;setMenu(next)};
  const copyArticleLink=async()=>{try{await navigator.clipboard.writeText(`${window.location.origin}${articlePath(article.id)}`);setCopyLinkStatus('Article link copied to clipboard.')}catch{setCopyLinkStatus('Could not copy the article link. You can copy it from the address bar.')}};
  useEffect(()=>{setTopicsText(article.topics.join(', '));setCategoryId(article.categoryId??'')},[article.id,article.topics,article.categoryId]);
  const onSaveRef=useRef(onSave);onSaveRef.current=onSave;
  const latestPosition=useRef<ReadingPosition|null>(null);const lastSavedPosition=useRef<ReadingPosition|null>(article.readingPosition);const positionTimer=useRef<ReturnType<typeof setTimeout>|null>(null);const positionInFlight=useRef<Promise<void>|null>(null);const positionSaveFailed=useRef(false);const restoredKey=useRef('');
  useEffect(()=>{const saved=article.readingPosition;if(saved&&latestPosition.current&&JSON.stringify(saved)===JSON.stringify(latestPosition.current)){lastSavedPosition.current=saved;latestPosition.current=null;positionSaveFailed.current=false}},[article.readingPosition]);
  const restoreFrame=useRef<number|null>(null);const restoreTimer=useRef<ReturnType<typeof setTimeout>|null>(null);
  const persistLatestPosition=():Promise<void>=>{
    if(positionInFlight.current)return positionInFlight.current.then(()=>latestPosition.current?persistLatestPosition():undefined);
    const next=latestPosition.current;if(!next)return positionInFlight.current??Promise.resolve();
    if(positionSaveFailed.current)return Promise.resolve();
    latestPosition.current=null;
    if(lastSavedPosition.current&&JSON.stringify(lastSavedPosition.current)===JSON.stringify(next))return Promise.resolve();
    const request=serializePositionSave(article.id,()=>onSaveRef.current(article.id,{readingPosition:next})).then(()=>{lastSavedPosition.current=next;positionSaveFailed.current=false}).catch(()=>{
      if(positionTimer.current){clearTimeout(positionTimer.current);positionTimer.current=null}
      const unsaved=latestPosition.current??next;latestPosition.current=unsaved;positionSaveFailed.current=true;onPositionSaveFailure(article.id,unsaved);
    }).finally(()=>{if(positionInFlight.current===request)positionInFlight.current=null});
    positionInFlight.current=request;return request;
  };
  const flushPosition=async()=>{
    if(positionTimer.current){clearTimeout(positionTimer.current);positionTimer.current=null}
    await persistLatestPosition();if(positionInFlight.current)await positionInFlight.current;
  };
  const permanentlyDelete=async()=>{setDeletePending(true);setError('');try{await flushPosition();await onDeleteArticle(article.id)}catch(cause){setError(cause instanceof Error?cause.message:'The article could not be deleted. Try again.')}finally{setDeletePending(false)}};
  const leaveReader=()=>{void flushPosition();onBack()};
  useEffect(()=>{
    const key=`${article.id}:${article.currentVersionId}:${preserveSourcePosition?'repository-overview':'source'}`;if(restoredKey.current===key)return;restoredKey.current=key;latestPosition.current=null;
    if(preserveSourcePosition){restoring.current=false;window.scrollTo({top:0,behavior:'instant'});return}
    const position=article.readingPosition;const valid=position?.revisionId===article.currentVersionId;lastSavedPosition.current=valid?position:null;
    restoring.current=true;
    if(position&&!valid)void update({readingPosition:null});
    restoreFrame.current=requestAnimationFrame(()=>{
      restoreFrame.current=null;
      const el=valid?[...document.querySelectorAll<HTMLElement>('[data-block-id]')].find(node=>node.dataset.blockId===position!.blockId):null;
      if(el){const top=el.getBoundingClientRect().top+window.scrollY;window.scrollTo({top:Math.max(0,top+el.getBoundingClientRect().height*position!.fraction-80),behavior:'instant'})}
      else {window.scrollTo({top:0,behavior:'instant'});if(valid)void update({readingPosition:null})}
      restoreTimer.current=setTimeout(()=>{restoring.current=false;restoreTimer.current=null},200);
    });
    return()=>{if(restoreFrame.current!==null)cancelAnimationFrame(restoreFrame.current);if(restoreTimer.current){clearTimeout(restoreTimer.current);restoreTimer.current=null}}
  },[article.id,article.currentVersionId,preserveSourcePosition]);
  useEffect(()=>{
    const onScroll=()=>{
      if(restoring.current||deletePendingRef.current||preserveSourcePosition)return;
      const blocks=[...document.querySelectorAll<HTMLElement>('[data-block-id]')];const el=blocks.find(x=>x.getBoundingClientRect().bottom>90)??blocks.at(-1);if(!el)return;
      const fraction=Math.max(0,Math.min(1,(90-el.getBoundingClientRect().top)/Math.max(1,el.getBoundingClientRect().height)));
      const position={revisionId:article.currentVersionId,blockId:el.dataset.blockId!,fraction};if(JSON.stringify(latestPosition.current)!==JSON.stringify(position))positionSaveFailed.current=false;latestPosition.current=position;
      if(positionTimer.current)clearTimeout(positionTimer.current);positionTimer.current=setTimeout(()=>{positionTimer.current=null;void persistLatestPosition()},900);
    };
    const onPageHide=()=>{void flushPosition()};
    window.addEventListener('scroll',onScroll,{passive:true});window.addEventListener('pagehide',onPageHide);
    return()=>{window.removeEventListener('scroll',onScroll);window.removeEventListener('pagehide',onPageHide);void flushPosition()};
  },[article.id,article.currentVersionId,preserveSourcePosition]);
  useEffect(()=>{if(!menu){document.querySelectorAll<HTMLElement>('.reader-toolbar,.reading-column').forEach(el=>{el.inert=false});return}document.querySelectorAll<HTMLElement>('.reader-toolbar,.reading-column').forEach(el=>{el.inert=true});const dialog=document.querySelector<HTMLElement>('.reader-menu');dialog?.querySelector<HTMLElement>('button,input,select')?.focus();const key=(event:KeyboardEvent)=>{if(event.key==='Escape'){event.preventDefault();if(!deletePending)setMenu(null);return}if(event.key==='Tab'&&dialog){const items=[...dialog.querySelectorAll<HTMLElement>('button,input,select')].filter(x=>!x.hasAttribute('disabled'));const first=items[0],last=items.at(-1);if(event.shiftKey&&document.activeElement===first){event.preventDefault();last?.focus()}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first?.focus()}}};document.addEventListener('keydown',key);return()=>{document.removeEventListener('keydown',key);document.querySelectorAll<HTMLElement>('.reader-toolbar,.reading-column').forEach(el=>{el.inert=false});returnFocus.current?.focus()}},[menu,deletePending]);
  const renderBlock=(block:ArticleBlock,repositoryClean=false)=>{
    const hidden=hideDecisions(block);
    const concealed=!repositoryClean&&!showHidden&&!showOriginal;
    const fullHidden=!repositoryClean&&hidden.some(decision=>!decision.quote);
    const sourceText=block.type==='image'?'':blockText(block);
    const quoteRanges=hidden.filter(decision=>decision.quote).flatMap(decision=>{
      const start=sourceText.indexOf(decision.quote!);
      return start>=0?[{start,end:start+decision.quote!.length}]:[];
    });
    const blank=block.type!=='image'&&!sourceText.trim();
    const fullyConcealed=block.type!=='image'&&!visibleText(sourceText,quoteRanges).trim();
    const common={'data-block-id':block.id,hidden:blank||(concealed&&(fullHidden||fullyConcealed||block===duplicateTitleHeading))};
    const content=(text:string,links?:{exactText:string;url:string}[],ranges:TextRange[]=quoteRanges)=>inlineText(text,links,ranges,concealed);
    let rendered:React.ReactNode;
    if(block.type==='heading'){const Tag=block.level===2?'h2':'h3';rendered=<Tag {...common}>{content(block.text,block.links)}</Tag>}
    else if(block.type==='quote')rendered=<blockquote {...common}>{content(block.text,block.links)}</blockquote>;
    else if(block.type==='code')rendered=<pre {...common}><code>{content(block.text,block.links)}</code></pre>;
    else if(block.type==='list'){
      let offset=0;
      const listItems=block.items.map((item,index)=>{
        const itemStart=offset,itemEnd=offset+item.length;offset=itemEnd+1;
        const ranges=quoteRanges.map(range=>({start:Math.max(0,range.start-itemStart),end:Math.min(item.length,range.end-itemStart)})).filter(range=>range.end>range.start);
        const entireItemHidden=!visibleText(item,ranges).trim();
        const itemLinks=(block.links??[]).flatMap(link=>{
          if(link.itemIndex===index)return [{exactText:link.exactText,url:link.url,start:link.start,end:link.end}];
          if(link.itemIndex!==undefined)return [];
          const occurrences=block.items.flatMap((value,itemIndex)=>{const start=value.indexOf(link.exactText);return start>=0&&value.indexOf(link.exactText,start+1)<0?[{itemIndex,start}]:[]});
          return occurrences.length===1&&occurrences[0].itemIndex===index?[{exactText:link.exactText,url:link.url,start:occurrences[0].start,end:occurrences[0].start+link.exactText.length}]:[];
        });
        return <li key={`${block.id}-${index}`} value={block.itemValues?.[index]??undefined} hidden={!item.trim()||(concealed&&entireItemHidden)}>{content(item,itemLinks,ranges)}</li>;
      });
      rendered=block.ordered?<ol {...common} start={block.start} className={block.continuation?'list-continuation':undefined}>{listItems}</ol>:<ul {...common} className={block.continuation?'list-continuation':undefined}>{listItems}</ul>;
    }
    else if(block.type==='image'){
      const asset=block.objectKey.split('/').at(-1);
      const ratio=block.width&&block.height?`${block.width} / ${block.height}`:null;
      const galleryIndex=galleryImages.findIndex(image=>image.id===block.id);
      const sourceUrl=block.sourceUrl&&safeExternalUrl(block.sourceUrl);
      rendered=<figure {...common}>{block.objectKey&&!failedImages.has(block.objectKey)?<button className="reader-image-trigger" type="button" aria-label={`Open image${block.caption?`: ${block.caption}`:''}`} onClick={()=>setLightboxIndex(galleryIndex)}><img src={`/api/articles/${encodeURIComponent(article.id)}/images/${encodeURIComponent(asset??'')}`} alt={block.alt??''} loading="lazy" width={block.width??undefined} height={block.height??undefined} style={ratio?{aspectRatio:ratio}:undefined} onError={()=>setFailedImages(current=>new Set([...current,block.objectKey]))}/></button>:<div className="image-unavailable" role="img" aria-label={block.alt??'Image unavailable'}><Icon name="image" /> Image unavailable</div>}{(block.caption||sourceUrl)&&<figcaption>{block.caption}{sourceUrl&&<a className="image-source" href={sourceUrl} target="_blank" rel="noreferrer">Image source</a>}</figcaption>}</figure>;
    }
    else rendered=<p {...common}>{content(block.text,block.links)}</p>;
    const markers=!repositoryClean&&article.assessmentsVisible&&article.factCheck?.revisionId===article.currentVersionId?article.factCheck.claims.map((claim,index)=>({claim,index})).filter(({claim})=>claim.blockId===block.id):[];
    return <React.Fragment key={block.id}>{rendered}{markers.map(({claim,index})=><span className="fact-annotation" key={`${claim.blockId}-${index}`}><button className="fact-marker" onClick={()=>setExpandedClaims(current=>{const next=new Set(current);next.has(index)?next.delete(index):next.add(index);return next})} aria-label={`Read assessment: ${claim.quote}`} aria-expanded={expandedClaims.has(index)}><Icon name="circle-alert" /><span className={`fact-label fact-${claim.label}`}>{claim.label}</span> “{claim.quote}” · Why?</button>{expandedClaims.has(index)&&<span className="fact-detail"><span>{claim.explanation}</span><span>Checked {new Date(claim.checkedAt).toLocaleString()}</span>{claim.evidence.map((item,evidenceIndex)=><span key={evidenceIndex}>{item.retrievalStatus==='matched'?'Evidence excerpt verified':item.retrievalStatus==='mismatch'?'Retrieved page did not contain this excerpt':'Evidence could not be retrieved'} · “{item.quote}” {item.finalUrl&&safeExternalUrl(item.finalUrl)&&<a href={safeExternalUrl(item.finalUrl)!} target="_blank" rel="noreferrer">{item.title||item.finalUrl}</a>}</span>)}</span>}</span>)}</React.Fragment>;
  };
  const category = categories.find(c=>c.id===article.categoryId)?.name;
  const displayTitle = showOriginal ? (article.originalTitle ?? article.title) : article.title;
  const effectiveHiddenDecisions=article.document.blocks.flatMap(block=>hideDecisions(block));
  const hiddenPassageCount = effectiveHiddenDecisions.length + (duplicateTitleHeading && !hideDecisions(duplicateTitleHeading).some(decision=>!decision.quote) ? 1 : 0);
  const saveOrganization=async()=>{if(await update({categoryId:categoryId||null,topics:topicsText.split(',').map(x=>x.trim()).filter(Boolean)}))setMenu(null)};
  const addCategory=async()=>{if(!newCategory.trim())return;try{await onCreateCategory(newCategory);setNewCategory('');setError('');}catch{setError('Category could not be saved.')}};
  return <main className="reader"><header className="reader-toolbar"><button className="back" onClick={()=>void leaveReader()}><Icon name="chevron-left" /> <span>Articles</span></button><div className="reader-actions"><button className={`toolbar-button icon-button${article.bookmarked?' is-bookmarked':''}`} disabled={saving} aria-label={article.bookmarked?'Remove bookmark':'Bookmark article'} aria-pressed={article.bookmarked} onClick={()=>void update({bookmarked:!article.bookmarked})}><Icon name="bookmark" /></button><button className="toolbar-button icon-button" disabled={saving} aria-label={article.archived?'Unarchive article':'Archive article'} aria-pressed={article.archived} onClick={()=>void update({archived:!article.archived})}><Icon name="archive" /></button><button className="toolbar-button appearance-trigger" onClick={e=>menu==='appearance'?setMenu(null):openMenu('appearance',e.currentTarget)} aria-expanded={menu==='appearance'} aria-label="Reading appearance">Aa</button><button className="toolbar-button icon-button" onClick={e=>menu==='more'?setMenu(null):openMenu('more',e.currentTarget)} aria-expanded={menu==='more'} aria-label="More article actions"><Icon name="ellipsis" /></button></div></header>
    {article.deletionPending&&<div className="notice status-failed" role="status">Deletion cleanup is pending. This article is still available; use the article menu to retry.</div>}{article.archived&&<div className="notice">Archived <button className="text-button" onClick={()=>void update({archived:false})}>Undo</button></div>}{article.document.completeness==='incomplete'&&<div className="notice">Content is incomplete. The original capture is saved.</div>}
    {article.processingStatus&&article.processingStatus!=='ready'&&<div className={`notice status-${article.processingStatus}`} role="status">{article.processingStatus==='failed'?'Processing failed; captured content is available.':article.processingStatus==='queued'?'Saved and waiting for processing.':`Processing ${article.processingStatus}…`}</div>}
    {menu&&<div className="menu-backdrop" onMouseDown={(e)=>{if(!deletePending&&e.target===e.currentTarget)setMenu(null)}}><section className="reader-menu" role="dialog" aria-modal="true" aria-busy={deletePending} aria-label={menu==='more'?'Article actions':menu==='appearance'?'Reading appearance':menu==='organize'?'Organize article':'Delete article permanently'}><div className="dialog-heading"><h2>{menu==='more'?'Article actions':menu==='appearance'?'Reading appearance':menu==='organize'?'Organize article':'Delete article permanently'}</h2><button className="toolbar-button icon-button" aria-label="Close" disabled={deletePending} onClick={()=>setMenu(null)}><Icon name="x" /></button></div>{menu==='more'?<><button className="menu-option" onClick={()=>{void update({assessmentsVisible:!article.assessmentsVisible});setMenu(null)}}><Icon name={article.assessmentsVisible?'eye-off':'eye'} />{article.assessmentsVisible?'Hide':'Show'} assessments</button><button className="menu-option" onClick={()=>{setShowOriginal(!showOriginal);setMenu(null)}}><Icon name="file-text" />{showOriginal?'Return to clean view':'View original text'}</button>{!isRepository&&<button className="menu-option" aria-expanded={showHidden} onClick={()=>{setShowHidden(!showHidden);setMenu(null)}}><Icon name="chevrons-up-down" />{showHidden?'Hide restored passages':'Show hidden passages'}</button>}<button className="menu-option" onClick={()=>setMenu('organize')}><Icon name="folder" />Organize article</button><button className="menu-option" onClick={()=>{setMenu(null);document.querySelector('.article-footer')?.scrollIntoView({behavior:'smooth'})}}><Icon name="info" />About this article</button>{onTechnicalDetails&&<button className="menu-option" onClick={()=>{setMenu(null);onTechnicalDetails()}}><Icon name="activity" />Technical details</button>}<button className="menu-option" onClick={()=>{setMenu(null);void copyArticleLink()}}><Copy aria-hidden="true" focusable="false" width={18} height={18} strokeWidth={2} />Copy article link</button><button className="menu-option destructive-option" style={{color:'#e4a6a0'}} aria-label={article.deletionPending?'Retry deletion cleanup':'Delete permanently'} onClick={()=>{setError('');if(article.deletionPending){setMenu(null);void permanentlyDelete()}else setMenu('confirm-delete')}}><Trash2 aria-hidden="true" focusable="false" width={18} height={18} strokeWidth={2} />{article.deletionPending?'Retry deletion cleanup':'Delete permanently'}</button></>:menu==='confirm-delete'?<><p id="delete-confirmation-copy">{article.deletionPending?<>Deletion cleanup is still pending for <strong>{article.title}</strong>. Retry to permanently remove its stored content, including the captured source and media.</>:<>Permanently delete <strong>{article.title}</strong> and its stored content, including the captured source and media? This cannot be undone.</>}</p>{error&&<p className="mutation-error" role="alert">{error}</p>}<div className="delete-confirmation-actions" style={{display:'flex',justifyContent:'flex-end',gap:8,marginTop:16}}>{!article.deletionPending&&<button className="secondary-button" disabled={deletePending} onClick={()=>{setError('');setMenu('more')}}>Cancel</button>}<button className="secondary-button" style={{background:'#54312e',borderColor:'#8a4d48',color:'#f1d7d4'}} disabled={deletePending} onClick={()=>void permanentlyDelete()}>{deletePending?'Deleting…':article.deletionPending?'Retry cleanup':'Delete permanently'}</button></div></>:menu==='appearance'?<><label className="field-label">Text size<select value={font} onChange={e=>setFont(Number(e.target.value))}><option value={17}>Small · 17px</option><option value={19}>Medium · 19px</option><option value={22}>Large · 22px</option></select></label><button className="primary-button" onClick={()=>setMenu(null)}>Done</button></>:<><label className="field-label">Category<select value={categoryId} onChange={e=>setCategoryId(e.target.value)}><option value="">Uncategorized</option>{categories.map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label><label className="field-label">Topics, separated by commas<input value={topicsText} onChange={e=>setTopicsText(e.target.value)}/></label><button className="primary-button" disabled={saving} onClick={()=>void saveOrganization()}>Save organization</button><div className="category-create"><input aria-label="New category name" value={newCategory} onChange={e=>setNewCategory(e.target.value)} placeholder="Create category"/><button className="secondary-button" onClick={()=>void addCategory()}>Add</button></div></>}</section></div>}
    {error&&menu!=='confirm-delete'&&<p className="mutation-error" role="alert">{error}</p>}{copyLinkStatus&&<p className="copy-link-status" role="status">{copyLinkStatus}</p>}
    <article className="reading-column" style={{'--reader-font':`${font}px`} as React.CSSProperties}><p className="source-label">{article.sourceName}</p><h1>{displayTitle}</h1><p className="byline">{article.author??'Author unknown'} <span>·</span> {article.publishedAt?new Date(article.publishedAt).toLocaleDateString():'Publication date unknown'}</p>
      {showOriginal&&<p className="original-notice" role="status">Original text · all saved passages shown</p>}
      <div className="prose">{useRepositoryOverview ? <>
        {overviewText ? <p data-block-id={`repository-overview:${article.currentVersionId}`}>{overviewText}</p> : selectedRepositoryBlocks.some(block => block.type !== 'image' && blockText(block).trim()) ? selectedRepositoryBlocks.map(block => renderBlock(block, true)) : <p className="repository-overview-unavailable">Overview unavailable</p>}
        {overviewText && selectedRepositoryBlocks.map(block => block.type === 'image' ? renderBlock(block, true) : null)}
      </> : article.document.blocks.map(block => renderBlock(block))}
        {isRepository&&githubRepositoryUrl&&<p className="repository-canonical-link"><a href={githubRepositoryUrl} target="_blank" rel="noreferrer">View repository on GitHub</a></p>}
      </div>
      {hiddenPassageCount>0&&!showOriginal&&!isRepository&&<button className="disclosure-button" aria-expanded={showHidden} onClick={()=>setShowHidden(!showHidden)}><Icon name="chevrons-up-down" />{showHidden?'Hide restored passages':`Show ${hiddenPassageCount} hidden ${hiddenPassageCount===1?'passage':'passages'}`}</button>}
      {article.assessmentsVisible&&hasAssessmentContent&&!useRepositoryOverview&&<aside className="assessment"><h2>Article assessments</h2>{article.assessments.map((assessment:any,i)=><div className="marketing-assessment" key={i}><strong><Icon name="megaphone" /> Promotional signals</strong><p>{assessment.reason}</p>{assessment.signals?.length>0&&<ul>{assessment.signals.map((signal:string,j:number)=><li key={j}>{signal}</li>)}</ul>}</div>)}{article.factCheckEnabled&&<div className="fact-check-panel"><h3>Factual assessment</h3>{article.factCheckStatus==='queued'||article.factCheckStatus==='processing'?<p role="status">Fact checking {article.factCheckStatus}.</p>:null}{article.factCheckStatus==='failed'&&<p role="status">Evidence research is unavailable. No claims were verified.</p>}{!article.factCheck&&<p>Checks selected factual claims against retrieved public evidence.</p>}<button className="secondary-button" onClick={()=>void onRequestFactCheck(article.id).catch(()=>setError('Fact checking could not be queued.'))}>{article.factCheck?'Check claims again':'Check claims'}</button>{article.factCheck?.claims.length===0&&<p>No checkable claims were returned.</p>}</div>}</aside>}
      <footer className="article-footer"><h2>About this article</h2><dl>{<div className="footer-url"><dt>Original URL</dt><dd>{article.originalUrl&&safeExternalUrl(article.originalUrl)?<a href={safeExternalUrl(article.originalUrl)!} target="_blank" rel="noreferrer">{article.originalUrl}</a>:article.originalUrl??'Unavailable'}</dd></div>}<div><dt>Original message</dt><dd><a href={`/api/articles/${encodeURIComponent(article.id)}/source/telegram`}>Download original capture</a></dd></div><div><dt>Source</dt><dd>{article.sourceName}</dd></div><div><dt>Author</dt><dd>{article.author??'Unknown'}</dd></div><div><dt>Published</dt><dd>{article.publishedAt?new Date(article.publishedAt).toLocaleDateString():'Unknown'}</dd></div><div><dt>Captured</dt><dd>{new Date(article.capturedAt).toLocaleString()}</dd></div><div><dt>Saved from</dt><dd>{article.canonicalUrl&&safeExternalUrl(article.canonicalUrl)?<a href={safeExternalUrl(article.canonicalUrl)!} target="_blank" rel="noreferrer">{article.canonicalUrl}</a>:article.canonicalUrl??'Unknown'}</dd></div><div><dt>Category</dt><dd>{category??'Uncategorized'}</dd></div><div><dt>Topics</dt><dd>{article.topics.length?article.topics.join(', '):'None'}</dd></div></dl><button className="text-button assessment-toggle" disabled={saving} onClick={()=>void update({assessmentsVisible:!article.assessmentsVisible})}><Icon name={article.assessmentsVisible?'eye-off':'eye'} />{article.assessmentsVisible?'Hide':'Show'} assessments for this article</button></footer>
    </article>
    <ImageLightbox images={galleryImages} activeIndex={lightboxIndex} onChange={setLightboxIndex} />
  </main>;
}
