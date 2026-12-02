import type { ArticleDetail, ArticlePreferencesPatch, ArticleRow, ArticleSummary, ArticleVersionRow, D1Database } from '../shared/contracts.ts';
import { isRepositoryDocument } from '../shared/repository.ts';
import { isRepositoryOverviewTextAllowed } from '../shared/analysis.ts';

type JoinedArticleVersion = ArticleRow & Omit<ArticleVersionRow, 'id' | 'article_id'> & { version_id: string; deletion_pending?: number; reader_title?: string | null };
type AcceptedAnalysisRow = { id: string; stage: string; input_hash: string; provenance_json: string; result_json: string; assessments_json: string };

const SUMMARY_COLUMNS = `a.id, a.current_version_id, v.title, v.generated_title, v.source_name, v.author, v.published_at,
 a.captured_at, v.reading_minutes, a.archived, a.bookmarked, a.assessments_visible, a.category_id, a.topics_json, a.manual_order, a.reading_position_json,
 (SELECT json_extract(title_projection_run.result_json, '$.readerTitle') FROM analysis_runs title_projection_run WHERE title_projection_run.revision_id = v.id AND title_projection_run.input_hash = v.input_hash AND title_projection_run.stage = 'cleanup' AND title_projection_run.status = 'accepted'
    AND ${readerTitleSqlEligible('title_projection_run')} ORDER BY title_projection_run.created_at DESC, title_projection_run.id DESC LIMIT 1) AS reader_title,
 EXISTS(SELECT 1 FROM article_deletions d WHERE d.article_id = a.id AND d.state IN ('pending','failed')) AS deletion_pending`;

function acceptedReaderTitle(value: unknown): string | null {
  return typeof value === 'string' && Array.from(value).length > 0 && Array.from(value).length <= 120 && value.trim() === value &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) ? value : null;
}

function readerTitleSqlEligible(runAlias: string): string {
  const title = `json_extract(${runAlias}.result_json, '$.readerTitle')`;
  const forbiddenControls = [0, ...Array.from({ length: 31 }, (_, index) => index + 1), ...Array.from({ length: 33 }, (_, index) => index + 127), 8232, 8233];
  const controlChecks = forbiddenControls.map(code => `instr(${title}, char(${code})) = 0`);
  const balancedAnd = (parts: string[]): string => {
    if (parts.length === 1) return parts[0];
    const level: string[] = [];
    for (let index = 0; index < parts.length; index += 2) level.push(index + 1 < parts.length ? `(${parts[index]} AND ${parts[index + 1]})` : parts[index]);
    return balancedAnd(level);
  };
  const noControls = balancedAnd(controlChecks);
  const trimWhitespace = [9,10,11,12,13,32,160,5760,...Array.from({ length: 11 }, (_, index) => index + 8192),8232,8233,8239,8287,12288,65279];
  return `(json_type(${runAlias}.result_json, '$.readerTitle') = 'null' OR (
    json_type(${runAlias}.result_json, '$.readerTitle') = 'text' AND length(${title}) BETWEEN 1 AND 120
    AND trim(${title}, char(${trimWhitespace.join(',')})) = ${title} AND ${noControls}))`;
}

function summary(row: JoinedArticleVersion): ArticleSummary {
  return {
    id: row.id, title: acceptedReaderTitle(row.reader_title) ?? row.title, generatedTitle: row.generated_title === 1, sourceName: row.source_name,
    author: row.author, publishedAt: row.published_at, capturedAt: row.captured_at,
    readingMinutes: row.reading_minutes, archived: row.archived === 1, bookmarked: row.bookmarked === 1,
    assessmentsVisible: row.assessments_visible === 1, categoryId: row.category_id,
    topics: JSON.parse(row.topics_json), manualOrder: row.manual_order,
    readingPosition: row.reading_position_json ? JSON.parse(row.reading_position_json) : null, deletionPending: row.deletion_pending === 1,
  };
}

function detail(row: JoinedArticleVersion): ArticleDetail {
  return { ...summary(row), originalTitle: row.title, currentVersionId: row.version_id, originalUrl: row.original_url ?? (row.source_url || null),
    canonicalUrl: row.canonical_url, document: JSON.parse(row.document_json), assessments: [], cleanup: null, factCheck: null };
}

type RepositoryOverviewRun = Pick<AcceptedAnalysisRow, 'result_json'>;
type RepositoryProjectionRow = { document_json: string; source_url: string; canonical_url: string | null };

