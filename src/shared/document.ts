/** start/end are UTF-16 offsets into text (or an individual list item); itemIndex scopes list links. */
export interface ArticleLink { exactText: string; url: string; start?: number; end?: number; itemIndex?: number }

export type ArticleBlock =
  | { id: string; type: 'paragraph' | 'quote' | 'code'; text: string; links?: ArticleLink[] }
  | { id: string; type: 'heading'; level: 2 | 3; text: string; links?: ArticleLink[] }
  | { id: string; type: 'list'; ordered: boolean; items: string[]; start?: number; itemValues?: (number | null)[]; continuation?: boolean; links?: ArticleLink[] }
  | { id: string; type: 'image'; objectKey: string; alt: string | null; caption: string | null; sourceUrl?: string | null; width?: number | null; height?: number | null };

export interface ArticleDocument {
  blocks: ArticleBlock[];
  captureKind?: 'fetched_link' | 'supplied_fallback' | 'blocked_link' | 'telegram_post';
  completeness?: 'complete' | 'incomplete';
  warnings?: string[];
  sourceMetadata?: { title: string | null; author: string | null; siteName: string | null; publishedAt: string | null };
  repository?: RepositorySource;
}

export interface RepositorySource {
  kind: 'github';
  name: string;
  url: string;
  submittedUrl?: string;
  evidenceBlockIds: string[];
  fallbackBlockIds: string[];
  imageBlockIds: string[];
}

export interface SourceLink extends ArticleLink { start: number; end: number }
