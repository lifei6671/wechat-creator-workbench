-- Confirmed remote state and client-side business validation.
CREATE TABLE sync_plan_entities (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  deleted_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
) STRICT;

CREATE TABLE sync_plan_pending (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  base_revision INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  operation TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  deleted_at INTEGER,
  group_index INTEGER NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
) STRICT;

CREATE TABLE sync_plan_blobs (
  sha256 TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL
) STRICT;

CREATE TABLE sync_plan_imports(asset_id TEXT PRIMARY KEY,sha256 TEXT NOT NULL,source_key TEXT NOT NULL,size_bytes INTEGER NOT NULL) STRICT;

CREATE TABLE sync_plan_copies (
 id TEXT PRIMARY KEY,
 backend TEXT NOT NULL CHECK(backend IN ('private','s3')),
 scope TEXT NOT NULL, object_key TEXT NOT NULL, generation TEXT NOT NULL,
 source_sha256 TEXT NOT NULL, content_sha256 TEXT NOT NULL,
 size_bytes INTEGER NOT NULL CHECK(size_bytes>=0),
 managed INTEGER NOT NULL DEFAULT 0 CHECK(managed IN (0,1)),
 state TEXT NOT NULL CHECK(state IN ('uploading','live','waiting','deleting','retired','restoring','expired','unknown')),
 created_at INTEGER NOT NULL, due_at INTEGER, created_epoch TEXT NOT NULL DEFAULT '',
 UNIQUE(scope,object_key)
) STRICT;

CREATE TABLE sync_plan_jobs (
 id TEXT PRIMARY KEY, copy_id TEXT NOT NULL REFERENCES sync_plan_copies(id),
 generation TEXT NOT NULL, round_id TEXT NOT NULL,
 executor TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('claimed','backing_up','deleting','retired','restoring','restored','expiring','expired','failed','unknown')),
 restored_copy_id TEXT REFERENCES sync_plan_copies(id),
 backup_key TEXT, backup_verified INTEGER NOT NULL DEFAULT 0 CHECK(backup_verified IN (0,1)),
 created_at INTEGER NOT NULL, removed_at INTEGER, expires_at INTEGER, error TEXT,
 UNIQUE(copy_id,generation)
) STRICT;

CREATE TABLE sync_plan_heads (
 sha256 TEXT PRIMARY KEY, copy_id TEXT NOT NULL REFERENCES sync_plan_copies(id)
) STRICT;

CREATE TABLE sync_plan_protections (
 sha256 TEXT NOT NULL, reason TEXT NOT NULL, owner TEXT NOT NULL, created_at INTEGER NOT NULL,
 PRIMARY KEY(sha256,reason,owner)
) STRICT;

CREATE TABLE sync_plan_graph_state (
 id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL DEFAULT 0
, plan_revision INTEGER NOT NULL DEFAULT 0, planned_revision INTEGER NOT NULL DEFAULT -1, planned_plan_revision INTEGER NOT NULL DEFAULT -1, planned_cursor INTEGER NOT NULL DEFAULT -1, evaluated_at INTEGER NOT NULL DEFAULT 0, next_plan_at INTEGER NOT NULL DEFAULT 0, feed_revision INTEGER NOT NULL DEFAULT 0, round_id TEXT, live_hashes_json TEXT, live_hashes_stamp TEXT, recovery_revision INTEGER NOT NULL DEFAULT 0, checkpoint_revision INTEGER NOT NULL DEFAULT 0) STRICT;

CREATE VIEW sync_plan_proposed AS
SELECT entity_type, entity_id, payload_json, deleted_at FROM sync_plan_pending
UNION ALL
SELECT e.entity_type, e.entity_id, e.payload_json, e.deleted_at FROM sync_plan_entities e
WHERE NOT EXISTS (
  SELECT 1 FROM sync_plan_pending p WHERE (p.entity_type, p.entity_id) = (e.entity_type, e.entity_id)
);

