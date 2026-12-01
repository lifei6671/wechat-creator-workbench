-- Indexed projection of the planned live set. The JSON stays the compatibility
-- source of truth; its trigger maintains this index for old and new Workers.
CREATE TABLE image_gc_live_hash_index(sha256 TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
INSERT INTO image_gc_live_hash_index SELECT value FROM image_gc_state,json_each(live_hashes_json) WHERE value IS NOT NULL;
CREATE TRIGGER image_gc_index_live_hashes AFTER UPDATE OF live_hashes_json ON image_gc_state
 WHEN OLD.live_hashes_json IS NOT NEW.live_hashes_json BEGIN
 DELETE FROM image_gc_live_hash_index WHERE sha256 NOT IN(SELECT value FROM json_each(NEW.live_hashes_json) WHERE value IS NOT NULL);
 INSERT OR IGNORE INTO image_gc_live_hash_index SELECT value FROM json_each(NEW.live_hashes_json) WHERE value IS NOT NULL;
END;

CREATE INDEX sync_category_name ON sync_entities(json_extract(payload_json,'$.parentId'),json_extract(payload_json,'$.name') COLLATE NOCASE)
 WHERE entity_type='category' AND deleted_at IS NULL;
CREATE INDEX sync_content_blob_hash ON sync_entities(payload_json->>'$.contentBlobHash')
 WHERE payload_json->>'$.contentBlobHash' IS NOT NULL;
CREATE INDEX image_gc_unavailable_hash ON image_gc_copies(source_sha256)
 WHERE state NOT IN ('live','waiting');

-- Body blobs only affect image planning when their hash identifies a known copy.
-- A later copy registration invalidates the plan before using the cached set.
DROP TRIGGER image_gc_plan_entity_update;
CREATE TRIGGER image_gc_plan_entity_update AFTER UPDATE ON sync_entities
 WHEN OLD.payload_json->'$.sha256' IS NOT NEW.payload_json->'$.sha256'
 OR OLD.payload_json->'$.sourceKey' IS NOT NEW.payload_json->'$.sourceKey'
 OR OLD.payload_json->'$.retainOnExit' IS NOT NEW.payload_json->'$.retainOnExit'
 OR OLD.payload_json->'$.projectId' IS NOT NEW.payload_json->'$.projectId'
 OR OLD.payload_json->'$.outputAssetId' IS NOT NEW.payload_json->'$.outputAssetId'
 OR OLD.payload_json->'$.createdAt' IS NOT NEW.payload_json->'$.createdAt'
 OR OLD.payload_json->'$.assetIds' IS NOT NEW.payload_json->'$.assetIds'
 OR OLD.payload_json->'$.coverAssetId' IS NOT NEW.payload_json->'$.coverAssetId'
 OR OLD.payload_json->'$.assetId' IS NOT NEW.payload_json->'$.assetId'
 OR OLD.payload_json->'$.baseAssetId' IS NOT NEW.payload_json->'$.baseAssetId'
 OR (OLD.payload_json->'$.contentBlobHash' IS NOT NEW.payload_json->'$.contentBlobHash'
  AND EXISTS(SELECT 1 FROM image_gc_copies WHERE source_sha256 IN
   (OLD.payload_json->>'$.contentBlobHash',NEW.payload_json->>'$.contentBlobHash'))) BEGIN
 UPDATE image_gc_state SET plan_revision=plan_revision+1;
END;

-- Traverse render inputs by shared output hash instead of expanding every asset alias.
DROP VIEW image_gc_live_hashes;
CREATE VIEW image_gc_live_hashes AS
 WITH RECURSIVE renders AS MATERIALIZED (
  SELECT r.*,row_number() OVER(PARTITION BY project_id ORDER BY created_at DESC,render_id DESC) AS rank
  FROM image_gc_render_assets r
 ), anchors(id) AS (
  SELECT a.entity_id FROM sync_entities a WHERE a.entity_type='asset' AND (
   COALESCE(a.payload_json->>'$.retainOnExit',0)=1
   OR EXISTS(SELECT 1 FROM image_gc_protections pin WHERE pin.sha256=a.payload_json->>'$.sha256')
   OR EXISTS(SELECT 1 FROM image_gc_copies c WHERE c.source_sha256=a.payload_json->>'$.sha256' AND c.state IN ('uploading','restoring'))
   OR a.entity_id NOT IN(SELECT asset_id FROM renders))
  UNION SELECT asset_id FROM renders WHERE rank<=5
   OR created_at>(SELECT evaluated_at FROM image_gc_state)-2592000000
  UNION SELECT ref.value FROM sync_entities e,json_each(e.payload_json,'$.assetIds') ref
   WHERE e.entity_type IN ('entry','collection_node','image_project')
  UNION SELECT e.payload_json->>'$.coverAssetId' FROM sync_entities e WHERE e.entity_type='entry'
  UNION SELECT e.payload_json->>'$.assetId' FROM sync_entities e WHERE e.entity_type='collection_node'
 ), roots(id) AS (
  SELECT id FROM anchors
  UNION SELECT e.payload_json->>'$.baseAssetId' FROM sync_entities e WHERE e.entity_type='image_project'
  UNION SELECT ref.value FROM renders r JOIN roots u ON u.id=r.asset_id,json_each(r.inputs_json) ref
  UNION SELECT ref.value FROM roots u CROSS JOIN sync_entities b
   ON b.entity_type='asset' AND b.entity_id=u.id
   JOIN renders r ON r.sha256=CAST(b.payload_json->>'$.sha256' AS TEXT),json_each(r.inputs_json) ref
 )
 SELECT a.payload_json->>'$.sha256' AS sha256 FROM roots u JOIN sync_entities a
 ON a.entity_type='asset' AND a.entity_id=u.id WHERE a.payload_json->>'$.sha256' IS NOT NULL
 UNION SELECT sha256 FROM image_gc_protections
 UNION SELECT e.payload_json->>'$.contentBlobHash' FROM sync_entities e WHERE e.payload_json->>'$.contentBlobHash' IS NOT NULL
 UNION SELECT source_sha256 FROM image_gc_copies WHERE state IN ('uploading','restoring');


DROP VIEW sync_validation;
CREATE VIEW sync_validation AS
SELECT CASE
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p
    LEFT JOIN sync_entities e ON (p.entity_type, p.entity_id) = (e.entity_type, e.entity_id)
    WHERE p.base_revision <> COALESCE(e.revision, 0)
      OR (p.operation = 'restore' AND e.deleted_at IS NULL)
      OR (p.operation = 'delete' AND (e.revision IS NULL OR e.deleted_at IS NOT NULL))
      OR (p.operation = 'upsert' AND e.deleted_at IS NOT NULL)
  ) THEN 'revision_conflict'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p WHERE p.entity_type='category' AND p.deleted_at IS NULL AND (
      EXISTS(SELECT 1 FROM sync_pending c WHERE c.entity_type='category' AND c.entity_id<>p.entity_id AND c.deleted_at IS NULL
        AND json_extract(c.payload_json,'$.parentId') IS json_extract(p.payload_json,'$.parentId')
        AND json_extract(c.payload_json,'$.name')=json_extract(p.payload_json,'$.name') COLLATE NOCASE)
      OR EXISTS(SELECT 1 FROM sync_entities c WHERE c.entity_type='category' AND c.entity_id<>p.entity_id AND c.deleted_at IS NULL
        AND json_extract(c.payload_json,'$.parentId') IS json_extract(p.payload_json,'$.parentId')
        AND json_extract(c.payload_json,'$.name')=json_extract(p.payload_json,'$.name') COLLATE NOCASE
        AND NOT EXISTS(SELECT 1 FROM sync_pending x WHERE x.entity_type=c.entity_type AND x.entity_id=c.entity_id))
    )
  ) THEN 'category_name_conflict'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p
    CROSS JOIN sync_entities e ON e.entity_type = 'category' AND e.deleted_at IS NULL
      AND json_extract(e.payload_json, '$.parentId') = p.entity_id
    WHERE p.entity_type = 'category'
      AND (p.deleted_at IS NOT NULL OR json_extract(p.payload_json, '$.parentId') IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM sync_pending c WHERE (c.entity_type, c.entity_id) = ('category', e.entity_id))
  ) OR EXISTS (
    SELECT 1 FROM sync_pending p
    CROSS JOIN sync_entities e ON e.entity_type = 'entry' AND json_extract(e.payload_json, '$.categoryId') = p.entity_id
    WHERE p.entity_type = 'category' AND p.deleted_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sync_pending c WHERE (c.entity_type, c.entity_id) = ('entry', e.entity_id))
  ) THEN 'category_in_use'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p
    WHERE p.entity_type = 'category' AND p.deleted_at IS NULL
      AND json_extract(p.payload_json, '$.parentId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sync_proposed c
        WHERE c.entity_type = 'category' AND c.entity_id = json_extract(p.payload_json, '$.parentId')
          AND c.deleted_at IS NULL AND json_extract(c.payload_json, '$.parentId') IS NULL
      )
  ) OR EXISTS (
    SELECT 1 FROM sync_pending p
    WHERE p.entity_type = 'entry' AND json_extract(p.payload_json, '$.categoryId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sync_proposed c WHERE c.entity_type = 'category'
          AND c.entity_id = json_extract(p.payload_json, '$.categoryId') AND c.deleted_at IS NULL
      )
  ) THEN 'category_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p
    WHERE p.entity_type = 'entry' AND json_extract(p.payload_json, '$.contentBlobHash') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sync_blobs b WHERE b.sha256 = json_extract(p.payload_json, '$.contentBlobHash')
          AND b.size_bytes = json_extract(p.payload_json, '$.contentBlobSize')
      )
  ) THEN 'blob_missing'
