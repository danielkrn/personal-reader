-- Keep source_url for existing readers during rollout; original_url is the authoritative
-- nullable submitted address for new captures, including Telegram text-only posts.
ALTER TABLE article_versions ADD COLUMN original_url TEXT;
DROP TRIGGER article_versions_no_update;
UPDATE article_versions SET original_url = source_url WHERE original_url IS NULL;
CREATE TRIGGER article_versions_no_update BEFORE UPDATE ON article_versions BEGIN SELECT RAISE(ABORT, 'article_versions are immutable'); END;
