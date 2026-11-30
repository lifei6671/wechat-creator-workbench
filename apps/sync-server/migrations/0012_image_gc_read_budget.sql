CREATE INDEX sync_asset_sha256 ON sync_entities(CAST(payload_json->>'$.sha256' AS TEXT)) WHERE entity_type='asset';
CREATE INDEX image_gc_copy_state ON image_gc_copies(state,managed,id);

ALTER TABLE image_gc_state ADD COLUMN plan_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE image_gc_state ADD COLUMN planned_revision INTEGER NOT NULL DEFAULT -1;
ALTER TABLE image_gc_state ADD COLUMN planned_plan_revision INTEGER NOT NULL DEFAULT -1;
ALTER TABLE image_gc_state ADD COLUMN planned_cursor INTEGER NOT NULL DEFAULT -1;
ALTER TABLE image_gc_state ADD COLUMN evaluated_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE image_gc_state ADD COLUMN next_plan_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE image_gc_state ADD COLUMN feed_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE image_gc_state ADD COLUMN round_id TEXT;

CREATE TRIGGER image_gc_plan_entity_insert AFTER INSERT ON sync_entities BEGIN
 UPDATE image_gc_state SET plan_revision=plan_revision+1;
END;
CREATE TRIGGER image_gc_plan_entity_delete AFTER DELETE ON sync_entities BEGIN
 UPDATE image_gc_state SET plan_revision=plan_revision+1;
END;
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
 OR OLD.payload_json->'$.contentBlobHash' IS NOT NEW.payload_json->'$.contentBlobHash' BEGIN
 UPDATE image_gc_state SET plan_revision=plan_revision+1;
END;
CREATE TRIGGER image_gc_plan_epoch AFTER UPDATE OF epoch ON sync_identity WHEN OLD.epoch IS NOT NEW.epoch BEGIN
 UPDATE image_gc_state SET plan_revision=plan_revision+1;
END;
CREATE TRIGGER image_gc_plan_revoke AFTER UPDATE OF revoked_at ON sync_devices WHEN OLD.revoked_at IS NOT NEW.revoked_at BEGIN
 UPDATE image_gc_state SET plan_revision=plan_revision+1;
END;
CREATE TRIGGER image_gc_plan_copy_insert AFTER INSERT ON image_gc_copies BEGIN
 UPDATE image_gc_state SET plan_revision=plan_revision+1;
END;
CREATE TRIGGER image_gc_plan_protection_insert AFTER INSERT ON image_gc_protections BEGIN
 UPDATE image_gc_state SET plan_revision=plan_revision+1;
END;

CREATE TABLE image_gc_checkpoint_roots (
 sha256 TEXT NOT NULL, device_id TEXT NOT NULL REFERENCES image_gc_checkpoints(device_id) ON DELETE CASCADE,
 PRIMARY KEY(sha256,device_id)
) STRICT;
CREATE INDEX image_gc_roots_device ON image_gc_checkpoint_roots(device_id,sha256);
INSERT INTO image_gc_checkpoint_roots SELECT root.value,p.device_id FROM image_gc_checkpoints p,json_each(p.roots_json) root;
CREATE VIEW image_gc_active_checkpoint_roots AS
 SELECT p.sha256 FROM image_gc_checkpoint_roots p JOIN sync_devices d ON d.id=p.device_id WHERE d.revoked_at IS NULL;

-- Ranking is needed for retention, not for indexed render/asset lookups.
DROP VIEW image_gc_live_hashes;
DROP VIEW image_gc_render_assets;
CREATE VIEW image_gc_render_assets AS
 SELECT r.entity_id AS render_id,r.payload_json->>'$.projectId' AS project_id,
 r.payload_json->>'$.outputAssetId' AS asset_id,r.payload_json->>'$.createdAt' AS created_at,
 r.payload_json->'$.assetIds' AS inputs_json,CAST(a.payload_json->>'$.sha256' AS TEXT) AS sha256
 FROM sync_entities r JOIN sync_entities a
 ON a.entity_type='asset' AND a.entity_id=json_extract(r.payload_json,'$.outputAssetId')
 WHERE r.entity_type='image_render' AND a.payload_json->>'$.sourceKey'='image-render:'||r.entity_id;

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
  UNION SELECT a.entity_id FROM sync_entities a JOIN sync_entities b
   ON a.entity_type='asset' AND b.entity_type='asset' AND CAST(a.payload_json->>'$.sha256' AS TEXT)=CAST(b.payload_json->>'$.sha256' AS TEXT)
   JOIN roots u ON u.id=b.entity_id
 )
 SELECT a.payload_json->>'$.sha256' AS sha256 FROM roots u JOIN sync_entities a
 ON a.entity_type='asset' AND a.entity_id=u.id WHERE a.payload_json->>'$.sha256' IS NOT NULL
 UNION SELECT sha256 FROM image_gc_protections
 UNION SELECT e.payload_json->>'$.contentBlobHash' FROM sync_entities e WHERE e.payload_json->>'$.contentBlobHash' IS NOT NULL
 UNION SELECT source_sha256 FROM image_gc_copies WHERE state IN ('uploading','restoring');