CREATE VIEW sync_plan_validation AS
SELECT CASE
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    LEFT JOIN sync_plan_entities e ON (p.entity_type, p.entity_id) = (e.entity_type, e.entity_id)
    WHERE p.base_revision <> COALESCE(e.revision, 0)
      OR (p.operation = 'restore' AND e.deleted_at IS NULL)
      OR (p.operation = 'delete' AND (e.revision IS NULL OR e.deleted_at IS NOT NULL))
      OR (p.operation = 'upsert' AND e.deleted_at IS NOT NULL)
  ) THEN 'revision_conflict'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p WHERE p.entity_type='category' AND p.deleted_at IS NULL AND (
      EXISTS(SELECT 1 FROM sync_plan_pending c WHERE c.entity_type='category' AND c.entity_id<>p.entity_id AND c.deleted_at IS NULL
        AND json_extract(c.payload_json,'$.parentId') IS json_extract(p.payload_json,'$.parentId')
        AND json_extract(c.payload_json,'$.name')=json_extract(p.payload_json,'$.name') COLLATE NOCASE)
      OR EXISTS(SELECT 1 FROM sync_plan_entities c WHERE c.entity_type='category' AND c.entity_id<>p.entity_id AND c.deleted_at IS NULL
        AND json_extract(c.payload_json,'$.parentId') IS json_extract(p.payload_json,'$.parentId')
        AND json_extract(c.payload_json,'$.name')=json_extract(p.payload_json,'$.name') COLLATE NOCASE
        AND NOT EXISTS(SELECT 1 FROM sync_plan_pending x WHERE x.entity_type=c.entity_type AND x.entity_id=c.entity_id))
    )
  ) THEN 'category_name_conflict'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    CROSS JOIN sync_plan_entities e ON e.entity_type = 'category' AND e.deleted_at IS NULL
      AND json_extract(e.payload_json, '$.parentId') = p.entity_id
    WHERE p.entity_type = 'category'
      AND (p.deleted_at IS NOT NULL OR json_extract(p.payload_json, '$.parentId') IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM sync_plan_pending c WHERE (c.entity_type, c.entity_id) = ('category', e.entity_id))
  ) OR EXISTS (
    SELECT 1 FROM sync_plan_pending p
    CROSS JOIN sync_plan_entities e ON e.entity_type = 'entry' AND json_extract(e.payload_json, '$.categoryId') = p.entity_id
    WHERE p.entity_type = 'category' AND p.deleted_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sync_plan_pending c WHERE (c.entity_type, c.entity_id) = ('entry', e.entity_id))
  ) THEN 'category_in_use'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    WHERE p.entity_type = 'category' AND p.deleted_at IS NULL
      AND json_extract(p.payload_json, '$.parentId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sync_plan_proposed c
        WHERE c.entity_type = 'category' AND c.entity_id = json_extract(p.payload_json, '$.parentId')
          AND c.deleted_at IS NULL AND json_extract(c.payload_json, '$.parentId') IS NULL
      )
  ) OR EXISTS (
    SELECT 1 FROM sync_plan_pending p
    WHERE p.entity_type = 'entry' AND json_extract(p.payload_json, '$.categoryId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sync_plan_proposed c WHERE c.entity_type = 'category'
          AND c.entity_id = json_extract(p.payload_json, '$.categoryId') AND c.deleted_at IS NULL
      )
  ) THEN 'category_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    WHERE p.entity_type = 'entry' AND json_extract(p.payload_json, '$.contentBlobHash') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sync_plan_blobs b WHERE b.sha256 = json_extract(p.payload_json, '$.contentBlobHash')
          AND b.size_bytes = json_extract(p.payload_json, '$.contentBlobSize')
      )
  ) THEN 'blob_missing'
END AS reason;

CREATE VIEW sync_plan_article_dependencies AS
SELECT CASE
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    WHERE p.entity_type = 'asset' AND json_extract(p.payload_json, '$.kind') = 'derived'
      AND EXISTS (
        SELECT 1 FROM sync_plan_proposed a
        WHERE a.entity_type = 'asset' AND a.entity_id <> p.entity_id
          AND json_extract(a.payload_json, '$.kind') = 'derived'
          AND json_extract(a.payload_json, '$.sourceKey') = json_extract(p.payload_json, '$.sourceKey')
          AND json_extract(a.payload_json, '$.sha256') = json_extract(p.payload_json, '$.sha256')
      )
  ) THEN 'derived_asset_conflict'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    WHERE p.entity_type = 'asset' AND json_extract(p.payload_json, '$.sha256') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sync_plan_blobs b WHERE b.sha256 = json_extract(p.payload_json, '$.sha256')
          AND b.size_bytes = json_extract(p.payload_json, '$.bytes')
      )
      AND NOT EXISTS(SELECT 1 FROM sync_plan_imports i WHERE i.asset_id=p.entity_id AND i.sha256=p.payload_json->>'$.sha256' AND i.source_key=p.payload_json->>'$.sourceKey' AND i.size_bytes=p.payload_json->>'$.bytes')
  ) THEN 'blob_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    JOIN json_each(p.payload_json, '$.assetIds') ref
    WHERE p.entity_type = 'entry' AND NOT EXISTS (
      SELECT 1 FROM sync_plan_proposed a WHERE a.entity_type = 'asset' AND a.entity_id = ref.value
    )
  ) OR EXISTS (
    SELECT 1 FROM sync_plan_pending p
    WHERE p.entity_type = 'entry' AND json_extract(p.payload_json, '$.coverAssetId') IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sync_plan_proposed a WHERE a.entity_type = 'asset'
          AND a.entity_id = json_extract(p.payload_json, '$.coverAssetId')
      )
  ) THEN 'asset_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    JOIN json_each(p.payload_json, '$.sourceEntryIds') ref
    WHERE p.entity_type = 'entry' AND NOT EXISTS (
      SELECT 1 FROM sync_plan_proposed e WHERE e.entity_type = 'entry' AND e.entity_id = ref.value
    )
  ) THEN 'source_entry_missing'
END AS dependency_reason;