/** Resolve the newest valid overview projection with the same fallback/reset rules used by detail and search. */
function resolveRepositoryOverview(row: RepositoryProjectionRow, runs: RepositoryOverviewRun[]): import('../shared/analysis.ts').RepositoryOverview | null | undefined {
  let document: import('../shared/document.ts').ArticleDocument;
  try { document = JSON.parse(row.document_json) as import('../shared/document.ts').ArticleDocument; } catch { return undefined; }
  if (!isRepositoryDocument(document, row.source_url, row.canonical_url)) return undefined;
  for (const candidate of runs) {
    try {
      const result = JSON.parse(candidate.result_json) as Record<string, unknown>;
      if (!Object.hasOwn(result, 'repositoryOverview')) continue;
      if (result.repositoryOverview === null) return null;
      const overview = result.repositoryOverview as { text?: unknown; sourceBlockIds?: unknown; imageBlockIds?: unknown };
      const source = document.repository!;
      const blockMap = new Map(document.blocks.map((block) => [block.id, block]));
      if (typeof overview.text !== 'string' || Array.from(overview.text).length < 1 || Array.from(overview.text).length > 1200 || overview.text.trim() !== overview.text || !isRepositoryOverviewTextAllowed(overview.text) ||
        !Array.isArray(overview.sourceBlockIds) || overview.sourceBlockIds.length < 1 || overview.sourceBlockIds.length > 12 || !Array.isArray(overview.imageBlockIds) || overview.imageBlockIds.length > 3 ||
        !overview.sourceBlockIds.every((blockId) => typeof blockId === 'string' && source.evidenceBlockIds.includes(blockId) && blockMap.get(blockId)?.type !== 'image') ||
        !overview.imageBlockIds.every((blockId) => typeof blockId === 'string' && source.imageBlockIds.includes(blockId) && blockMap.get(blockId)?.type === 'image') ||
        new Set([...overview.sourceBlockIds, ...overview.imageBlockIds]).size !== overview.sourceBlockIds.length + overview.imageBlockIds.length) continue;
      return { text: overview.text, sourceBlockIds: overview.sourceBlockIds as string[], imageBlockIds: overview.imageBlockIds as string[] };
    } catch { /* Ignore malformed historical projection data. */ }
  }
  return undefined;
}

type CurrentOverviewRow = { article_id: string; result_json: string };
async function loadCurrentRepositoryOverviewRuns(db: D1Database, articleIds: string[]): Promise<Map<string, RepositoryOverviewRun[]>> {
  const grouped = new Map<string, RepositoryOverviewRun[]>();
  for (let offset = 0; offset < articleIds.length; offset += 50) {
    const batch = articleIds.slice(offset, offset + 50);
    if (!batch.length) continue;
    const placeholders = batch.map(() => '?').join(',');
    const rows = await db.prepare(`SELECT a.id AS article_id, run.result_json FROM articles a
      JOIN article_versions v ON v.id = a.current_version_id AND v.article_id = a.id
      JOIN analysis_runs run ON run.revision_id = v.id AND run.input_hash = v.input_hash
      WHERE a.id IN (${placeholders}) AND run.stage = 'cleanup' AND run.status = 'accepted'
        AND json_extract(run.provenance_json, '$.promptVersion') IN ('cleanup-v4', 'cleanup-v5')
      ORDER BY a.id, run.created_at DESC, run.id DESC`).bind(...batch).all<CurrentOverviewRow>();
    for (const row of rows.results) grouped.set(row.article_id, [...(grouped.get(row.article_id) ?? []), { result_json: row.result_json }]);
  }
  return grouped;
}

