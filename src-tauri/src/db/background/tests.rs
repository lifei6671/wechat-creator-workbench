use super::*;
use crate::db::Workspace;

fn progress(conn: &Connection) -> (i32, i32) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match conn.wal_checkpoint_v2(Some("main"), CheckpointMode::NOOP) {
            Err(e)
                if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)
                    && Instant::now() < deadline =>
            {
                thread::sleep(Duration::from_millis(10))
            }
            result => return result.unwrap(),
        }
    }
}

fn wait_for_backfill(conn: &Connection) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let (pages, done) = progress(conn);
        if pages > 0 && pages == done {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "background checkpoint stalled at {done}/{pages}"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn checkpoints_without_workspace_mutex_and_catches_up_after_reader_releases() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("workspace.db");
    let db = Workspace::open(&path).unwrap();
    db.read(|conn| {
        assert_eq!(
            conn.query_row("PRAGMA synchronous", [], |r| r.get::<_, i32>(0))?,
            2
        );
        assert_eq!(
            conn.query_row("PRAGMA wal_autocheckpoint", [], |r| r.get::<_, i32>(0))?,
            0
        );
        Ok(())
    })
    .unwrap();
    let other = Connection::open(&path).unwrap();
    other
        .execute_batch("BEGIN; SELECT count(*) FROM app_settings;")
        .unwrap();
    db.write(|tx| {
        tx.execute(
            "INSERT INTO app_settings VALUES('big',hex(zeroblob(2500000)))",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    db.read(|conn| {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let (pages, done) = progress(conn);
            assert!(pages >= TARGET && done < pages);
            if done > 0 {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "pinned reader prevented all backfill"
            );
            thread::sleep(Duration::from_millis(20));
        }
        other.execute_batch("ROLLBACK")?;
        // No additional writer or access to Workspace::lock is available.
        wait_for_backfill(conn);
        Ok(())
    })
    .unwrap();
    db.begin_exit();
    db.cancel_exit();
    db.set_setting("after-cancel", &true).unwrap();
    db.read(|conn| {
        wait_for_backfill(conn);
        Ok(())
    })
    .unwrap();
    drop(other);
    db.begin_exit();
    db.close_for_restore(|| Ok(())).unwrap();
    assert!(!root.path().join("workspace.db-wal").exists());
    let reopened = Workspace::open_existing(&path).unwrap();
    assert_eq!(
        reopened.setting::<bool>("after-cancel").unwrap(),
        Some(true)
    );
}

#[test]
fn idle_maintenance_flushes_small_writes_and_preserves_rollback() {
    let root = tempfile::tempdir().unwrap();
    let db = Workspace::open(&root.path().join("workspace.db")).unwrap();
    db.set_setting("committed", &true).unwrap();
    let error = db.maintenance::<()>(|tx| {
        tx.execute("DELETE FROM app_settings WHERE key='committed'", [])?;
        Err(AppError::invalid("rollback"))
    });
    assert!(error.is_err());
    db.read(|conn| {
        wait_for_backfill(conn);
        Ok(())
    })
    .unwrap();
    assert_eq!(db.setting::<bool>("committed").unwrap(), Some(true));
}

#[test]
fn crossing_target_coalesces_follow_up_commits_before_backfilling() {
    let root = tempfile::tempdir().unwrap();
    let db = Workspace::open(&root.path().join("burst.db")).unwrap();
    db.write(|tx| {
        tx.execute(
            "INSERT INTO app_settings VALUES('burst',hex(zeroblob(2500000)))",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let started = Instant::now();
    for edit in 0..8 {
        db.set_setting("next", &edit).unwrap();
        thread::sleep(Duration::from_millis(10));
    }
    db.read(|conn| {
        let (frames, done) = progress(conn);
        assert!(frames >= TARGET && frames < HIGH_WATER);
        assert_eq!(
            done,
            0,
            "checkpoint interrupted burst after {:?}",
            started.elapsed()
        );
        wait_for_backfill(conn);
        Ok(())
    })
    .unwrap();
}
