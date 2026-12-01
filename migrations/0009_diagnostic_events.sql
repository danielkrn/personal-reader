CREATE TABLE diagnostic_events (
  id TEXT PRIMARY KEY,
  event_at TEXT NOT NULL,
  stage TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('debug', 'info', 'warning', 'error')),
  code TEXT NOT NULL,
  job_id TEXT,
  article_id TEXT,
  revision_id TEXT,
  run_id TEXT,
  attempt INTEGER,
  model TEXT,
  backend TEXT,
  duration_ms INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_input_tokens INTEGER,
  usage_status TEXT NOT NULL DEFAULT 'unknown' CHECK (usage_status IN ('reported', 'partial', 'unknown')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX diagnostic_events_recent ON diagnostic_events(event_at DESC, id DESC);
CREATE INDEX diagnostic_events_article ON diagnostic_events(article_id, event_at DESC);
CREATE INDEX diagnostic_events_stage ON diagnostic_events(stage, event_at DESC);
CREATE UNIQUE INDEX diagnostic_model_event_unique ON diagnostic_events(run_id, kind)
  WHERE run_id IS NOT NULL AND kind LIKE 'model_%';
