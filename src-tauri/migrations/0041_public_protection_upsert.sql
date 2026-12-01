DROP TRIGGER protect_public_asset_insert;
DROP TRIGGER protect_public_asset_update;

CREATE TRIGGER protect_public_asset_insert AFTER INSERT ON asset_locations
 WHEN NOT EXISTS(SELECT 1 FROM image_public_copies c WHERE c.sha256=NEW.sha256 AND c.profile_id=NEW.storage_profile_id AND c.object_key=NEW.object_key) BEGIN
 INSERT INTO asset_public_protection VALUES(NEW.sha256,CAST(unixepoch('subsec')*1000 AS INTEGER))
 ON CONFLICT(sha256) DO NOTHING;
END;

CREATE TRIGGER protect_public_asset_update AFTER UPDATE ON asset_locations
 WHEN NOT EXISTS(SELECT 1 FROM image_public_copies c WHERE c.sha256=NEW.sha256 AND c.profile_id=NEW.storage_profile_id AND c.object_key=NEW.object_key) BEGIN
 INSERT INTO asset_public_protection VALUES(NEW.sha256,CAST(unixepoch('subsec')*1000 AS INTEGER))
 ON CONFLICT(sha256) DO NOTHING;
END;