CREATE VIEW sync_plan_canvas_dependencies AS
SELECT CASE
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p CROSS JOIN sync_plan_entities e USING(entity_type,entity_id)
    WHERE p.entity_type IN ('collection_node','collection_edge') AND p.deleted_at IS NULL
      AND json_extract(p.payload_json,'$.collectionId') IS NOT json_extract(e.payload_json,'$.collectionId')
  ) THEN 'canvas_parent_changed'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p CROSS JOIN sync_plan_proposed child
      ON json_extract(child.payload_json,'$.collectionId') = p.entity_id
    WHERE p.entity_type='collection' AND p.deleted_at IS NOT NULL
      AND child.entity_type IN ('collection_node','collection_edge') AND child.deleted_at IS NULL
  ) OR EXISTS (
    SELECT 1 FROM sync_plan_pending p CROSS JOIN sync_plan_proposed edge
      ON json_extract(edge.payload_json,'$.sourceNodeId') = p.entity_id
      OR json_extract(edge.payload_json,'$.targetNodeId') = p.entity_id
    WHERE p.entity_type='collection_node' AND p.deleted_at IS NOT NULL
      AND edge.entity_type='collection_edge' AND edge.deleted_at IS NULL
  ) THEN 'canvas_in_use'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    WHERE p.entity_type IN ('collection_node','collection_edge') AND p.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM sync_plan_proposed c WHERE c.entity_type='collection' AND c.deleted_at IS NULL
        AND c.entity_id=json_extract(p.payload_json,'$.collectionId'))
  ) THEN 'collection_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    WHERE p.entity_type='collection_edge' AND p.deleted_at IS NULL
      AND (SELECT COUNT(*) FROM sync_plan_proposed n WHERE n.entity_type='collection_node' AND n.deleted_at IS NULL
        AND json_extract(n.payload_json,'$.collectionId')=json_extract(p.payload_json,'$.collectionId')
        AND n.entity_id IN (json_extract(p.payload_json,'$.sourceNodeId'),json_extract(p.payload_json,'$.targetNodeId'))) <> 2
  ) THEN 'canvas_endpoint_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p WHERE p.entity_type='collection_node' AND p.deleted_at IS NULL
      AND json_extract(p.payload_json,'$.kind')='entry' AND NOT EXISTS (
        SELECT 1 FROM sync_plan_proposed e WHERE e.entity_type='entry' AND e.entity_id=json_extract(p.payload_json,'$.entryId'))
  ) THEN 'source_entry_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p WHERE p.entity_type='collection_node' AND p.deleted_at IS NULL
      AND json_extract(p.payload_json,'$.assetId') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM sync_plan_proposed a WHERE a.entity_type='asset' AND a.entity_id=json_extract(p.payload_json,'$.assetId'))
  ) OR EXISTS (
    SELECT 1 FROM sync_plan_pending p CROSS JOIN json_each(p.payload_json,'$.assetIds') ref
    WHERE p.entity_type='collection_node' AND p.deleted_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM sync_plan_proposed a WHERE a.entity_type='asset' AND a.entity_id=ref.value)
  ) THEN 'asset_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p WHERE p.entity_type='collection_node' AND p.deleted_at IS NULL
      AND json_extract(p.payload_json,'$.contentBlobHash') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM sync_plan_blobs b WHERE b.sha256=json_extract(p.payload_json,'$.contentBlobHash')
          AND b.size_bytes=json_extract(p.payload_json,'$.contentBlobSize'))
  ) THEN 'blob_missing'
END AS canvas_reason;

