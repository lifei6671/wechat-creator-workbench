use super::{TABLES, index_text};
use rusqlite::{Connection, Result, Transaction, TransactionBehavior, params};

// Only automatic edits can defer indexing. Memory workspaces have no worker.
// Bound both recovery and the work a search arriving before idle must do.
pub(crate) fn defer_autosave(conn: &Connection, id: &str, title: &str, body: &str) -> Result<()> {
    if conn.path().is_some_and(|p| !p.is_empty()) {
        conn.execute(
            "INSERT OR IGNORE INTO pending_search(entry_rowid,old_title,old_body)
             SELECT rowid,title,content_md FROM entries WHERE id=?1 AND purged_at IS NULL
               AND (title IS NOT ?2 OR content_md IS NOT ?3)
               AND NOT EXISTS(SELECT 1 FROM pending_search WHERE entry_rowid=entries.rowid)
               AND (SELECT count(*) FROM pending_search)<8",
            params![id, title, body],
        )?;
    }
    Ok(())
}

struct Edit {
    rowid: i64,
    title: String,
    body: String,
    title_words: String,
    body_words: String,
}

fn collect(conn: &Connection) -> Result<Vec<Edit>> {
    let mut stmt = conn.prepare_cached(
        "SELECT e.rowid,e.title,e.content_md FROM pending_search p
         JOIN entries e ON e.rowid=p.entry_rowid ORDER BY p.entry_rowid LIMIT 8",
    )?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>>>()?;
    drop(stmt);
    // Release the read snapshot before tokenization or an attempt to write.
    Ok(rows
        .into_iter()
        .map(|(rowid, title, body)| Edit {
            rowid,
            title_words: index_text(&title),
            body_words: index_text(&body),
            title,
            body,
        })
        .collect())
}

fn publish(conn: &Connection, edits: Vec<Edit>) -> Result<()> {
    if edits.is_empty() {
        return Ok(());
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    let slot: bool = tx.query_row(
        "SELECT active_slot FROM search_index_state WHERE id=1",
        [],
        |r| r.get(0),
    )?;
    let table = TABLES[usize::from(slot)];
    for edit in edits {
        // Recheck against the current content after taking the write lock.
        // A concurrent search, delete, rowid reuse or another edit may win.
        let matched = tx.execute(
            "INSERT INTO entries_fts(entries_fts,rowid,title,content_md)
             SELECT 'delete',p.entry_rowid,p.old_title,p.old_body FROM pending_search p
             JOIN entries e ON e.rowid=p.entry_rowid
             WHERE p.entry_rowid=?1 AND e.title=?2 AND e.content_md=?3 AND e.purged_at IS NULL",
            params![edit.rowid, edit.title, edit.body],
        )?;
        if matched == 0 {
            continue;
        }
        tx.execute(
            "INSERT INTO entries_fts(rowid,title,content_md) VALUES(?1,?2,?3)",
            params![edit.rowid, edit.title, edit.body],
        )?;
        tx.execute(&format!("DELETE FROM {table} WHERE rowid=?1"), [edit.rowid])?;
        tx.execute(
            &format!("INSERT INTO {table}(rowid,title_words,body_words) VALUES(?1,?2,?3)"),
            params![edit.rowid, edit.title_words, edit.body_words],
        )?;
        tx.execute(
            "DELETE FROM pending_search WHERE entry_rowid=?1",
            [edit.rowid],
        )?;
    }
    tx.commit()
}

pub(crate) fn flush_pending(conn: &Connection) -> Result<()> {
    publish(conn, collect(conn)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Workspace;

    #[test]
    fn stale_publication_cannot_overwrite_a_newer_edit_or_starve_rebuild() {
        let root = tempfile::tempdir().unwrap();
        let db = Workspace::open(&root.path().join("search.db")).unwrap();
        db.begin_exit();
        db.maintenance(|tx| {
            tx.execute_batch(
                "INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at)
                VALUES('e','article','draft','original','draft',0,0);
                UPDATE search_index_state SET building=1;",
            )?;
            defer_autosave(tx, "e", "draft", "first")?;
            tx.execute("UPDATE entries SET content_md='first' WHERE id='e'", [])?;
            Ok(())
        })
        .unwrap();
        let stale = db.read(|c| Ok(collect(c)?)).unwrap();
        db.maintenance(|tx| {
            defer_autosave(tx, "e", "draft", "second")?;
            tx.execute("UPDATE entries SET content_md='second' WHERE id='e'", [])?;
            Ok(())
        })
        .unwrap();
        db.read(|c| {
            publish(c, stale)?;
            assert_eq!(collect(c)?[0].body, "second");
            assert_eq!(
                c.query_row("SELECT revision FROM search_index_dirty", [], |r| r
                    .get::<_, i64>(0))?,
                2
            );
            flush_pending(c)?;
            assert!(collect(c)?.is_empty());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn full_queue_indexes_other_edits_inline_and_purge_drops_pending_content() {
        let root = tempfile::tempdir().unwrap();
        let db = Workspace::open(&root.path().join("search.db")).unwrap();
        db.begin_exit();
        db.maintenance(|tx| {
            for i in 0..9 {
                let id = i.to_string();
                tx.execute(
                    "INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at)
                    VALUES(?1,'article','draft','original','draft',0,0)",
                    [&id],
                )?;
                defer_autosave(tx, &id, "draft", "updated")?;
                tx.execute("UPDATE entries SET content_md='updated' WHERE id=?1", [id])?;
            }
            assert_eq!(
                tx.query_row("SELECT count(*) FROM pending_search", [], |r| r
                    .get::<_, i64>(0))?,
                8
            );
            assert_eq!(
                tx.query_row(
                    "SELECT count(*) FROM entries_fts WHERE entries_fts MATCH 'updated'",
                    [],
                    |r| r.get::<_, i64>(0)
                )?,
                1
            );
            tx.execute(
                "UPDATE entries SET deleted_at=1,purged_at=1,content_md='' WHERE id='0'",
                [],
            )?;
            assert_eq!(
                tx.query_row("SELECT count(*) FROM pending_search", [], |r| r
                    .get::<_, i64>(0))?,
                7
            );
            Ok(())
        })
        .unwrap();
        db.read(|c| {
            flush_pending(c)?;
            c.execute(
                "INSERT INTO entries_fts(entries_fts,rank) VALUES('integrity-check',1)",
                [],
            )?;
            Ok(())
        })
        .unwrap();
    }
}
