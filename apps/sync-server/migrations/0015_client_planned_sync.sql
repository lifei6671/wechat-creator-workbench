-- Keep all persisted entity, object, protection and recovery records.
-- Business validation and dependency traversal execute on the client.
DROP TRIGGER image_gc_entity_insert;
DROP TRIGGER image_gc_entity_update;
DROP TRIGGER image_gc_entity_delete;
DROP TRIGGER image_gc_device_insert;
DROP TRIGGER image_gc_device_update;
DROP TRIGGER image_gc_protection_insert;
DROP TRIGGER image_gc_copy_insert;
DROP TRIGGER image_gc_publish_old;
DROP TRIGGER image_gc_publish_new;
DROP TRIGGER image_gc_publish_update;
DROP TRIGGER image_gc_plan_entity_insert;
DROP TRIGGER image_gc_plan_entity_delete;
DROP TRIGGER image_gc_plan_epoch;
DROP TRIGGER image_gc_plan_revoke;
DROP TRIGGER image_gc_plan_copy_insert;
DROP TRIGGER image_gc_plan_protection_insert;
DROP TRIGGER image_gc_checkpoint_insert;
DROP TRIGGER image_gc_checkpoint_roots;
DROP TRIGGER image_gc_checkpoint_delete;
DROP TRIGGER image_gc_protection_delete;
DROP TRIGGER image_gc_protection_update;
DROP TRIGGER image_gc_copy_update;
DROP TRIGGER image_gc_job_update;
DROP TRIGGER image_gc_feed_copy_insert;
DROP TRIGGER image_gc_copy_delete;
DROP TRIGGER image_gc_head_insert;
DROP TRIGGER image_gc_head_update;
DROP TRIGGER image_gc_head_delete;
DROP TRIGGER image_gc_location_insert;
DROP TRIGGER image_gc_location_update;
DROP TRIGGER image_gc_location_delete;
DROP TRIGGER image_gc_job_insert;
DROP TRIGGER image_gc_job_delete;
DROP TRIGGER image_gc_expiry_checkpoint_insert;
DROP TRIGGER image_gc_expiry_checkpoint_update;
DROP TRIGGER image_gc_expiry_checkpoint_delete;
DROP TRIGGER image_gc_expiry_hint_insert;
DROP TRIGGER image_gc_expiry_hint_update;
DROP TRIGGER image_gc_index_live_hashes;
DROP TRIGGER image_gc_plan_entity_update;
DROP VIEW sync_proposed;
DROP VIEW sync_article_dependencies;
DROP VIEW image_gc_render_assets;
DROP VIEW image_gc_recovery_hashes;
DROP VIEW sync_image_dependencies;
DROP VIEW sync_image_gc_dependencies;
DROP VIEW image_gc_live_hashes;
DROP VIEW sync_validation;
DROP VIEW sync_canvas_dependencies;
CREATE TABLE image_gc_client_plans(id TEXT PRIMARY KEY,revision INTEGER NOT NULL,cursor INTEGER NOT NULL,digest TEXT NOT NULL,items_json TEXT NOT NULL,created_by TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('proposed','admitted')),created_at INTEGER NOT NULL) STRICT;
CREATE INDEX image_gc_client_plan_snapshot ON image_gc_client_plans(revision,cursor,created_at) WHERE state='proposed';
CREATE TABLE image_gc_client_items(plan_id TEXT NOT NULL REFERENCES image_gc_client_plans(id),copy_id TEXT NOT NULL,generation TEXT NOT NULL,action TEXT NOT NULL,revision INTEGER NOT NULL,cursor INTEGER NOT NULL,PRIMARY KEY(plan_id,copy_id)) STRICT;
CREATE INDEX image_gc_client_item_snapshot ON image_gc_client_items(copy_id,revision,cursor);
CREATE TABLE image_gc_client_acks(plan_id TEXT NOT NULL REFERENCES image_gc_client_plans(id),device_id TEXT NOT NULL REFERENCES sync_devices(id),digest TEXT NOT NULL,allowed_json TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(plan_id,device_id)) STRICT;
CREATE TABLE image_gc_client_permits(job_id TEXT PRIMARY KEY REFERENCES image_gc_jobs(id),plan_id TEXT NOT NULL REFERENCES image_gc_client_plans(id),action TEXT NOT NULL CHECK(action IN ('retire','expireBackup')),generation TEXT NOT NULL,retain_ms INTEGER NOT NULL,created_at INTEGER NOT NULL) STRICT;
CREATE INDEX image_gc_client_permit_plan ON image_gc_client_permits(plan_id);
CREATE TABLE image_gc_client_gate(id INTEGER PRIMARY KEY CHECK(id=1)) STRICT;
CREATE TRIGGER coordinate_plan_insert AFTER INSERT ON image_gc_client_plans BEGIN UPDATE image_gc_state SET checkpoint_revision=checkpoint_revision+1; END;
CREATE TRIGGER coordinate_plan_update AFTER UPDATE OF state ON image_gc_client_plans WHEN OLD.state IS NOT NEW.state BEGIN UPDATE image_gc_state SET checkpoint_revision=checkpoint_revision+1; END;
CREATE TRIGGER coordinate_ack_insert AFTER INSERT ON image_gc_client_acks BEGIN UPDATE image_gc_state SET checkpoint_revision=checkpoint_revision+1; END;
CREATE TRIGGER coordinate_ack_update AFTER UPDATE ON image_gc_client_acks BEGIN UPDATE image_gc_state SET checkpoint_revision=checkpoint_revision+1; END;
CREATE TRIGGER coordinate_permit_insert AFTER INSERT ON image_gc_client_permits BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes SELECT 'job',NEW.job_id,feed_revision,0 FROM image_gc_state WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=0;
END;
CREATE TRIGGER coordinate_permit_update AFTER UPDATE ON image_gc_client_permits BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes SELECT 'job',NEW.job_id,feed_revision,0 FROM image_gc_state WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=0;
END;
CREATE TABLE image_gc_protection_changes(sha256 TEXT PRIMARY KEY,revision INTEGER NOT NULL,deleted INTEGER NOT NULL CHECK(deleted IN (0,1))) STRICT;
CREATE INDEX image_gc_protection_revision ON image_gc_protection_changes(revision,sha256);
INSERT INTO image_gc_protection_changes SELECT DISTINCT p.sha256,g.feed_revision,0 FROM image_gc_protections p CROSS JOIN image_gc_state g;
CREATE TRIGGER image_gc_copy_update AFTER UPDATE ON image_gc_copies
 WHEN OLD.state IS NOT NEW.state OR OLD.managed IS NOT NEW.managed OR OLD.source_sha256 IS NOT NEW.source_sha256
 OR OLD.created_epoch IS NOT NEW.created_epoch OR OLD.due_at IS NOT NEW.due_at BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;

 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT NEW.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