CREATE VIEW sync_plan_image_dependencies AS
SELECT CASE
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    CROSS JOIN sync_plan_entities a ON a.entity_type = 'asset' AND a.entity_id = p.entity_id
    WHERE p.entity_type = 'asset' AND json_extract(a.payload_json, '$.sha256') IS NOT NULL AND (
      json_extract(p.payload_json, '$.sha256') IS NOT json_extract(a.payload_json, '$.sha256') OR
      json_extract(p.payload_json, '$.sourceKey') IS NOT json_extract(a.payload_json, '$.sourceKey') OR
      json_extract(p.payload_json, '$.kind') IS NOT json_extract(a.payload_json, '$.kind') OR
      json_extract(p.payload_json, '$.mimeType') IS NOT json_extract(a.payload_json, '$.mimeType') OR
      json_extract(p.payload_json, '$.bytes') IS NOT json_extract(a.payload_json, '$.bytes') OR
      json_extract(p.payload_json, '$.width') IS NOT json_extract(a.payload_json, '$.width') OR
      json_extract(p.payload_json, '$.height') IS NOT json_extract(a.payload_json, '$.height'))
      AND EXISTS (
        SELECT 1 FROM sync_plan_entities r
        WHERE r.entity_type IN ('image_project', 'image_render') AND (
          json_extract(r.payload_json, '$.baseAssetId') = p.entity_id OR
          json_extract(r.payload_json, '$.outputAssetId') = p.entity_id OR
          EXISTS (SELECT 1 FROM json_each(r.payload_json, '$.assetIds') ref WHERE ref.value = p.entity_id)
        )
      )
  ) THEN 'image_asset_immutable'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    CROSS JOIN sync_plan_entities e USING (entity_type, entity_id)
    WHERE p.entity_type = 'image_render' AND (p.deleted_at IS NOT NULL OR p.payload_json <> e.payload_json)
  ) THEN 'image_render_immutable'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p JOIN json_each(p.payload_json, '$.assetIds') ref
    WHERE p.entity_type IN ('image_project', 'image_render') AND p.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM sync_plan_proposed a WHERE a.entity_type = 'asset' AND a.entity_id = ref.value
          AND json_extract(a.payload_json, '$.sha256') IS NOT NULL
          AND json_extract(a.payload_json, '$.width') > 0 AND json_extract(a.payload_json, '$.height') > 0
      )
  ) OR EXISTS (
    SELECT 1 FROM sync_plan_pending p
    WHERE p.entity_type = 'image_project' AND p.deleted_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM sync_plan_proposed a WHERE a.entity_type = 'asset'
        AND a.entity_id = json_extract(p.payload_json, '$.baseAssetId')
        AND json_extract(a.payload_json, '$.sha256') IS NOT NULL
        AND json_extract(a.payload_json, '$.width') > 0 AND json_extract(a.payload_json, '$.height') > 0
    )
  ) OR EXISTS (
    SELECT 1 FROM sync_plan_pending p
    WHERE p.entity_type = 'image_render' AND NOT EXISTS (
      SELECT 1 FROM sync_plan_proposed a WHERE a.entity_type = 'asset'
        AND a.entity_id = json_extract(p.payload_json, '$.outputAssetId')
    )
  ) THEN 'asset_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    WHERE p.entity_type = 'image_render' AND NOT EXISTS (
      SELECT 1 FROM sync_plan_proposed project WHERE project.entity_type = 'image_project'
        AND project.entity_id = json_extract(p.payload_json, '$.projectId')
    )
  ) THEN 'image_project_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p JOIN json_each(p.payload_json, '$.scene.layers') layer
    JOIN sync_plan_proposed a ON a.entity_type = 'asset' AND a.entity_id = json_extract(layer.value, '$.assetId')
    WHERE p.entity_type IN ('image_project', 'image_render') AND p.deleted_at IS NULL AND (
      json_extract(layer.value, '$.crop.x') > json_extract(a.payload_json, '$.width') OR
      json_extract(layer.value, '$.crop.width') > json_extract(a.payload_json, '$.width') OR
      json_extract(layer.value, '$.crop.y') > json_extract(a.payload_json, '$.height') OR
      json_extract(layer.value, '$.crop.height') > json_extract(a.payload_json, '$.height') OR
      json_extract(layer.value, '$.crop.x') + json_extract(layer.value, '$.crop.width') > json_extract(a.payload_json, '$.width') + 0.001 OR
      json_extract(layer.value, '$.crop.y') + json_extract(layer.value, '$.crop.height') > json_extract(a.payload_json, '$.height') + 0.001)
  ) THEN 'invalid_image_crop'
  WHEN EXISTS (
    SELECT 1 FROM sync_plan_pending p
    JOIN sync_plan_proposed a ON a.entity_type = 'asset' AND a.entity_id = json_extract(p.payload_json, '$.outputAssetId')
    WHERE p.entity_type = 'image_render' AND (
      json_extract(a.payload_json, '$.sourceKey') IS NOT ('image-render:' || p.entity_id) OR
      json_extract(a.payload_json, '$.kind') IS NOT 'original' OR
      json_extract(a.payload_json, '$.width') IS NOT
        (json_extract(p.payload_json, '$.scene.artboard.width') * json_extract(p.payload_json, '$.exportOptions.scale')) OR
      json_extract(a.payload_json, '$.height') IS NOT
        (json_extract(p.payload_json, '$.scene.artboard.height') * json_extract(p.payload_json, '$.exportOptions.scale')) OR
      json_extract(a.payload_json, '$.mimeType') IS NOT ('image/' || json_extract(p.payload_json, '$.exportOptions.format')) OR
      json_extract(a.payload_json, '$.sha256') IS NULL
    )
  ) THEN 'image_render_output_mismatch'
END AS image_reason;

