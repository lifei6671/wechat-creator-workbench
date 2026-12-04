ALTER TABLE entries ADD COLUMN author TEXT;

DROP TRIGGER wechat_author_entry_insert;
DROP TRIGGER wechat_author_entry_update;
DROP TRIGGER wechat_author_source_update;

CREATE TRIGGER wechat_author_entry_insert AFTER INSERT ON entries
WHEN NEW.kind='article' AND NEW.status='published' AND NEW.deleted_at IS NULL AND NEW.purged_at IS NULL
BEGIN
    INSERT INTO wechat_author_entries(entry_id,author)
    SELECT NEW.id,trim(COALESCE(NEW.author,NEW.source_details->>'$.author',s.author,''))
    FROM entries e LEFT JOIN sources s ON s.id=e.source_id WHERE e.id=NEW.id
        AND trim(COALESCE(NEW.author,NEW.source_details->>'$.author',s.author,''))<>'';
END;

CREATE TRIGGER wechat_author_entry_update
AFTER UPDATE OF kind,status,author,source_id,source_details,deleted_at,purged_at ON entries
WHEN OLD.kind IS NOT NEW.kind OR OLD.status IS NOT NEW.status OR OLD.author IS NOT NEW.author
    OR OLD.source_id IS NOT NEW.source_id OR OLD.source_details IS NOT NEW.source_details
    OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.purged_at IS NOT NEW.purged_at
BEGIN
    DELETE FROM wechat_author_entries WHERE entry_id=NEW.id;
    INSERT INTO wechat_author_entries(entry_id,author)
    SELECT NEW.id,trim(COALESCE(NEW.author,NEW.source_details->>'$.author',s.author,''))
    FROM entries e LEFT JOIN sources s ON s.id=e.source_id WHERE e.id=NEW.id
        AND NEW.kind='article' AND NEW.status='published' AND NEW.deleted_at IS NULL AND NEW.purged_at IS NULL
        AND trim(COALESCE(NEW.author,NEW.source_details->>'$.author',s.author,''))<>'';
END;

CREATE TRIGGER wechat_author_source_update AFTER UPDATE OF author ON sources
WHEN OLD.author IS NOT NEW.author
BEGIN
    DELETE FROM wechat_author_entries WHERE entry_id IN (
        SELECT id FROM entries WHERE source_id=NEW.id AND author IS NULL AND source_details->>'$.author' IS NULL
    );
    INSERT INTO wechat_author_entries(entry_id,author)
    SELECT id,trim(NEW.author) FROM entries WHERE source_id=NEW.id AND author IS NULL AND source_details->>'$.author' IS NULL
        AND kind='article' AND status='published' AND deleted_at IS NULL AND purged_at IS NULL AND trim(NEW.author)<>'';
END;
