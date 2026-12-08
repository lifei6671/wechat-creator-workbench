-- Locally accepted inputs keep their evidence in analytics_imports. These
-- rows retain the confirmed remote evidence that is sufficient for live facts,
-- without converting it into a locally imported source.
ALTER TABLE analytics_publications ADD COLUMN synced_entry_id TEXT;
ALTER TABLE analytics_imports ADD COLUMN input_revision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE analytics_sync_quarantine (
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    payload TEXT NOT NULL CHECK(json_valid(payload)),
    reason TEXT NOT NULL,
    PRIMARY KEY(entity_type,entity_id)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER analytics_restore_entry_link AFTER INSERT ON entries BEGIN
    UPDATE analytics_publications SET entry_id=NEW.id
    WHERE synced_entry_id=NEW.id AND entry_id IS NULL AND NEW.purged_at IS NULL;
END;

CREATE TABLE analytics_sync_received (
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    publication_id TEXT,
    payload TEXT NOT NULL CHECK(json_valid(payload)),
    PRIMARY KEY(entity_type,entity_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX analytics_sync_received_publication ON analytics_sync_received(publication_id,entity_type);
CREATE INDEX analytics_sync_received_account ON analytics_sync_received(account_id,entity_type);

CREATE TABLE analytics_sync_outgoing (
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    publication_id TEXT,
    payload TEXT NOT NULL CHECK(json_valid(payload)),
    PRIMARY KEY(entity_type,entity_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX analytics_sync_outgoing_publication ON analytics_sync_outgoing(publication_id,entity_type);
CREATE INDEX analytics_sync_outgoing_account ON analytics_sync_outgoing(account_id,entity_type);

CREATE TABLE analytics_sync_layouts (
    publication_id TEXT PRIMARY KEY,
    split INTEGER NOT NULL CHECK(split IN (0,1))
) STRICT, WITHOUT ROWID;

CREATE TABLE analytics_sync_sources (
    account_id TEXT NOT NULL,
    file_sha256 TEXT NOT NULL,
    publication_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    active INTEGER NOT NULL CHECK(active IN (0,1)),
    PRIMARY KEY(account_id,file_sha256,publication_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX analytics_sync_sources_publication ON analytics_sync_sources(publication_id);

CREATE TABLE analytics_sync_pending (
    owner_type TEXT NOT NULL CHECK(owner_type IN ('account','publication')),
    owner_id TEXT NOT NULL,
    batch_id TEXT,
    PRIMARY KEY(owner_type,owner_id)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER analytics_prepare_account_insert AFTER INSERT ON analytics_accounts BEGIN
    INSERT INTO analytics_sync_pending VALUES('account',NEW.id,NULL) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER analytics_prepare_account_update AFTER UPDATE ON analytics_accounts
WHEN OLD.name IS NOT NEW.name OR OLD.wechat_account_key IS NOT NEW.wechat_account_key BEGIN
    INSERT INTO analytics_sync_pending VALUES('account',NEW.id,NULL) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER analytics_prepare_publication_insert AFTER INSERT ON analytics_publications BEGIN
    INSERT INTO analytics_sync_pending VALUES('publication',NEW.id,NULL) ON CONFLICT DO NOTHING;
END;
CREATE TRIGGER analytics_prepare_publication_update AFTER UPDATE ON analytics_publications
WHEN OLD.entry_id IS NOT NEW.entry_id OR OLD.identity_revision IS NOT NEW.identity_revision BEGIN
    INSERT INTO analytics_sync_pending VALUES('publication',NEW.id,NULL) ON CONFLICT DO NOTHING;
END;

INSERT OR IGNORE INTO analytics_sync_pending SELECT 'account',id,NULL FROM analytics_accounts;
INSERT OR IGNORE INTO analytics_sync_pending SELECT 'publication',id,NULL FROM analytics_publications;
INSERT INTO analytics_sync_sources
    SELECT account_id,file_sha256,publication_id,1,1 FROM analytics_imports WHERE publication_id IS NOT NULL;
