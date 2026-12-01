ALTER TABLE jobs ADD COLUMN pending_object_keys_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE jobs ADD COLUMN pending_object_uploading INTEGER NOT NULL DEFAULT 0 CHECK (pending_object_uploading IN (0,1));

CREATE TABLE article_deletions (
  article_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  object_keys_json TEXT NOT NULL DEFAULT '[]',
  capture_ids_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK (state IN ('pending', 'failed', 'complete')),
  error_code TEXT,
  completed_at TEXT
);

DROP TRIGGER article_versions_no_delete;
CREATE TRIGGER article_versions_no_delete BEFORE DELETE ON article_versions
WHEN NOT EXISTS (
  SELECT 1 FROM article_deletions d WHERE d.article_id = OLD.article_id AND d.state IN ('pending','failed')
)
BEGIN SELECT RAISE(ABORT, 'article_versions are immutable'); END;

DROP TRIGGER analysis_runs_no_delete;
CREATE TRIGGER analysis_runs_no_delete BEFORE DELETE ON analysis_runs
WHEN NOT EXISTS (
  SELECT 1 FROM article_versions v JOIN article_deletions d ON d.article_id = v.article_id
  WHERE v.id = OLD.revision_id AND d.state IN ('pending','failed')
)
BEGIN SELECT RAISE(ABORT, 'analysis_runs are append-only'); END;
