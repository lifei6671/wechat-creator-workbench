-- Cache the planned live set without writing one database row per retained image.
ALTER TABLE image_gc_state ADD COLUMN live_hashes_json TEXT;
ALTER TABLE image_gc_state ADD COLUMN live_hashes_stamp TEXT;
ALTER TABLE image_gc_state ADD COLUMN recovery_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE image_gc_state ADD COLUMN checkpoint_revision INTEGER NOT NULL DEFAULT 0;
CREATE TABLE image_gc_expiry_checks (
 job_id TEXT PRIMARY KEY REFERENCES image_gc_jobs(id) ON DELETE CASCADE,
 plan_revision INTEGER NOT NULL, recovery_revision INTEGER NOT NULL, checkpoint_revision INTEGER NOT NULL, evaluated_at INTEGER NOT NULL,
 valid_until INTEGER NOT NULL, unreferenced INTEGER NOT NULL CHECK(unreferenced IN (0,1))
) STRICT;
CREATE INDEX image_gc_job_expiry ON image_gc_jobs(expires_at);

CREATE TABLE image_gc_feed_changes (
 entity_kind TEXT NOT NULL CHECK(entity_kind IN ('copy','job')), entity_id TEXT NOT NULL,
 revision INTEGER NOT NULL, deleted INTEGER NOT NULL CHECK(deleted IN (0,1)),
 PRIMARY KEY(entity_kind,entity_id)
) STRICT;
CREATE INDEX image_gc_feed_revision ON image_gc_feed_changes(entity_kind,revision,entity_id);
INSERT INTO image_gc_feed_changes SELECT 'copy',c.id,g.feed_revision,0 FROM image_gc_copies c CROSS JOIN image_gc_state g;
INSERT INTO image_gc_feed_changes SELECT 'job',j.id,g.feed_revision,0 FROM image_gc_jobs j CROSS JOIN image_gc_state g;


-- Terminal transitions change the feed, but do not change live references or candidates.
DROP TRIGGER image_gc_copy_update;
CREATE TRIGGER image_gc_copy_update AFTER UPDATE ON image_gc_copies
 WHEN OLD.state IS NOT NEW.state OR OLD.managed IS NOT NEW.managed OR OLD.source_sha256 IS NOT NEW.source_sha256
 OR OLD.created_epoch IS NOT NEW.created_epoch OR OLD.due_at IS NOT NEW.due_at BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1,plan_revision=plan_revision+CASE WHEN
  OLD.managed IS NOT NEW.managed OR OLD.source_sha256 IS NOT NEW.source_sha256
  OR OLD.created_epoch IS NOT NEW.created_epoch OR OLD.due_at IS NOT NEW.due_at
  OR OLD.state IN ('live','waiting','uploading','restoring') OR NEW.state IN ('live','waiting','uploading','restoring')
  THEN 1 ELSE 0 END;
 UPDATE image_gc_state SET recovery_revision=recovery_revision+1 WHERE (OLD.managed=1 AND (OLD.state IN ('live','uploading','waiting','deleting','restoring','unknown') OR (OLD.state='retired' AND EXISTS(SELECT 1 FROM image_gc_jobs j WHERE j.copy_id=OLD.id AND j.generation=OLD.generation AND j.backup_verified=1 AND (j.state='restoring' OR j.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)))))) IS NOT (NEW.managed=1 AND (NEW.state IN ('live','uploading','waiting','deleting','restoring','unknown') OR (NEW.state='retired' AND EXISTS(SELECT 1 FROM image_gc_jobs j WHERE j.copy_id=NEW.id AND j.generation=NEW.generation AND j.backup_verified=1 AND (j.state='restoring' OR j.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER))))));
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT NEW.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;

DROP TRIGGER image_gc_job_update;
CREATE TRIGGER image_gc_job_update AFTER UPDATE ON image_gc_jobs
 WHEN OLD.copy_id IS NOT NEW.copy_id OR OLD.state IS NOT NEW.state
 OR OLD.expires_at IS NOT NEW.expires_at OR OLD.error IS NOT NEW.error
 OR OLD.restored_copy_id IS NOT NEW.restored_copy_id OR OLD.backup_verified IS NOT NEW.backup_verified
 OR OLD.removed_at IS NOT NEW.removed_at BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'job',changed.id,g.feed_revision,0 FROM (SELECT NEW.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
 UPDATE image_gc_state SET recovery_revision=recovery_revision+1 WHERE (OLD.backup_verified=1 AND (OLD.state='restoring' OR OLD.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)) AND EXISTS(SELECT 1 FROM image_gc_copies c WHERE c.id=OLD.copy_id AND c.managed=1 AND c.state='retired')) IS NOT (NEW.backup_verified=1 AND (NEW.state='restoring' OR NEW.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)) AND EXISTS(SELECT 1 FROM image_gc_copies c WHERE c.id=NEW.copy_id AND c.managed=1 AND c.state='retired'))
 OR OLD.expires_at IS NOT NEW.expires_at;