export async function listArticles(db: D1Database, includeArchived: boolean, query = ''): Promise<ArticleSummary[]> {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  const searchFilters = terms.map((_, index) => {
    const alias = `title_run_${index}`;
    const latest = `SELECT latest_title_${index}.id FROM analysis_runs latest_title_${index}
      WHERE latest_title_${index}.revision_id = v.id AND latest_title_${index}.input_hash = v.input_hash
        AND latest_title_${index}.stage = 'cleanup' AND latest_title_${index}.status = 'accepted'
        AND ${readerTitleSqlEligible(`latest_title_${index}`)}
      ORDER BY latest_title_${index}.created_at DESC, latest_title_${index}.id DESC LIMIT 1`;
    return `(a.id IN (SELECT article_id FROM article_search WHERE article_search MATCH ?) OR EXISTS (
      SELECT 1 FROM analysis_runs ${alias} WHERE ${alias}.id = (${latest})
        AND json_type(${alias}.result_json, '$.readerTitle') = 'text'
        AND instr(lower(json_extract(${alias}.result_json, '$.readerTitle')), lower(?)) > 0) OR EXISTS (
          SELECT 1 FROM analysis_runs overview_run
          WHERE overview_run.revision_id = v.id AND overview_run.input_hash = v.input_hash AND overview_run.stage = 'cleanup' AND overview_run.status = 'accepted'
            AND json_extract(overview_run.provenance_json, '$.promptVersion') IN ('cleanup-v4', 'cleanup-v5')
            AND json_type(overview_run.result_json, '$.repositoryOverview.text') = 'text'
            AND instr(lower(json_extract(overview_run.result_json, '$.repositoryOverview.text')), lower(?)) > 0))`;
  });
  const filters = [includeArchived ? '' : 'a.archived = 0', ...searchFilters].filter(Boolean);
  const clause = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
  const searchProjection = terms.length ? `, ${terms.map((_, index) => `(a.id IN (SELECT article_id FROM article_search WHERE article_search MATCH ?)) AS source_match_${index}`).join(', ')}, v.document_json, v.id AS version_id, v.input_hash, v.source_url, v.canonical_url,
    (SELECT run.result_json FROM analysis_runs run WHERE run.revision_id = v.id AND run.input_hash = v.input_hash AND run.stage = 'cleanup' AND run.status = 'accepted' ORDER BY run.created_at DESC, run.id DESC LIMIT 1) AS cleanup_json` : '';
  const result = await db.prepare(`SELECT ${SUMMARY_COLUMNS}${searchProjection}
    FROM articles a JOIN article_versions v ON v.id = a.current_version_id AND v.article_id = a.id${clause} ORDER BY a.manual_order ASC, a.captured_at DESC, a.id ASC`)
    .bind(...terms.map((term) => `"${term.replaceAll('"', '""')}"`), ...terms.flatMap(term => [`"${term.replaceAll('"', '""')}"`, term, term]))
    .all<JoinedArticleVersion & { document_json?: string; version_id?: string; input_hash?: string; source_url?: string; canonical_url?: string | null; cleanup_json: string | null } & Record<string, unknown>>();
  const searchRows = terms.length ? [] as typeof result.results : result.results;
  if (terms.length) {
    const repositoryRows = result.results.filter((row) => {
      try {
        return !!row.document_json && row.source_url !== undefined && isRepositoryDocument(JSON.parse(row.document_json) as import('../shared/document.ts').ArticleDocument, row.source_url, row.canonical_url ?? null);
      } catch { return false; }
    });
    const overviewRuns = await loadCurrentRepositoryOverviewRuns(db, repositoryRows.map((row) => row.id));
    for (const row of result.results) {
      const projection = row.document_json && row.source_url !== undefined
        ? resolveRepositoryOverview({ document_json: row.document_json, source_url: row.source_url, canonical_url: row.canonical_url ?? null }, overviewRuns.get(row.id) ?? [])
        : undefined;
      const overviewText = projection && typeof projection === 'object' ? projection.text.toLocaleLowerCase() : '';
      const readerTitle = (acceptedReaderTitle(row.reader_title) ?? '').toLocaleLowerCase();
      const matchesAllTerms = terms.every((term, index) => (row[`source_match_${index}`] as number | undefined) === 1 || readerTitle.includes(term.toLocaleLowerCase()) || overviewText.includes(term.toLocaleLowerCase()));
      if (matchesAllTerms) searchRows.push(row);
    }
  }
  return searchRows.map((row) => {
    const item = summary(row);
    if (terms.length && row.cleanup_json && row.document_json) {
      try {
        const decisions = (JSON.parse(row.cleanup_json) as { decisions?: { blockId?: string; hide?: boolean; quote?: string }[] }).decisions ?? [];
        const blocks = (JSON.parse(row.document_json) as { blocks?: { id: string; type: string; text?: string; items?: string[]; caption?: string }[] }).blocks ?? [];
        const hiddenText = decisions.filter(d => d.hide).flatMap(d => {
          const block = blocks.find(b => b.id === d.blockId); if (!block) return [];
          const text = block.type === 'list' ? (block.items ?? []).join('\n') : block.type === 'image' ? block.caption ?? '' : block.text ?? '';
          return d.quote ? [d.quote] : [text];
        }).join(' ').toLocaleLowerCase();
        item.searchMatchInHidden = terms.some(term => hiddenText.includes(term.toLocaleLowerCase()));
      } catch { item.searchMatchInHidden = false; }
    }
    return item;
  });
}

