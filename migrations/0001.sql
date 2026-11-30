PRAGMA foreign_keys = ON;

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  color TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE captures (
  id TEXT PRIMARY KEY,
  telegram_update_id INTEGER UNIQUE,
  telegram_message_id INTEGER,
  submitted_url TEXT,
  captured_at TEXT NOT NULL,
  raw_object_key TEXT,
  forwarded_text TEXT,
  media_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE articles (
  id TEXT PRIMARY KEY,
  current_version_id TEXT,
  captured_at TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  bookmarked INTEGER NOT NULL DEFAULT 0 CHECK (bookmarked IN (0, 1)),
  assessments_visible INTEGER NOT NULL DEFAULT 1 CHECK (assessments_visible IN (0, 1)),
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  topics_json TEXT NOT NULL DEFAULT '[]',
  manual_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (id, current_version_id) REFERENCES article_versions(article_id, id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE article_versions (
  id TEXT PRIMARY KEY,
  article_id TEXT NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  capture_id TEXT NOT NULL REFERENCES captures(id),
  revision INTEGER NOT NULL,
  title TEXT NOT NULL,
  generated_title INTEGER NOT NULL DEFAULT 0 CHECK (generated_title IN (0, 1)),
  source_name TEXT NOT NULL,
  author TEXT,
  published_at TEXT,
  reading_minutes INTEGER,
  source_url TEXT NOT NULL,
  canonical_url TEXT,
  document_json TEXT NOT NULL,
  document_object_key TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  raw_html_object_key TEXT,
  input_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(article_id, revision),
  UNIQUE(article_id, id)
);
CREATE TRIGGER article_versions_no_update BEFORE UPDATE ON article_versions BEGIN SELECT RAISE(ABORT, 'article_versions are immutable'); END;
CREATE TRIGGER article_versions_no_delete BEFORE DELETE ON article_versions BEGIN SELECT RAISE(ABORT, 'article_versions are immutable'); END;

CREATE TABLE analysis_runs (
  id TEXT PRIMARY KEY,
  revision_id TEXT NOT NULL REFERENCES article_versions(id),
  stage TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected', 'failed')),
  input_hash TEXT NOT NULL,
  provenance_json TEXT NOT NULL,
  result_json TEXT NOT NULL DEFAULT '{}',
  assessments_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TRIGGER analysis_runs_no_update BEFORE UPDATE ON analysis_runs BEGIN SELECT RAISE(ABORT, 'analysis_runs are append-only'); END;
CREATE TRIGGER analysis_runs_no_delete BEFORE DELETE ON analysis_runs BEGIN SELECT RAISE(ABORT, 'analysis_runs are append-only'); END;

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  article_id TEXT REFERENCES articles(id) ON DELETE CASCADE,
  capture_id TEXT REFERENCES captures(id),
  revision_id TEXT REFERENCES article_versions(id),
  stage TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'ready', 'incomplete', 'failed')),
  lease_token TEXT,
  lease_expires_at TEXT,
  heartbeat_at TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  retry_after TEXT,
  input_hash TEXT,
  error_code TEXT,
  provenance_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE VIRTUAL TABLE article_search USING fts5(article_id UNINDEXED, title, metadata, body, tokenize='unicode61');
CREATE TRIGGER articles_search_insert AFTER INSERT ON articles BEGIN
  INSERT INTO article_search(article_id, title, metadata, body)
  VALUES (new.id,
    coalesce((SELECT title FROM article_versions WHERE id = new.current_version_id AND article_id = new.id), ''),
    coalesce((SELECT source_name || ' ' || coalesce(author, '') FROM article_versions WHERE id = new.current_version_id AND article_id = new.id), '') || ' ' || coalesce(new.topics_json, ''),
    coalesce((SELECT document_json FROM article_versions WHERE id = new.current_version_id AND article_id = new.id), ''));
END;
CREATE TRIGGER articles_search_update AFTER UPDATE OF current_version_id, topics_json, category_id ON articles BEGIN
  DELETE FROM article_search WHERE article_id = old.id;
  INSERT INTO article_search(article_id, title, metadata, body)
  VALUES (new.id,
    coalesce((SELECT title FROM article_versions WHERE id = new.current_version_id AND article_id = new.id), ''),
    coalesce((SELECT source_name || ' ' || coalesce(author, '') FROM article_versions WHERE id = new.current_version_id AND article_id = new.id), '') || ' ' || coalesce(new.topics_json, ''),
    coalesce((SELECT document_json FROM article_versions WHERE id = new.current_version_id AND article_id = new.id), ''));
END;
CREATE TRIGGER articles_search_delete AFTER DELETE ON articles BEGIN
  DELETE FROM article_search WHERE article_id = old.id;
END;
CREATE INDEX articles_archive_order ON articles(archived, manual_order, captured_at DESC);
CREATE INDEX article_versions_article_revision ON article_versions(article_id, revision DESC);
CREATE INDEX analysis_runs_current_revision ON analysis_runs(revision_id, status, created_at DESC);
CREATE INDEX jobs_status_retry ON jobs(status, retry_after, lease_expires_at);
