-- Keep the derived full-text index focused on source words, not JSON field names.
DROP TRIGGER articles_search_insert;
DROP TRIGGER articles_search_update;

CREATE TRIGGER articles_search_insert AFTER INSERT ON articles BEGIN
  INSERT INTO article_search(article_id, title, metadata, body)
  SELECT new.id, coalesce(v.title, ''),
    coalesce(v.source_name || ' ' || coalesce(v.author, ''), '') || ' ' || coalesce(new.topics_json, ''),
    coalesce((SELECT group_concat(
      coalesce(json_extract(block.value, '$.text'), '') || ' ' ||
      coalesce(json_extract(block.value, '$.caption'), '') || ' ' ||
      coalesce((SELECT group_concat(item.value, ' ') FROM json_each(block.value, '$.items') item), ''), ' ')
      FROM json_each(v.document_json, '$.blocks') block), '')
  FROM article_versions v WHERE v.id = new.current_version_id AND v.article_id = new.id;
END;

CREATE TRIGGER articles_search_update AFTER UPDATE OF current_version_id, topics_json, category_id ON articles BEGIN
  DELETE FROM article_search WHERE article_id = old.id;
  INSERT INTO article_search(article_id, title, metadata, body)
  SELECT new.id, coalesce(v.title, ''),
    coalesce(v.source_name || ' ' || coalesce(v.author, ''), '') || ' ' || coalesce(new.topics_json, ''),
    coalesce((SELECT group_concat(
      coalesce(json_extract(block.value, '$.text'), '') || ' ' ||
      coalesce(json_extract(block.value, '$.caption'), '') || ' ' ||
      coalesce((SELECT group_concat(item.value, ' ') FROM json_each(block.value, '$.items') item), ''), ' ')
      FROM json_each(v.document_json, '$.blocks') block), '')
  FROM article_versions v WHERE v.id = new.current_version_id AND v.article_id = new.id;
END;

DELETE FROM article_search;
INSERT INTO article_search(article_id, title, metadata, body)
SELECT a.id, v.title,
  coalesce(v.source_name || ' ' || coalesce(v.author, ''), '') || ' ' || coalesce(a.topics_json, ''),
  coalesce((SELECT group_concat(
    coalesce(json_extract(block.value, '$.text'), '') || ' ' ||
    coalesce(json_extract(block.value, '$.caption'), '') || ' ' ||
    coalesce((SELECT group_concat(item.value, ' ') FROM json_each(block.value, '$.items') item), ''), ' ')
    FROM json_each(v.document_json, '$.blocks') block), '')
FROM articles a JOIN article_versions v ON v.id = a.current_version_id AND v.article_id = a.id;
