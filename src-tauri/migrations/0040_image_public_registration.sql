CREATE TABLE image_public_registration (
 copy_id TEXT PRIMARY KEY REFERENCES image_public_copies(id) ON DELETE CASCADE,
 instance_id TEXT NOT NULL, epoch TEXT NOT NULL
) STRICT;
CREATE INDEX image_public_registration_binding ON image_public_registration(instance_id,epoch,copy_id);
INSERT INTO image_public_registration
 SELECT c.id,b.instance_id,b.epoch FROM image_public_copies c CROSS JOIN sync_binding b
 WHERE c.remote=1 AND c.state='uploading'
 AND instr(c.object_key,'wcbgc-s3-'||b.instance_id||'-'||b.epoch||'-'||c.generation||'.')>0;