CREATE VIEW sync_plan_image_gc_dependencies AS
 WITH RECURSIVE refs(id) AS (
  SELECT ref.value FROM sync_plan_pending p,json_each(p.payload_json,'$.assetIds') ref
   WHERE p.entity_type IN ('entry','collection_node','image_project') AND p.deleted_at IS NULL
  UNION SELECT p.payload_json->>'$.coverAssetId' FROM sync_plan_pending p WHERE p.entity_type='entry' AND p.deleted_at IS NULL
  UNION SELECT p.payload_json->>'$.assetId' FROM sync_plan_pending p WHERE p.entity_type='collection_node' AND p.deleted_at IS NULL
  UNION SELECT p.payload_json->>'$.baseAssetId' FROM sync_plan_pending p WHERE p.entity_type='image_project' AND p.deleted_at IS NULL
  UNION SELECT p.entity_id FROM sync_plan_pending p WHERE p.entity_type='asset' AND p.payload_json->>'$.retainOnExit'=1
 ), roots(id) AS (
  SELECT id FROM refs
  UNION SELECT ref.value FROM roots u CROSS JOIN sync_plan_pending r
   ON r.entity_type='image_render' AND json_extract(r.payload_json,'$.outputAssetId')=u.id,
   json_each(r.payload_json,'$.assetIds') ref
  UNION SELECT ref.value FROM roots u CROSS JOIN sync_plan_entities r
   ON r.entity_type='image_render' AND json_extract(r.payload_json,'$.outputAssetId')=u.id,
   json_each(r.payload_json,'$.assetIds') ref
   WHERE NOT EXISTS(SELECT 1 FROM sync_plan_pending p WHERE p.entity_type=r.entity_type AND p.entity_id=r.entity_id)
 ), assets(id,sha256) AS (
  SELECT a.entity_id,a.payload_json->>'$.sha256' FROM roots u CROSS JOIN sync_plan_pending a
   ON a.entity_type='asset' AND a.entity_id=u.id
  UNION ALL SELECT a.entity_id,a.payload_json->>'$.sha256' FROM roots u CROSS JOIN sync_plan_entities a
   ON a.entity_type='asset' AND a.entity_id=u.id
   WHERE NOT EXISTS(SELECT 1 FROM sync_plan_pending p WHERE p.entity_type=a.entity_type AND p.entity_id=a.entity_id)
 )
 SELECT CASE WHEN EXISTS(SELECT 1 FROM assets a CROSS JOIN sync_plan_copies c ON c.source_sha256=a.sha256
 WHERE c.state NOT IN ('live','waiting') AND ((c.backend='private' AND EXISTS(
  SELECT 1 FROM sync_plan_heads h WHERE h.copy_id=c.id)) OR (c.backend='s3' AND NOT EXISTS(
  SELECT 1 FROM sync_plan_jobs j WHERE j.copy_id=c.id AND j.restored_copy_id IS NOT NULL))))
 THEN 'gc_restore_required' END AS gc_reason;

CREATE VIEW sync_plan_render_assets AS
 SELECT r.entity_id AS render_id,r.payload_json->>'$.projectId' AS project_id,
 r.payload_json->>'$.outputAssetId' AS asset_id,r.payload_json->>'$.createdAt' AS created_at,
 r.payload_json->'$.assetIds' AS inputs_json,CAST(a.payload_json->>'$.sha256' AS TEXT) AS sha256
 FROM sync_plan_entities r JOIN sync_plan_entities a
 ON a.entity_type='asset' AND a.entity_id=json_extract(r.payload_json,'$.outputAssetId')
 WHERE r.entity_type='image_render' AND a.payload_json->>'$.sourceKey'='image-render:'||r.entity_id;

CREATE VIEW sync_plan_live_hashes AS
 WITH RECURSIVE renders AS MATERIALIZED (
  SELECT r.*,row_number() OVER(PARTITION BY project_id ORDER BY created_at DESC,render_id DESC) AS rank
  FROM sync_plan_render_assets r
 ), anchors(id) AS (
  SELECT a.entity_id FROM sync_plan_entities a WHERE a.entity_type='asset' AND (
   COALESCE(a.payload_json->>'$.retainOnExit',0)=1
   OR EXISTS(SELECT 1 FROM sync_plan_protections pin WHERE pin.sha256=a.payload_json->>'$.sha256')
   OR EXISTS(SELECT 1 FROM sync_plan_copies c WHERE c.source_sha256=a.payload_json->>'$.sha256' AND c.state IN ('uploading','restoring'))
   OR a.entity_id NOT IN(SELECT asset_id FROM renders))
  UNION SELECT asset_id FROM renders WHERE rank<=5
   OR created_at>(SELECT evaluated_at FROM sync_plan_graph_state)-2592000000
  UNION SELECT ref.value FROM sync_plan_entities e,json_each(e.payload_json,'$.assetIds') ref
   WHERE e.entity_type IN ('entry','collection_node','image_project')
  UNION SELECT e.payload_json->>'$.coverAssetId' FROM sync_plan_entities e WHERE e.entity_type='entry'
  UNION SELECT e.payload_json->>'$.assetId' FROM sync_plan_entities e WHERE e.entity_type='collection_node'
 ), roots(id) AS (
  SELECT id FROM anchors
  UNION SELECT e.payload_json->>'$.baseAssetId' FROM sync_plan_entities e WHERE e.entity_type='image_project'
  UNION SELECT ref.value FROM renders r JOIN roots u ON u.id=r.asset_id,json_each(r.inputs_json) ref
  UNION SELECT ref.value FROM roots u CROSS JOIN sync_plan_entities b
   ON b.entity_type='asset' AND b.entity_id=u.id
   JOIN renders r ON r.sha256=CAST(b.payload_json->>'$.sha256' AS TEXT),json_each(r.inputs_json) ref
 )
 SELECT a.payload_json->>'$.sha256' AS sha256 FROM roots u JOIN sync_plan_entities a
 ON a.entity_type='asset' AND a.entity_id=u.id WHERE a.payload_json->>'$.sha256' IS NOT NULL
 UNION SELECT sha256 FROM sync_plan_protections
 UNION SELECT e.payload_json->>'$.contentBlobHash' FROM sync_plan_entities e WHERE e.payload_json->>'$.contentBlobHash' IS NOT NULL
 UNION SELECT source_sha256 FROM sync_plan_copies WHERE state IN ('uploading','restoring');