END;

DROP VIEW image_gc_recovery_hashes;
CREATE VIEW image_gc_recovery_hashes AS
 WITH RECURSIVE renders AS MATERIALIZED (SELECT * FROM image_gc_render_assets), origins(copy_id,sha256) AS (
  SELECT c.id,c.source_sha256 FROM image_gc_copies c LEFT JOIN image_gc_jobs j
   ON j.copy_id=c.id AND j.generation=c.generation
  WHERE c.managed=1 AND (c.state IN ('live','uploading','waiting','deleting','restoring','unknown')
   OR (c.state='retired' AND j.backup_verified=1 AND (j.state='restoring' OR j.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER))))
 ), inputs(origin_copy_id,asset_id) AS (
  SELECT o.copy_id,a.entity_id FROM origins o CROSS JOIN sync_entities a
   ON a.entity_type='asset' AND CAST(a.payload_json->>'$.sha256' AS TEXT)=o.sha256
  UNION SELECT i.origin_copy_id,ref.value FROM inputs i JOIN renders r
   ON r.asset_id=i.asset_id,json_each(r.inputs_json) ref
 )
 SELECT DISTINCT i.origin_copy_id,CAST(a.payload_json->>'$.sha256' AS TEXT) AS sha256
 FROM inputs i JOIN sync_entities a ON a.entity_type='asset' AND a.entity_id=i.asset_id
 WHERE a.payload_json->>'$.sha256' IS NOT NULL;

