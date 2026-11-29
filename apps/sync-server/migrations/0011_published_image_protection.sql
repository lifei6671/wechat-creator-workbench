-- An outer UPSERT can override a trigger's INSERT OR IGNORE policy.
-- Deduplicate by content hash and exclude existing pins before inserting.
-- Keep the article's small reference set ahead of indexed asset lookups.
DROP TRIGGER image_gc_publish_old;
DROP TRIGGER image_gc_publish_new;
DROP TRIGGER image_gc_publish_update;

CREATE TRIGGER image_gc_publish_old BEFORE UPDATE ON sync_entities
 WHEN OLD.entity_type='entry' AND OLD.payload_json->>'$.status'='published' BEGIN
 INSERT INTO image_gc_protections
 SELECT DISTINCT a.payload_json->>'$.sha256','published',OLD.entity_id,CAST(unixepoch('subsec')*1000 AS INTEGER)
 FROM (SELECT OLD.payload_json->>'$.coverAssetId' AS id
       UNION SELECT value FROM json_each(OLD.payload_json,'$.assetIds')) refs
 CROSS JOIN sync_entities a
 WHERE a.entity_type='asset' AND a.entity_id=refs.id AND a.payload_json->>'$.sha256' IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM image_gc_protections p WHERE p.sha256=a.payload_json->>'$.sha256'
   AND p.reason='published' AND p.owner=OLD.entity_id);
END;

CREATE TRIGGER image_gc_publish_new AFTER INSERT ON sync_entities
 WHEN NEW.entity_type='entry' AND NEW.payload_json->>'$.status'='published' BEGIN
 INSERT INTO image_gc_protections
 SELECT DISTINCT a.payload_json->>'$.sha256','published',NEW.entity_id,CAST(unixepoch('subsec')*1000 AS INTEGER)
 FROM (SELECT NEW.payload_json->>'$.coverAssetId' AS id
       UNION SELECT value FROM json_each(NEW.payload_json,'$.assetIds')) refs
 CROSS JOIN sync_entities a
 WHERE a.entity_type='asset' AND a.entity_id=refs.id AND a.payload_json->>'$.sha256' IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM image_gc_protections p WHERE p.sha256=a.payload_json->>'$.sha256'
   AND p.reason='published' AND p.owner=NEW.entity_id);
END;

CREATE TRIGGER image_gc_publish_update AFTER UPDATE ON sync_entities
 WHEN NEW.entity_type='entry' AND NEW.payload_json->>'$.status'='published' BEGIN
 INSERT INTO image_gc_protections
 SELECT DISTINCT a.payload_json->>'$.sha256','published',NEW.entity_id,CAST(unixepoch('subsec')*1000 AS INTEGER)
 FROM (SELECT NEW.payload_json->>'$.coverAssetId' AS id
       UNION SELECT value FROM json_each(NEW.payload_json,'$.assetIds')) refs
 CROSS JOIN sync_entities a
 WHERE a.entity_type='asset' AND a.entity_id=refs.id AND a.payload_json->>'$.sha256' IS NOT NULL AND NOT EXISTS(
  SELECT 1 FROM image_gc_protections p WHERE p.sha256=a.payload_json->>'$.sha256'
   AND p.reason='published' AND p.owner=NEW.entity_id);
END;