export async function getArticle(db: D1Database, id: string, factCheckEnabled = false): Promise<ArticleDetail | null> {
  const row = await db.prepare(`SELECT a.*, v.id AS version_id, v.title, v.generated_title, v.source_name, v.author, v.published_at, v.reading_minutes, v.source_url, v.original_url, v.canonical_url, v.document_json, v.input_hash,
 (SELECT json_extract(run.result_json, '$.readerTitle') FROM analysis_runs run WHERE run.revision_id = v.id AND run.input_hash = v.input_hash AND run.stage = 'cleanup' AND run.status = 'accepted'
    AND ${readerTitleSqlEligible('run')} ORDER BY run.created_at DESC, run.id DESC LIMIT 1) AS reader_title,
    EXISTS(SELECT 1 FROM article_deletions d WHERE d.article_id = a.id AND d.state IN ('pending','failed')) AS deletion_pending
    FROM articles a JOIN article_versions v ON v.id = a.current_version_id AND v.article_id = a.id
    WHERE a.id = ?`).bind(id).first<JoinedArticleVersion>();
  if (!row) return null;
  const analyses = await db.prepare(`SELECT run.id, run.stage, run.input_hash, run.provenance_json, run.result_json, run.assessments_json FROM analysis_runs run
    WHERE run.revision_id = ? AND run.input_hash = ? AND run.status = 'accepted' AND NOT EXISTS (
      SELECT 1 FROM analysis_runs newer
      WHERE newer.revision_id = run.revision_id AND newer.input_hash = run.input_hash AND newer.stage = run.stage AND newer.status = 'accepted'
        AND (newer.created_at > run.created_at OR (newer.created_at = run.created_at AND newer.id > run.id))
    ) ORDER BY run.stage ASC, run.created_at DESC, run.id DESC`).bind(row.version_id, row.input_hash).all<AcceptedAnalysisRow>();
  const article = detail(row);
  article.factCheckEnabled = factCheckEnabled;
  article.assessments = analyses.results.flatMap((run) => JSON.parse(run.assessments_json) as unknown[]);
  const job = await db.prepare("SELECT status FROM jobs WHERE article_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").bind(row.id).first<{ status: string }>();
  if (job && ['queued','processing','ready','incomplete','failed'].includes(job.status)) article.processingStatus = job.status as import('../shared/contracts.ts').ProcessingStatus;
  const factJob = await db.prepare("SELECT status FROM jobs WHERE article_id = ? AND revision_id = ? AND stage = 'fact_check' ORDER BY created_at DESC, id DESC LIMIT 1").bind(row.id,row.version_id).first<{status:string}>();
  if(factJob&&['queued','processing','ready','failed'].includes(factJob.status))article.factCheckStatus=factJob.status as import('../shared/contracts.ts').ProcessingStatus;
  const fact = analyses.results.find((run) => run.stage === 'fact_check');
  if(fact){const result=JSON.parse(fact.result_json) as {claims?:unknown[]};article.factCheck={revisionId:row.version_id,inputHash:fact.input_hash,claims:Array.isArray(result.claims)?result.claims as import('../shared/analysis.ts').FactClaim[]:[]};}
  const cleanup = analyses.results.find((run) => run.stage === 'cleanup');
  const overviewRuns = await db.prepare(`SELECT run.id, run.provenance_json, run.result_json FROM analysis_runs run
    WHERE run.revision_id = ? AND run.input_hash = ? AND run.stage = 'cleanup' AND run.status = 'accepted'
      AND json_extract(run.provenance_json, '$.promptVersion') IN ('cleanup-v4', 'cleanup-v5')
    ORDER BY run.created_at DESC, run.id DESC`).bind(row.version_id, row.input_hash).all<RepositoryOverviewRun>();
  const acceptedRepositoryOverview = resolveRepositoryOverview({ document_json: row.document_json, source_url: row.source_url, canonical_url: row.canonical_url }, overviewRuns.results);
  if (cleanup) {
    const provenance = JSON.parse(cleanup.provenance_json) as Record<string, unknown>;
    const result = JSON.parse(cleanup.result_json) as { readerTitle?: unknown; decisions?: unknown; categorySuggestions?: unknown; topicSuggestions?: unknown };
    const readerTitle = acceptedReaderTitle(row.reader_title);
    article.cleanup = { runId: cleanup.id, revisionId: row.version_id, inputHash: cleanup.input_hash,
      promptVersion: typeof provenance.promptVersion === 'string' ? provenance.promptVersion : '',
      model: typeof provenance.model === 'string' ? provenance.model : '',
      readerTitle,
      ...(acceptedRepositoryOverview !== undefined ? { repositoryOverview: acceptedRepositoryOverview } : {}),
      decisions: Array.isArray(result.decisions) ? result.decisions as import('../shared/contracts.ts').CleanupProjection['decisions'] : [],
      categorySuggestions: Array.isArray(result.categorySuggestions) ? result.categorySuggestions.filter((value): value is string => typeof value === 'string') : [],
      topicSuggestions: Array.isArray(result.topicSuggestions) ? result.topicSuggestions.filter((value): value is string => typeof value === 'string') : [] };
  }
  return article;
}

