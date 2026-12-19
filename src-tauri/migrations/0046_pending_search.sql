-- Trigram FTS5 uses external content and needs the original text to remove
-- postings. Keep only the first pre-edit value, across crashes and backups.
CREATE TABLE pending_search (
    entry_rowid INTEGER PRIMARY KEY,
    old_title TEXT NOT NULL,
    old_body TEXT NOT NULL
) STRICT;

DROP TRIGGER entries_fts_update;
DROP TRIGGER entries_fts_delete;
DROP TRIGGER entries_words_update;

CREATE TRIGGER entries_fts_update AFTER UPDATE OF title,content_md,purged_at ON entries
WHEN old.purged_at IS NOT new.purged_at OR (
    (old.title IS NOT new.title OR old.content_md IS NOT new.content_md)
    AND NOT EXISTS(SELECT 1 FROM pending_search WHERE entry_rowid=old.rowid))
BEGIN
    INSERT INTO entries_fts(entries_fts,rowid,title,content_md)
    VALUES('delete',old.rowid,
        COALESCE((SELECT old_title FROM pending_search WHERE entry_rowid=old.rowid),old.title),
        COALESCE((SELECT old_body FROM pending_search WHERE entry_rowid=old.rowid),old.content_md));
    INSERT INTO entries_fts(rowid,title,content_md) VALUES(new.rowid,new.title,new.content_md);
    DELETE FROM pending_search WHERE entry_rowid=old.rowid;
END;

CREATE TRIGGER entries_fts_delete AFTER DELETE ON entries BEGIN
    INSERT INTO entries_fts(entries_fts,rowid,title,content_md)
    VALUES('delete',old.rowid,
        COALESCE((SELECT old_title FROM pending_search WHERE entry_rowid=old.rowid),old.title),
        COALESCE((SELECT old_body FROM pending_search WHERE entry_rowid=old.rowid),old.content_md));
    DELETE FROM pending_search WHERE entry_rowid=old.rowid;
END;

CREATE TRIGGER entries_words_update AFTER UPDATE OF title,content_md,purged_at ON entries
WHEN old.purged_at IS NOT new.purged_at OR (
    (old.title IS NOT new.title OR old.content_md IS NOT new.content_md)
    AND NOT EXISTS(SELECT 1 FROM pending_search WHERE entry_rowid=old.rowid))
BEGIN
    DELETE FROM entries_words_fts WHERE rowid=old.rowid AND (SELECT active_slot FROM search_index_state WHERE id=1)=0;
    DELETE FROM entries_words_alt_fts WHERE rowid=old.rowid AND (SELECT active_slot FROM search_index_state WHERE id=1)=1;
    INSERT INTO entries_words_fts(rowid,title_words,body_words)
    SELECT new.rowid,workspace_search_tokens(new.title),workspace_search_tokens(new.content_md)
    WHERE new.purged_at IS NULL AND (SELECT active_slot FROM search_index_state WHERE id=1)=0;
    INSERT INTO entries_words_alt_fts(rowid,title_words,body_words)
    SELECT new.rowid,workspace_search_tokens(new.title),workspace_search_tokens(new.content_md)
    WHERE new.purged_at IS NULL AND (SELECT active_slot FROM search_index_state WHERE id=1)=1;
END;

-- A concurrent rebuild must see edits even while active-slot updates coalesce.
CREATE TRIGGER entries_words_dirty AFTER UPDATE OF title,content_md,purged_at ON entries
WHEN (old.title IS NOT new.title OR old.content_md IS NOT new.content_md OR old.purged_at IS NOT new.purged_at)
    AND (SELECT building FROM search_index_state WHERE id=1)=1
BEGIN
    INSERT INTO search_index_dirty(entry_rowid,revision) VALUES(new.rowid,1)
    ON CONFLICT(entry_rowid) DO UPDATE SET revision=revision+1;
END;