CREATE VIEW sync_plan_recovery_hashes AS
 WITH RECURSIVE renders AS MATERIALIZED (SELECT * FROM sync_plan_render_assets), origins(copy_id,sha256) AS (
  SELECT c.id,c.source_sha256 FROM sync_plan_copies c LEFT JOIN sync_plan_jobs j
   ON j.copy_id=c.id AND j.generation=c.generation
  WHERE c.managed=1 AND (c.state IN ('live','uploading','waiting','deleting','restoring','unknown')
   OR (c.state='retired' AND j.backup_verified=1 AND (j.state='restoring' OR j.expires_at>(SELECT evaluated_at FROM sync_plan_graph_state))))
 ), inputs(origin_copy_id,asset_id) AS (
  SELECT o.copy_id,a.entity_id FROM origins o CROSS JOIN sync_plan_entities a
   ON a.entity_type='asset' AND CAST(a.payload_json->>'$.sha256' AS TEXT)=o.sha256
  UNION SELECT i.origin_copy_id,ref.value FROM inputs i JOIN renders r
   ON r.asset_id=i.asset_id,json_each(r.inputs_json) ref
 )
 SELECT DISTINCT i.origin_copy_id,CAST(a.payload_json->>'$.sha256' AS TEXT) AS sha256
 FROM inputs i JOIN sync_plan_entities a ON a.entity_type='asset' AND a.entity_id=i.asset_id
 WHERE a.payload_json->>'$.sha256' IS NOT NULL;