DROP VIEW sync_image_dependencies;
CREATE VIEW sync_image_dependencies AS
SELECT CASE
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p
    CROSS JOIN sync_entities a ON a.entity_type = 'asset' AND a.entity_id = p.entity_id
    WHERE p.entity_type = 'asset' AND json_extract(a.payload_json, '$.sha256') IS NOT NULL AND (
      json_extract(p.payload_json, '$.sha256') IS NOT json_extract(a.payload_json, '$.sha256') OR
      json_extract(p.payload_json, '$.sourceKey') IS NOT json_extract(a.payload_json, '$.sourceKey') OR
      json_extract(p.payload_json, '$.kind') IS NOT json_extract(a.payload_json, '$.kind') OR
      json_extract(p.payload_json, '$.mimeType') IS NOT json_extract(a.payload_json, '$.mimeType') OR
      json_extract(p.payload_json, '$.bytes') IS NOT json_extract(a.payload_json, '$.bytes') OR
      json_extract(p.payload_json, '$.width') IS NOT json_extract(a.payload_json, '$.width') OR
      json_extract(p.payload_json, '$.height') IS NOT json_extract(a.payload_json, '$.height'))
      AND EXISTS (
        SELECT 1 FROM sync_entities r
        WHERE r.entity_type IN ('image_project', 'image_render') AND (
          json_extract(r.payload_json, '$.baseAssetId') = p.entity_id OR
          json_extract(r.payload_json, '$.outputAssetId') = p.entity_id OR
          EXISTS (SELECT 1 FROM json_each(r.payload_json, '$.assetIds') ref WHERE ref.value = p.entity_id)
        )
      )
  ) THEN 'image_asset_immutable'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p
    CROSS JOIN sync_entities e USING (entity_type, entity_id)
    WHERE p.entity_type = 'image_render' AND (p.deleted_at IS NOT NULL OR p.payload_json <> e.payload_json)
  ) THEN 'image_render_immutable'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p JOIN json_each(p.payload_json, '$.assetIds') ref
    WHERE p.entity_type IN ('image_project', 'image_render') AND p.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM sync_proposed a WHERE a.entity_type = 'asset' AND a.entity_id = ref.value
          AND json_extract(a.payload_json, '$.sha256') IS NOT NULL
          AND json_extract(a.payload_json, '$.width') > 0 AND json_extract(a.payload_json, '$.height') > 0
      )
  ) OR EXISTS (
    SELECT 1 FROM sync_pending p
    WHERE p.entity_type = 'image_project' AND p.deleted_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM sync_proposed a WHERE a.entity_type = 'asset'
        AND a.entity_id = json_extract(p.payload_json, '$.baseAssetId')
        AND json_extract(a.payload_json, '$.sha256') IS NOT NULL
        AND json_extract(a.payload_json, '$.width') > 0 AND json_extract(a.payload_json, '$.height') > 0
    )
  ) OR EXISTS (
    SELECT 1 FROM sync_pending p
    WHERE p.entity_type = 'image_render' AND NOT EXISTS (
      SELECT 1 FROM sync_proposed a WHERE a.entity_type = 'asset'
        AND a.entity_id = json_extract(p.payload_json, '$.outputAssetId')
    )
  ) THEN 'asset_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p
    WHERE p.entity_type = 'image_render' AND NOT EXISTS (
      SELECT 1 FROM sync_proposed project WHERE project.entity_type = 'image_project'
        AND project.entity_id = json_extract(p.payload_json, '$.projectId')
    )
  ) THEN 'image_project_missing'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p JOIN json_each(p.payload_json, '$.scene.layers') layer
    JOIN sync_proposed a ON a.entity_type = 'asset' AND a.entity_id = json_extract(layer.value, '$.assetId')
    WHERE p.entity_type IN ('image_project', 'image_render') AND p.deleted_at IS NULL AND (
      json_extract(layer.value, '$.crop.x') > json_extract(a.payload_json, '$.width') OR
      json_extract(layer.value, '$.crop.width') > json_extract(a.payload_json, '$.width') OR
      json_extract(layer.value, '$.crop.y') > json_extract(a.payload_json, '$.height') OR
      json_extract(layer.value, '$.crop.height') > json_extract(a.payload_json, '$.height') OR
      json_extract(layer.value, '$.crop.x') + json_extract(layer.value, '$.crop.width') > json_extract(a.payload_json, '$.width') + 0.001 OR
      json_extract(layer.value, '$.crop.y') + json_extract(layer.value, '$.crop.height') > json_extract(a.payload_json, '$.height') + 0.001)
  ) THEN 'invalid_image_crop'
  WHEN EXISTS (
    SELECT 1 FROM sync_pending p
    JOIN sync_proposed a ON a.entity_type = 'asset' AND a.entity_id = json_extract(p.payload_json, '$.outputAssetId')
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

-- Pending references drive indexed lookups, including renders in this atomic group.
DROP VIEW sync_image_gc_dependencies;
CREATE VIEW sync_image_gc_dependencies AS
 WITH RECURSIVE refs(id) AS (
  SELECT ref.value FROM sync_pending p,json_each(p.payload_json,'$.assetIds') ref
   WHERE p.entity_type IN ('entry','collection_node','image_project') AND p.deleted_at IS NULL
  UNION SELECT p.payload_json->>'$.coverAssetId' FROM sync_pending p WHERE p.entity_type='entry' AND p.deleted_at IS NULL
  UNION SELECT p.payload_json->>'$.assetId' FROM sync_pending p WHERE p.entity_type='collection_node' AND p.deleted_at IS NULL
  UNION SELECT p.payload_json->>'$.baseAssetId' FROM sync_pending p WHERE p.entity_type='image_project' AND p.deleted_at IS NULL
  UNION SELECT p.entity_id FROM sync_pending p WHERE p.entity_type='asset' AND p.payload_json->>'$.retainOnExit'=1
 ), roots(id) AS (
  SELECT id FROM refs
  UNION SELECT ref.value FROM roots u CROSS JOIN sync_pending r
   ON r.entity_type='image_render' AND json_extract(r.payload_json,'$.outputAssetId')=u.id,
   json_each(r.payload_json,'$.assetIds') ref
  UNION SELECT ref.value FROM roots u CROSS JOIN sync_entities r
   ON r.entity_type='image_render' AND json_extract(r.payload_json,'$.outputAssetId')=u.id,
   json_each(r.payload_json,'$.assetIds') ref
   WHERE NOT EXISTS(SELECT 1 FROM sync_pending p WHERE p.entity_type=r.entity_type AND p.entity_id=r.entity_id)
 ), assets(id,sha256) AS (
  SELECT a.entity_id,a.payload_json->>'$.sha256' FROM roots u CROSS JOIN sync_pending a
   ON a.entity_type='asset' AND a.entity_id=u.id
  UNION ALL SELECT a.entity_id,a.payload_json->>'$.sha256' FROM roots u CROSS JOIN sync_entities a
   ON a.entity_type='asset' AND a.entity_id=u.id
   WHERE NOT EXISTS(SELECT 1 FROM sync_pending p WHERE p.entity_type=a.entity_type AND p.entity_id=a.entity_id)
 )
 SELECT CASE WHEN EXISTS(SELECT 1 FROM assets a CROSS JOIN image_gc_copies c ON c.source_sha256=a.sha256
 WHERE c.state NOT IN ('live','waiting') AND ((c.backend='private' AND EXISTS(
  SELECT 1 FROM image_gc_private_heads h WHERE h.copy_id=c.id)) OR (c.backend='s3' AND NOT EXISTS(
  SELECT 1 FROM image_gc_jobs j WHERE j.copy_id=c.id AND j.restored_copy_id IS NOT NULL))))
 THEN 'gc_restore_required' END AS gc_reason;

-- Shared scratch state has the same lifetime as sync_pending: one atomic batch.
CREATE TABLE sync_pending_image_validation (
 id INTEGER PRIMARY KEY CHECK(id=1), image_reason TEXT, gc_reason TEXT
) STRICT;

CREATE TRIGGER image_gc_feed_copy_insert AFTER INSERT ON image_gc_copies  BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT NEW.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;

DROP TRIGGER image_gc_copy_delete;
CREATE TRIGGER image_gc_copy_delete AFTER DELETE ON image_gc_copies  BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1,plan_revision=plan_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,1 FROM (SELECT OLD.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;

DROP TRIGGER image_gc_head_insert;
CREATE TRIGGER image_gc_head_insert AFTER INSERT ON image_gc_private_heads  BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT NEW.copy_id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;

DROP TRIGGER image_gc_head_update;
CREATE TRIGGER image_gc_head_update AFTER UPDATE ON image_gc_private_heads WHEN OLD.copy_id IS NOT NEW.copy_id BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT OLD.copy_id AS id UNION SELECT NEW.copy_id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;

DROP TRIGGER image_gc_head_delete;
CREATE TRIGGER image_gc_head_delete AFTER DELETE ON image_gc_private_heads  BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT OLD.copy_id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;

DROP TRIGGER image_gc_location_insert;
CREATE TRIGGER image_gc_location_insert AFTER INSERT ON image_gc_public_locations  BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT NEW.copy_id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;

DROP TRIGGER image_gc_location_update;
CREATE TRIGGER image_gc_location_update AFTER UPDATE ON image_gc_public_locations WHEN OLD.public_url IS NOT NEW.public_url OR OLD.object_version IS NOT NEW.object_version OR OLD.copy_id IS NOT NEW.copy_id BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT OLD.copy_id AS id UNION SELECT NEW.copy_id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;

DROP TRIGGER image_gc_location_delete;
CREATE TRIGGER image_gc_location_delete AFTER DELETE ON image_gc_public_locations  BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT OLD.copy_id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;

DROP TRIGGER image_gc_job_insert;
CREATE TRIGGER image_gc_job_insert AFTER INSERT ON image_gc_jobs  BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'job',changed.id,g.feed_revision,0 FROM (SELECT NEW.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
 UPDATE image_gc_state SET recovery_revision=recovery_revision+1 WHERE (NEW.backup_verified=1 AND (NEW.state='restoring' OR NEW.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)) AND EXISTS(SELECT 1 FROM image_gc_copies c WHERE c.id=NEW.copy_id AND c.managed=1 AND c.state='retired'));
END;

DROP TRIGGER image_gc_job_delete;
CREATE TRIGGER image_gc_job_delete AFTER DELETE ON image_gc_jobs  BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'job',changed.id,g.feed_revision,1 FROM (SELECT OLD.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
 UPDATE image_gc_state SET recovery_revision=recovery_revision+1 WHERE (OLD.backup_verified=1 AND (OLD.state='restoring' OR OLD.expires_at>CAST(unixepoch('subsec')*1000 AS INTEGER)) AND EXISTS(SELECT 1 FROM image_gc_copies c WHERE c.id=OLD.copy_id AND c.managed=1 AND c.state='retired'));
END;

CREATE TRIGGER image_gc_expiry_checkpoint_insert AFTER INSERT ON image_gc_checkpoints
 WHEN json_array_length(NEW.roots_json)>0 BEGIN
 UPDATE image_gc_state SET checkpoint_revision=checkpoint_revision+1;
END;
CREATE TRIGGER image_gc_expiry_checkpoint_update AFTER UPDATE OF roots_json ON image_gc_checkpoints
 WHEN OLD.roots_json IS NOT NEW.roots_json BEGIN
 UPDATE image_gc_state SET checkpoint_revision=checkpoint_revision+1;
END;
CREATE TRIGGER image_gc_expiry_checkpoint_delete AFTER DELETE ON image_gc_checkpoints
 WHEN json_array_length(OLD.roots_json)>0 BEGIN
 UPDATE image_gc_state SET checkpoint_revision=checkpoint_revision+1;
END;

CREATE TRIGGER image_gc_expiry_hint_insert AFTER INSERT ON image_gc_expiry_checks
 WHEN NEW.unreferenced=0 BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'job',NEW.job_id,feed_revision,0 FROM image_gc_state WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=0;
END;

CREATE TRIGGER image_gc_expiry_hint_update AFTER UPDATE ON image_gc_expiry_checks
 WHEN NEW.unreferenced=0 BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'job',NEW.job_id,feed_revision,0 FROM image_gc_state WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=0;
END;