const patchFields: Record<keyof ArticlePreferencesPatch, { column: string; validate: (value: unknown) => boolean; map?: (value: unknown) => unknown }> = {
  archived: { column: 'archived', validate: (v) => typeof v === 'boolean', map: (v) => v ? 1 : 0 },
  bookmarked: { column: 'bookmarked', validate: (v) => typeof v === 'boolean', map: (v) => v ? 1 : 0 },
  assessmentsVisible: { column: 'assessments_visible', validate: (v) => typeof v === 'boolean', map: (v) => v ? 1 : 0 },
  categoryId: { column: 'category_id', validate: (v) => v === null || (typeof v === 'string' && v.length <= 80) },
  topics: { column: 'topics_json', validate: (v) => Array.isArray(v) && v.length <= 50 && v.every((item) => typeof item === 'string' && item.length <= 120), map: (v) => JSON.stringify(v) },
  manualOrder: { column: 'manual_order', validate: (v) => typeof v === 'number' && Number.isSafeInteger(v), },
  readingPosition: { column: 'reading_position_json', validate: (v) => v === null || (!!v && typeof v === 'object' && !Array.isArray(v) && typeof (v as any).revisionId === 'string' && typeof (v as any).blockId === 'string' && typeof (v as any).fraction === 'number' && Number.isFinite((v as any).fraction) && (v as any).fraction >= 0 && (v as any).fraction <= 1), map: (v) => v === null ? null : JSON.stringify(v) },
};

export async function patchArticle(db: D1Database, id: string, value: unknown, factCheckEnabled = false): Promise<ArticleDetail | null | 'invalid'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'invalid';
  const input = value as Record<string, unknown>;
  const entries = Object.entries(input) as [keyof ArticlePreferencesPatch, unknown][];
  if (entries.length === 0 || entries.some(([key, fieldValue]) => !Object.hasOwn(patchFields, key) || !patchFields[key].validate(fieldValue))) return 'invalid';
  if (typeof input.categoryId === 'string' && !await db.prepare('SELECT id FROM categories WHERE id = ?').bind(input.categoryId).first<{ id: string }>()) return 'invalid';
  const assignments = entries.map(([key]) => `${patchFields[key].column} = ?`).join(', ');
  const values = entries.map(([key, fieldValue]) => patchFields[key].map ? patchFields[key].map(fieldValue) : fieldValue);
  const categoryId = typeof input.categoryId === 'string' ? input.categoryId : null;
  const categoryGuard = categoryId ? ' AND EXISTS (SELECT 1 FROM categories WHERE id = ?)' : '';
  const updated = await db.prepare(`UPDATE articles SET ${assignments}, updated_at = CURRENT_TIMESTAMP WHERE id = ?${categoryGuard}`)
    .bind(...values, id, ...(categoryId ? [categoryId] : [])).run();
  // A concurrent category deletion must reject the entire patch, including other preferences.
  if (categoryId && updated.meta?.changes === 0 && !await db.prepare('SELECT id FROM categories WHERE id = ?').bind(categoryId).first()) return 'invalid';
  return getArticle(db, id, factCheckEnabled);
}

export async function moveArticle(db: D1Database, id: string, neighborId: unknown, direction: unknown): Promise<boolean | 'invalid'> {
  if ((direction !== 'up' && direction !== 'down') || typeof neighborId !== 'string' || neighborId === id) return 'invalid';
  const result = await db.prepare('SELECT id FROM articles ORDER BY manual_order ASC, captured_at DESC, id ASC').all<{ id: string }>();
  const ordered = result.results.map(row => row.id);
  const current = ordered.indexOf(id);
  const target = ordered.indexOf(neighborId);
  if (current < 0) return false;
  if (target < 0) return false;
  [ordered[current], ordered[target]] = [ordered[target], ordered[current]];
  const orderMap = JSON.stringify(ordered.map((articleId, position) => ({ id: articleId, position })));
  await db.prepare(`WITH order_map AS (
      SELECT json_extract(value, '$.id') AS id, CAST(json_extract(value, '$.position') AS INTEGER) AS position
      FROM json_each(?)
    )
    UPDATE articles SET manual_order = (SELECT position FROM order_map WHERE order_map.id = articles.id)
    WHERE id IN (SELECT id FROM order_map)`)
    .bind(orderMap).run();
  return true;
}