INSERT INTO sync_plan_graph_state(id) VALUES(1);
CREATE TABLE sync_plan_meta(id INTEGER PRIMARY KEY CHECK(id=1),identity TEXT NOT NULL DEFAULT '',cursor INTEGER NOT NULL DEFAULT 0,ready INTEGER NOT NULL DEFAULT 0,revision INTEGER NOT NULL DEFAULT 0,local_revision INTEGER NOT NULL DEFAULT 0,cached_revision INTEGER NOT NULL DEFAULT -1,cached_local_revision INTEGER NOT NULL DEFAULT -1,cached_catalog TEXT,next_scan_at INTEGER NOT NULL DEFAULT 0,plan_json TEXT) STRICT;
INSERT INTO sync_plan_meta(id) VALUES(1);
ALTER TABLE sync_outbox ADD COLUMN planning_json TEXT;
CREATE TABLE sync_plan_inbox(cursor INTEGER PRIMARY KEY,group_id TEXT NOT NULL,group_size INTEGER NOT NULL,payload_json TEXT NOT NULL) STRICT;
ALTER TABLE sync_plan_meta ADD COLUMN cached_session_size INTEGER NOT NULL DEFAULT -1;
ALTER TABLE sync_plan_meta ADD COLUMN catalog TEXT;
CREATE TABLE sync_protection_outbox(sha256 TEXT NOT NULL,owner TEXT NOT NULL,instance_id TEXT NOT NULL,epoch TEXT NOT NULL,PRIMARY KEY(sha256,instance_id,epoch)) STRICT;
CREATE TABLE image_public_restore_outbox(job_id TEXT NOT NULL,copy_id TEXT NOT NULL,instance_id TEXT NOT NULL,epoch TEXT NOT NULL,PRIMARY KEY(job_id,copy_id)) STRICT;
CREATE TABLE sync_plan_bootstrap AS SELECT * FROM sync_plan_entities WHERE 0;
CREATE UNIQUE INDEX sync_plan_bootstrap_key ON sync_plan_bootstrap(entity_type,entity_id);
CREATE INDEX sync_plan_copy_hash ON sync_plan_copies(source_sha256,state);
CREATE INDEX sync_plan_asset_hash ON sync_plan_entities(CAST(payload_json->>'$.sha256' AS TEXT)) WHERE entity_type='asset';
CREATE INDEX sync_plan_category_name ON sync_plan_entities(json_extract(payload_json,'$.parentId'),json_extract(payload_json,'$.name') COLLATE NOCASE) WHERE entity_type='category' AND deleted_at IS NULL;
CREATE INDEX sync_plan_render_output ON sync_plan_entities(payload_json->>'$.outputAssetId') WHERE entity_type='image_render';
CREATE VIEW sync_plan_local_recovery_hashes AS
WITH RECURSIVE origins(origin,sha256) AS (
 SELECT 'local:'||id,sha256 FROM image_version_cleanup WHERE state IN ('waiting','copying','failed')
 OR (state='removed' AND backup_path IS NOT NULL AND expires_at>(SELECT evaluated_at FROM sync_plan_graph_state))
 UNION SELECT 'local-public:'||id,sha256 FROM image_public_copies WHERE state IN ('uploading','live','waiting','deleting','restoring')
 OR (state='removed' AND expires_at>(SELECT evaluated_at FROM sync_plan_graph_state))
), inputs(origin,source_hash,asset_id) AS (
 SELECT o.origin,o.sha256,a.id FROM origins o JOIN assets a ON a.sha256=o.sha256
 UNION SELECT i.origin,i.source_hash,ref.value FROM inputs i JOIN image_renders r ON r.output_asset_id=i.asset_id,json_each(r.asset_ids_json) ref
)
SELECT DISTINCT i.origin AS origin_copy_id,a.sha256 FROM inputs i JOIN assets a ON a.id=i.asset_id
WHERE a.sha256 IS NOT NULL AND a.sha256<>i.source_hash;
CREATE TRIGGER sync_plan_entity_insert AFTER INSERT ON sync_plan_entities WHEN image_plan_stamp(NEW.payload_json)<>'[]' BEGIN UPDATE sync_plan_meta SET revision=revision+1; END;
CREATE TRIGGER sync_plan_entity_update AFTER UPDATE ON sync_plan_entities WHEN image_plan_stamp(OLD.payload_json)<>image_plan_stamp(NEW.payload_json) BEGIN UPDATE sync_plan_meta SET revision=revision+1; END;
CREATE TRIGGER sync_plan_entity_delete AFTER DELETE ON sync_plan_entities WHEN image_plan_stamp(OLD.payload_json)<>'[]' BEGIN UPDATE sync_plan_meta SET revision=revision+1; END;
CREATE TRIGGER sync_plan_local_entries_insert AFTER INSERT ON entries WHEN image_reference_stamp(NEW.content_md)<>'[]' OR NEW.cover_asset_id IS NOT NULL BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_entries_update AFTER UPDATE ON entries WHEN image_reference_stamp(OLD.content_md)<>image_reference_stamp(NEW.content_md) OR OLD.cover_asset_id IS NOT NEW.cover_asset_id BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_entries_delete AFTER DELETE ON entries WHEN image_reference_stamp(OLD.content_md)<>'[]' OR OLD.cover_asset_id IS NOT NULL BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_entry_assets_insert AFTER INSERT ON entry_assets BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_entry_assets_update AFTER UPDATE ON entry_assets BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_entry_assets_delete AFTER DELETE ON entry_assets BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_entry_revisions_insert AFTER INSERT ON entry_revisions WHEN image_reference_stamp(NEW.content_md)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_entry_revisions_update AFTER UPDATE ON entry_revisions WHEN image_reference_stamp(OLD.content_md)<>image_reference_stamp(NEW.content_md) BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_entry_revisions_delete AFTER DELETE ON entry_revisions WHEN image_reference_stamp(OLD.content_md)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_editor_recovery_insert AFTER INSERT ON editor_recovery WHEN image_plan_stamp(NEW.fields_json)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_editor_recovery_update AFTER UPDATE ON editor_recovery WHEN image_plan_stamp(OLD.fields_json)<>image_plan_stamp(NEW.fields_json) BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_editor_recovery_delete AFTER DELETE ON editor_recovery WHEN image_plan_stamp(OLD.fields_json)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_collection_nodes_insert AFTER INSERT ON collection_nodes BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_collection_nodes_update AFTER UPDATE ON collection_nodes BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_collection_nodes_delete AFTER DELETE ON collection_nodes BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_projects_insert AFTER INSERT ON image_projects BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_projects_update AFTER UPDATE ON image_projects BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_projects_delete AFTER DELETE ON image_projects BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_project_assets_insert AFTER INSERT ON image_project_assets BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_project_assets_update AFTER UPDATE ON image_project_assets BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_project_assets_delete AFTER DELETE ON image_project_assets BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_renders_insert AFTER INSERT ON image_renders BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_renders_update AFTER UPDATE ON image_renders BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_renders_delete AFTER DELETE ON image_renders BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_render_staging_insert AFTER INSERT ON image_render_staging BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_render_staging_update AFTER UPDATE ON image_render_staging BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_render_staging_delete AFTER DELETE ON image_render_staging BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_assets_insert AFTER INSERT ON assets BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_assets_update AFTER UPDATE ON assets BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_assets_delete AFTER DELETE ON assets BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_asset_urls_insert AFTER INSERT ON asset_urls BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_asset_urls_update AFTER UPDATE ON asset_urls BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_asset_urls_delete AFTER DELETE ON asset_urls BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_asset_locations_insert AFTER INSERT ON asset_locations BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_asset_locations_update AFTER UPDATE ON asset_locations BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_asset_locations_delete AFTER DELETE ON asset_locations BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_asset_public_protection_insert AFTER INSERT ON asset_public_protection BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_asset_public_protection_update AFTER UPDATE ON asset_public_protection BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_asset_public_protection_delete AFTER DELETE ON asset_public_protection BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_version_protection_insert AFTER INSERT ON image_version_protection BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_version_protection_update AFTER UPDATE ON image_version_protection BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_version_protection_delete AFTER DELETE ON image_version_protection BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_version_cleanup_insert AFTER INSERT ON image_version_cleanup BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_version_cleanup_update AFTER UPDATE ON image_version_cleanup BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_version_cleanup_delete AFTER DELETE ON image_version_cleanup BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_public_copies_insert AFTER INSERT ON image_public_copies BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_public_copies_update AFTER UPDATE ON image_public_copies BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_public_copies_delete AFTER DELETE ON image_public_copies BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_public_registration_insert AFTER INSERT ON image_public_registration BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_public_registration_update AFTER UPDATE ON image_public_registration BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_image_public_registration_delete AFTER DELETE ON image_public_registration BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_backup_asset_references_insert AFTER INSERT ON backup_asset_references BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_backup_asset_references_update AFTER UPDATE ON backup_asset_references BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_backup_asset_references_delete AFTER DELETE ON backup_asset_references BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_jobs_insert AFTER INSERT ON jobs WHEN (NEW.kind='upload' AND NEW.sha256 IS NOT NULL AND NEW.status IN ('queued','running','retrying')) BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_jobs_update AFTER UPDATE ON jobs WHEN ((OLD.kind='upload' AND OLD.sha256 IS NOT NULL AND OLD.status IN ('queued','running','retrying')) OR (NEW.kind='upload' AND NEW.sha256 IS NOT NULL AND NEW.status IN ('queued','running','retrying'))) AND (OLD.kind IS NOT NEW.kind OR OLD.sha256 IS NOT NEW.sha256 OR OLD.status IS NOT NEW.status) BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_jobs_delete AFTER DELETE ON jobs WHEN (OLD.kind='upload' AND OLD.sha256 IS NOT NULL AND OLD.status IN ('queued','running','retrying')) BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_inbox_insert AFTER INSERT ON sync_inbox WHEN image_plan_stamp(NEW.payload_json)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_inbox_update AFTER UPDATE ON sync_inbox WHEN image_plan_stamp(OLD.payload_json)<>image_plan_stamp(NEW.payload_json) BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_inbox_delete AFTER DELETE ON sync_inbox WHEN image_plan_stamp(OLD.payload_json)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_bootstrap_insert AFTER INSERT ON sync_bootstrap WHEN image_plan_stamp(NEW.payload_json)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_bootstrap_update AFTER UPDATE ON sync_bootstrap WHEN image_plan_stamp(OLD.payload_json)<>image_plan_stamp(NEW.payload_json) BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_bootstrap_delete AFTER DELETE ON sync_bootstrap WHEN image_plan_stamp(OLD.payload_json)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_outbox_insert AFTER INSERT ON sync_outbox WHEN image_plan_stamp(NEW.operation_json)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_outbox_update AFTER UPDATE ON sync_outbox WHEN image_plan_stamp(OLD.operation_json)<>image_plan_stamp(NEW.operation_json) BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_outbox_delete AFTER DELETE ON sync_outbox WHEN image_plan_stamp(OLD.operation_json)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_issues_insert AFTER INSERT ON sync_issues WHEN image_plan_stamp(NEW.remote_json)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_issues_update AFTER UPDATE ON sync_issues WHEN image_plan_stamp(OLD.remote_json)<>image_plan_stamp(NEW.remote_json) BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_sync_issues_delete AFTER DELETE ON sync_issues WHEN image_plan_stamp(OLD.remote_json)<>'[]' BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;

