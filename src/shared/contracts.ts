import type { ArticleDocument } from './document.ts';
export type { ArticleBlock, ArticleDocument, ArticleLink, SourceLink } from './document.ts';
export type ProcessingStatus = 'queued' | 'processing' | 'ready' | 'incomplete' | 'failed';

export interface SourceCapture {
  submittedUrl: string | null;
  finalUrl: string | null;
  canonicalUrl?: string | null;
  status: number | null;
  contentType: string | null;
  rawBytes: Uint8Array | null;
  rawHtml: string | null;
  text: string | null;
  document?: ArticleDocument;
  captureUrl?: string | null;
  links?: import('./document.ts').SourceLink[];
  media: { id: string; bytes: Uint8Array; contentType: string; caption: string | null; alt: string | null; sourceUrl: string | null }[];
  capturedAt: string;
  incompleteReason?: string;
}
export interface ArticlePreferencesPatch {
  archived?: boolean;
  bookmarked?: boolean;
  assessmentsVisible?: boolean;
  categoryId?: string | null;
  topics?: string[];
  manualOrder?: number;
  readingPosition?: ReadingPosition | null;
}
export interface ReadingPosition { revisionId: string; blockId: string; fraction: number }
export interface Category { id: string; name: string }
export interface CaptureStatus { id: string; submittedUrl: string | null; capturedAt: string; status: 'queued' | 'processing' | 'failed'; errorCode?: string | null }
export interface ArticleSummary {
  id: string;
  title: string;
  generatedTitle: boolean;
  sourceName: string;
  author: string | null;
  publishedAt: string | null;
  capturedAt: string;
  readingMinutes: number | null;
  archived: boolean;
  bookmarked: boolean;
  assessmentsVisible: boolean;
  categoryId: string | null;
  topics: string[];
  manualOrder: number;
  readingPosition: ReadingPosition | null;
  deletionPending?: boolean;
  searchMatchInHidden?: boolean;
}
export interface ArticleDetail extends ArticleSummary {
  currentVersionId: string;
  originalTitle?: string;
  originalUrl: string | null;
  canonicalUrl: string | null;
  document: ArticleDocument;
  assessments: unknown[];
  cleanup: CleanupProjection | null;
  processingStatus?: ProcessingStatus;
  factCheckStatus?: ProcessingStatus;
  factCheck?: { revisionId: string; inputHash: string; claims: import('./analysis.ts').FactClaim[] } | null;
  factCheckEnabled?: boolean;
}

export interface CleanupProjection { runId: string; revisionId: string; inputHash: string; promptVersion: string; model: string; readerTitle?: string | null; repositoryOverview?: import('./analysis.ts').RepositoryOverview | null; decisions: { blockId: string; hide: boolean; reason: string; confidence: number; quote?: string }[]; categorySuggestions: string[]; topicSuggestions: string[] }

// D1 row representation is deliberately separate from the public JSON contracts.
export interface ArticleRow {
  id: string; current_version_id: string | null; captured_at: string;
  archived: number; bookmarked: number; assessments_visible: number; category_id: string | null;
  topics_json: string; manual_order: number;
  reading_position_json?: string | null;
}
export interface ArticleVersionRow {
  id: string; article_id: string; source_url: string; canonical_url: string | null;
  input_hash?: string;
  original_url?: string | null;
  title: string; generated_title: number; source_name: string; author: string | null;
  published_at: string | null; reading_minutes: number | null; document_json: string;
}

export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
}
export interface D1Database { prepare(sql: string): D1Statement }
export interface ObjectBucket {
  put(key: string, value: ArrayBuffer | ArrayBufferView | ReadableStream | string, options?: { httpMetadata?: { contentType?: string; contentDisposition?: string; cacheControl?: string }; customMetadata?: Record<string, string> }): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream; httpMetadata?: { contentType?: string; contentDisposition?: string }; customMetadata?: Record<string, string> } | null>;
  delete?(key: string | string[]): Promise<void>;
}
export interface Env {
  DB: D1Database;
  ASSETS: { fetch(request: Request): Promise<Response> };
  ARTICLE_FILES?: ObjectBucket;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_ALLOWED_SENDERS?: string;
  TELEGRAM_BOT_TOKEN?: string;
  PROCESSOR_TOKEN?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  ACCESS_ALLOWED_EMAIL?: string;
  READER_FACT_CHECK_ENABLED?: string;
  READER_FACT_CHECK_MODEL?: string;
}

export interface JobLease {
  id: string;
  captureId: string | null;
  articleId: string | null;
  revisionId: string | null;
  stage: string;
  attempt: number;
  leaseToken: string;
  leaseExpiresAt: string;
  inputHash: string | null;
  policySnapshot?: import('./reader-policy.ts').CleanupPolicySnapshot | null;
}
