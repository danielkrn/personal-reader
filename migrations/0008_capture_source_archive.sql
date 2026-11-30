-- A source capture can exceed D1's per-row limit while its originals still fit in R2.
ALTER TABLE captures ADD COLUMN source_archive_object_key TEXT;