-- Unknown or newly configured backup history participates in local retention.
CREATE TRIGGER sync_plan_local_backup_asset_manifests_insert AFTER INSERT ON backup_asset_manifests BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_backup_asset_manifests_update AFTER UPDATE ON backup_asset_manifests BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_backup_asset_manifests_delete AFTER DELETE ON backup_asset_manifests BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_backup_records_insert AFTER INSERT ON backup_records BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_backup_records_update AFTER UPDATE ON backup_records BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_backup_records_delete AFTER DELETE ON backup_records BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_backup_settings_insert AFTER INSERT ON app_settings WHEN (NEW.key IN ('backup_target','workspace_id') OR NEW.key GLOB 'asset-backup-state:*') BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_backup_settings_update AFTER UPDATE ON app_settings WHEN ((OLD.key IN ('backup_target','workspace_id') OR OLD.key GLOB 'asset-backup-state:*') OR (NEW.key IN ('backup_target','workspace_id') OR NEW.key GLOB 'asset-backup-state:*')) AND (OLD.key IS NOT NEW.key OR OLD.value IS NOT NEW.value) BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
CREATE TRIGGER sync_plan_local_backup_settings_delete AFTER DELETE ON app_settings WHEN (OLD.key IN ('backup_target','workspace_id') OR OLD.key GLOB 'asset-backup-state:*') BEGIN UPDATE sync_plan_meta SET local_revision=local_revision+1; END;