CREATE TRIGGER image_gc_copy_update AFTER UPDATE ON image_gc_copies
 WHEN OLD.state IS NOT NEW.state OR OLD.managed IS NOT NEW.managed OR OLD.source_sha256 IS NOT NEW.source_sha256
  OR OLD.created_epoch IS NOT NEW.created_epoch OR OLD.due_at IS NOT NEW.due_at BEGIN
 UPDATE image_gc_state SET plan_revision=plan_revision+1,feed_revision=feed_revision+1;
END;
CREATE TRIGGER image_gc_copy_delete AFTER DELETE ON image_gc_copies BEGIN
 UPDATE image_gc_state SET plan_revision=plan_revision+1,feed_revision=feed_revision+1;
END;
CREATE TRIGGER image_gc_checkpoint_insert AFTER INSERT ON image_gc_checkpoints BEGIN
 INSERT INTO image_gc_checkpoint_roots SELECT value,NEW.device_id FROM json_each(NEW.roots_json);
 UPDATE image_gc_state SET plan_revision=plan_revision+1 WHERE EXISTS(
  SELECT 1 FROM image_gc_copies c CROSS JOIN image_gc_checkpoint_roots p
  WHERE c.state='waiting' AND c.managed=1 AND p.sha256=c.source_sha256 AND p.device_id=NEW.device_id);
END;
CREATE TRIGGER image_gc_checkpoint_roots AFTER UPDATE OF roots_json ON image_gc_checkpoints
 WHEN OLD.roots_json IS NOT NEW.roots_json BEGIN
 DELETE FROM image_gc_checkpoint_roots WHERE device_id=NEW.device_id AND sha256 NOT IN(SELECT value FROM json_each(NEW.roots_json));
 INSERT INTO image_gc_checkpoint_roots SELECT value,NEW.device_id FROM json_each(NEW.roots_json) root
 WHERE NOT EXISTS(SELECT 1 FROM image_gc_checkpoint_roots p WHERE p.sha256=root.value AND p.device_id=NEW.device_id);
 -- Added roots can cancel waiting copies; removed roots can release live copies.
 UPDATE image_gc_state SET plan_revision=plan_revision+1 WHERE EXISTS(
  SELECT 1 FROM image_gc_copies c CROSS JOIN image_gc_checkpoint_roots p
  WHERE c.state='waiting' AND c.managed=1 AND p.sha256=c.source_sha256 AND p.device_id=NEW.device_id)
 OR EXISTS(SELECT 1 FROM json_each(OLD.roots_json) root
  WHERE root.value NOT IN(SELECT value FROM json_each(NEW.roots_json))
  AND EXISTS(SELECT 1 FROM image_gc_copies c WHERE c.source_sha256=root.value AND c.state='live' AND c.managed=1));
END;
CREATE TRIGGER image_gc_checkpoint_delete AFTER DELETE ON image_gc_checkpoints BEGIN
 UPDATE image_gc_state SET plan_revision=plan_revision+1;
END;
CREATE TRIGGER image_gc_protection_delete AFTER DELETE ON image_gc_protections BEGIN
 UPDATE image_gc_state SET revision=revision+1,plan_revision=plan_revision+1;
END;
CREATE TRIGGER image_gc_protection_update AFTER UPDATE ON image_gc_protections BEGIN
 UPDATE image_gc_state SET revision=revision+1,plan_revision=plan_revision+1;
END;

CREATE TRIGGER image_gc_head_insert AFTER INSERT ON image_gc_private_heads BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
END;
CREATE TRIGGER image_gc_head_update AFTER UPDATE ON image_gc_private_heads WHEN OLD.copy_id IS NOT NEW.copy_id BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
END;
CREATE TRIGGER image_gc_head_delete AFTER DELETE ON image_gc_private_heads BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
END;
CREATE TRIGGER image_gc_location_insert AFTER INSERT ON image_gc_public_locations BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
END;
CREATE TRIGGER image_gc_location_update AFTER UPDATE ON image_gc_public_locations
 WHEN OLD.public_url IS NOT NEW.public_url OR OLD.object_version IS NOT NEW.object_version BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
END;
CREATE TRIGGER image_gc_location_delete AFTER DELETE ON image_gc_public_locations BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
END;
CREATE TRIGGER image_gc_job_insert AFTER INSERT ON image_gc_jobs BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
END;
CREATE TRIGGER image_gc_job_update AFTER UPDATE ON image_gc_jobs BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
END;
CREATE TRIGGER image_gc_job_delete AFTER DELETE ON image_gc_jobs BEGIN
 UPDATE image_gc_state SET feed_revision=feed_revision+1;
END;