CREATE TRIGGER image_gc_job_update AFTER UPDATE ON image_gc_jobs
 WHEN OLD.copy_id IS NOT NEW.copy_id OR OLD.state IS NOT NEW.state
 OR OLD.expires_at IS NOT NEW.expires_at OR OLD.error IS NOT NEW.error
 OR OLD.restored_copy_id IS NOT NEW.restored_copy_id OR OLD.backup_verified IS NOT NEW.backup_verified
 OR OLD.removed_at IS NOT NEW.removed_at BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'job',changed.id,g.feed_revision,0 FROM (SELECT NEW.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;

END;
CREATE TRIGGER image_gc_feed_copy_insert AFTER INSERT ON image_gc_copies  BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT NEW.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
CREATE TRIGGER image_gc_copy_delete AFTER DELETE ON image_gc_copies  BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,1 FROM (SELECT OLD.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
CREATE TRIGGER image_gc_head_insert AFTER INSERT ON image_gc_private_heads  BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT NEW.copy_id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
CREATE TRIGGER image_gc_head_update AFTER UPDATE ON image_gc_private_heads WHEN OLD.copy_id IS NOT NEW.copy_id BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT OLD.copy_id AS id UNION SELECT NEW.copy_id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
CREATE TRIGGER image_gc_head_delete AFTER DELETE ON image_gc_private_heads  BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT OLD.copy_id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
CREATE TRIGGER image_gc_location_insert AFTER INSERT ON image_gc_public_locations  BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT NEW.copy_id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
CREATE TRIGGER image_gc_location_update AFTER UPDATE ON image_gc_public_locations WHEN OLD.public_url IS NOT NEW.public_url OR OLD.object_version IS NOT NEW.object_version OR OLD.copy_id IS NOT NEW.copy_id BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT OLD.copy_id AS id UNION SELECT NEW.copy_id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
CREATE TRIGGER image_gc_location_delete AFTER DELETE ON image_gc_public_locations  BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'copy',changed.id,g.feed_revision,0 FROM (SELECT OLD.copy_id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
CREATE TRIGGER image_gc_job_insert AFTER INSERT ON image_gc_jobs  BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'job',changed.id,g.feed_revision,0 FROM (SELECT NEW.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;

END;
CREATE TRIGGER image_gc_job_delete AFTER DELETE ON image_gc_jobs  BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_feed_changes(entity_kind,entity_id,revision,deleted)
 SELECT 'job',changed.id,g.feed_revision,1 FROM (SELECT OLD.id AS id) AS changed CROSS JOIN image_gc_state g WHERE 1
 ON CONFLICT(entity_kind,entity_id) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;

END;
CREATE TRIGGER coordinate_sync_entities_insert AFTER INSERT ON sync_entities BEGIN UPDATE image_gc_state SET revision=revision+1; END;
CREATE TRIGGER coordinate_sync_entities_update AFTER UPDATE ON sync_entities BEGIN UPDATE image_gc_state SET revision=revision+1; END;
CREATE TRIGGER coordinate_sync_entities_delete AFTER DELETE ON sync_entities BEGIN UPDATE image_gc_state SET revision=revision+1; END;
CREATE TRIGGER coordinate_sync_devices_insert AFTER INSERT ON sync_devices BEGIN UPDATE image_gc_state SET revision=revision+1; END;
CREATE TRIGGER coordinate_sync_devices_update AFTER UPDATE ON sync_devices BEGIN UPDATE image_gc_state SET revision=revision+1; END;
CREATE TRIGGER coordinate_sync_devices_delete AFTER DELETE ON sync_devices BEGIN UPDATE image_gc_state SET revision=revision+1; END;
CREATE TRIGGER coordinate_epoch AFTER UPDATE OF epoch ON sync_identity WHEN OLD.epoch IS NOT NEW.epoch BEGIN UPDATE image_gc_state SET revision=revision+1; END;
CREATE TRIGGER coordinate_protection_insert AFTER INSERT ON image_gc_protections BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_protection_changes SELECT NEW.sha256,feed_revision,NOT EXISTS(SELECT 1 FROM image_gc_protections WHERE sha256=NEW.sha256) FROM image_gc_state WHERE 1 ON CONFLICT(sha256) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
CREATE TRIGGER coordinate_protection_update AFTER UPDATE ON image_gc_protections BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_protection_changes SELECT NEW.sha256,feed_revision,NOT EXISTS(SELECT 1 FROM image_gc_protections WHERE sha256=NEW.sha256) FROM image_gc_state WHERE 1 ON CONFLICT(sha256) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
CREATE TRIGGER coordinate_protection_delete AFTER DELETE ON image_gc_protections BEGIN
 UPDATE image_gc_state SET revision=revision+1,feed_revision=feed_revision+1;
 INSERT INTO image_gc_protection_changes SELECT OLD.sha256,feed_revision,NOT EXISTS(SELECT 1 FROM image_gc_protections WHERE sha256=OLD.sha256) FROM image_gc_state WHERE 1 ON CONFLICT(sha256) DO UPDATE SET revision=excluded.revision,deleted=excluded.deleted;
END;