END AS reason;

DROP VIEW sync_canvas_dependencies;
CREATE VIEW sync_canvas_dependencies AS
SELECT CASE
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p CROSS JOIN sync_entities e USING(entity_type,entity_id)
    WHERE p.entity_type IN ('collection_node','collection_edge') AND p.deleted_at IS NULL
      AND json_extract(p.payload_json,'$.collectionId') IS NOT json_extract(e.payload_json,'$.collectionId')
  ) THEN 'canvas_parent_changed'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p CROSS JOIN sync_proposed child
      ON json_extract(child.payload_json,'$.collectionId') = p.entity_id
    WHERE p.entity_type='collection' AND p.deleted_at IS NOT NULL
      AND child.entity_type IN ('collection_node','collection_edge') AND child.deleted_at IS NULL
  ) OR EXISTS (
    SELECT 1 FROM sync_pending p CROSS JOIN sync_proposed edge
      ON json_extract(edge.payload_json,'$.sourceNodeId') = p.entity_id
      OR json_extract(edge.payload_json,'$.targetNodeId') = p.entity_id
    WHERE p.entity_type='collection_node' AND p.deleted_at IS NOT NULL
      AND edge.entity_type='collection_edge' AND edge.deleted_at IS NULL
  ) THEN 'canvas_in_use'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p
    WHERE p.entity_type IN ('collection_node','collection_edge') AND p.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM sync_proposed c WHERE c.entity_type='collection' AND c.deleted_at IS NULL
        AND c.entity_id=json_extract(p.payload_json,'$.collectionId'))
  ) THEN 'collection_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p
    WHERE p.entity_type='collection_edge' AND p.deleted_at IS NULL
      AND (SELECT COUNT(*) FROM sync_proposed n WHERE n.entity_type='collection_node' AND n.deleted_at IS NULL
        AND json_extract(n.payload_json,'$.collectionId')=json_extract(p.payload_json,'$.collectionId')
        AND n.entity_id IN (json_extract(p.payload_json,'$.sourceNodeId'),json_extract(p.payload_json,'$.targetNodeId'))) <> 2
  ) THEN 'canvas_endpoint_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p WHERE p.entity_type='collection_node' AND p.deleted_at IS NULL
      AND json_extract(p.payload_json,'$.kind')='entry' AND NOT EXISTS (
        SELECT 1 FROM sync_proposed e WHERE e.entity_type='entry' AND e.entity_id=json_extract(p.payload_json,'$.entryId'))
  ) THEN 'source_entry_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p WHERE p.entity_type='collection_node' AND p.deleted_at IS NULL
      AND json_extract(p.payload_json,'$.assetId') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM sync_proposed a WHERE a.entity_type='asset' AND a.entity_id=json_extract(p.payload_json,'$.assetId'))
  ) OR EXISTS (
    SELECT 1 FROM sync_pending p CROSS JOIN json_each(p.payload_json,'$.assetIds') ref
    WHERE p.entity_type='collection_node' AND p.deleted_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM sync_proposed a WHERE a.entity_type='asset' AND a.entity_id=ref.value)
  ) THEN 'asset_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p WHERE p.entity_type='collection_node' AND p.deleted_at IS NULL
      AND json_extract(p.payload_json,'$.contentBlobHash') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM sync_blobs b WHERE b.sha256=json_extract(p.payload_json,'$.contentBlobHash')
          AND b.size_bytes=json_extract(p.payload_json,'$.contentBlobSize'))
  ) THEN 'blob_missing'
END AS canvas_reason;
