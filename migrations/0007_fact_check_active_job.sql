-- Deduplicate owner-triggered checks for one immutable revision under concurrent clicks.
CREATE UNIQUE INDEX jobs_one_fact_check_active
  ON jobs(article_id, revision_id)
  WHERE stage = 'fact_check' AND status IN ('queued', 'processing');
