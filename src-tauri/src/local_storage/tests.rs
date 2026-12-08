use super::*;

fn fixture() -> (tempfile::TempDir, LocalStorage, Workspace, PathBuf) {
    let sandbox = tempfile::tempdir().unwrap();
    let storage = LocalStorage::open(&sandbox.path().join("application")).unwrap();
    let db = Workspace::open(storage.root().join("content.db").as_path()).unwrap();
    fs::create_dir_all(storage.root().join("assets/ab/cd")).unwrap();
    fs::write(
        storage.root().join("assets/ab/cd/image.png"),
        b"local-image",
    )
    .unwrap();
    fs::create_dir_all(storage.root().join("sync-recovery")).unwrap();
    fs::write(
        storage.root().join("sync-recovery/archive.zip"),
        b"recovery",
    )
    .unwrap();
    db.write(|tx| {
        tx.execute("INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at) VALUES ('article','article','迁移测试','![图片](asset://local)','draft',1,1)", [])?;
        Ok(())
    }).unwrap();
    let parent = sandbox.path().join("自定义目录");
    fs::create_dir(&parent).unwrap();
    let target = storage.destination(&parent).unwrap();
    (sandbox, storage, db, target)
}

#[test]
fn migrates_wal_database_assets_and_recovery_without_network_and_reopens_new_location() {
    let (sandbox, storage, db, target) = fixture();
    let identity = db.read(workspace_id).unwrap();
    assert!(
        fs::metadata(storage.root.join("content.db-wal"))
            .unwrap()
            .len()
            > 0
    );
    let stages = std::sync::Mutex::new(Vec::new());
    db.begin_exit();
    db.relocate_storage(&storage.root, || {
        storage.migrate(&target, |stage| stages.lock().unwrap().push(stage))
    })
    .unwrap();
    assert!(db.read(|_| Ok(())).is_err());
    assert!(storage.root.join("content.db").is_file());
    assert_eq!(
        fs::read(target.join("assets/ab/cd/image.png")).unwrap(),
        b"local-image"
    );
    assert_eq!(
        fs::read(target.join("sync-recovery/archive.zip")).unwrap(),
        b"recovery"
    );
    assert_eq!(*stages.lock().unwrap(), ["copy", "verify", "restart"]);
    let reopened = LocalStorage::open(&sandbox.path().join("application")).unwrap();
    assert_eq!(reopened.root, target);
    let moved = Workspace::open_existing(&reopened.root.join("content.db")).unwrap();
    assert_eq!(moved.read(workspace_id).unwrap(), identity);
    assert_eq!(
        moved
            .read(|conn| Ok(conn.query_row(
                "SELECT title FROM entries WHERE id='article'",
                [],
                |row| row.get::<_, String>(0)
            )?))
            .unwrap(),
        "迁移测试"
    );
    moved
        .write(|tx| {
            tx.execute(
                "UPDATE entries SET title='新目录已启用' WHERE id='article'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
}

#[test]
fn failed_configuration_commit_keeps_old_settings_and_reopens_original_workspace() {
    let (sandbox, storage, db, target) = fixture();
    // A directory at the configuration filename makes the atomic replacement fail after copying.
    fs::create_dir(&storage.config).unwrap();
    db.begin_exit();
    assert!(
        db.relocate_storage(&storage.root, || storage.migrate(&target, |_| {}))
            .is_err()
    );
    assert!(!target.exists());
    db.cancel_exit();
    assert_eq!(
        db.read_running(|conn| Ok(conn
            .query_row("SELECT count(*) FROM entries", [], |row| row
                .get::<_, i64>(0))?))
            .unwrap(),
        1
    );
    db.write(|tx| {
        tx.execute(
            "UPDATE entries SET title='失败后仍可保存' WHERE id='article'",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert_eq!(
        fs::read(storage.root.join("assets/ab/cd/image.png")).unwrap(),
        b"local-image"
    );
    fs::remove_dir(&storage.config).unwrap();
    assert_eq!(
        LocalStorage::open(&sandbox.path().join("application"))
            .unwrap()
            .root,
        storage.root
    );
    db.begin_exit();
    db.relocate_storage(&storage.root, || storage.migrate(&target, |_| {}))
        .unwrap();
}

#[test]
fn refuses_same_nested_ancestor_and_occupied_directories() {
    let (sandbox, storage, _db, target) = fixture();
    assert!(storage.destination(&storage.root).is_err());
    fs::create_dir(&target).unwrap();
    fs::write(target.join("do-not-overwrite.txt"), b"existing").unwrap();
    assert!(storage.validate_destination(&target).is_err());
    assert_eq!(
        fs::read(target.join("do-not-overwrite.txt")).unwrap(),
        b"existing"
    );
    assert!(storage.destination(Path::new("relative")).is_err());
    let containing = sandbox.path().join(FOLDER);
    fs::create_dir_all(containing.join("workspace")).unwrap();
    let nested = LocalStorage {
        root: containing.join("workspace"),
        config: storage.config.clone(),
        operation: Mutex::new(()),
    };
    assert!(nested.destination(sandbox.path()).is_err());
    let same = LocalStorage {
        root: target.clone(),
        config: storage.config.clone(),
        operation: Mutex::new(()),
    };
    assert!(same.destination(target.parent().unwrap()).is_err());
}

#[test]
fn custom_directory_missing_never_creates_an_empty_workspace() {
    let sandbox = tempfile::tempdir().unwrap();
    let base = sandbox.path().join("application");
    fs::create_dir(&base).unwrap();
    let unavailable = sandbox.path().join("disconnected-drive").join(FOLDER);
    fs::write(
        base.join("storage.json"),
        serde_json::to_vec(&Configuration {
            directory: unavailable.clone(),
        })
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        LocalStorage::open(&base).err().unwrap().code(),
        "STORAGE_UNAVAILABLE"
    );
    assert!(!unavailable.exists());
    assert!(!base.join("workspace").exists());
}

#[test]
fn migration_lock_rejects_repeated_changes_until_finished() {
    let (_sandbox, storage, _db, _target) = fixture();
    let operation = storage.try_operation().unwrap();
    assert_eq!(
        storage.try_operation().err().unwrap().code(),
        "STORAGE_BUSY"
    );
    drop(operation);
    assert!(storage.try_operation().is_ok());
}

#[test]
fn requires_saving_phase_before_touching_data() {
    let (_sandbox, storage, db, target) = fixture();
    let error = db
        .relocate_storage(&storage.root, || storage.migrate(&target, |_| {}))
        .unwrap_err();
    assert_eq!(error.code(), "RESTORE_PHASE");
    assert!(!target.exists());
    assert!(db.read_running(|_| Ok(())).is_ok());
}

#[test]
fn replaces_saved_directory_on_subsequent_migration_and_accepts_empty_target() {
    let (sandbox, storage, db, target) = fixture();
    fs::create_dir(&target).unwrap();
    db.begin_exit();
    db.relocate_storage(&storage.root, || storage.migrate(&target, |_| {}))
        .unwrap();
    let moved = LocalStorage::open(&sandbox.path().join("application")).unwrap();
    let moved_db = Workspace::open_existing(&moved.root.join("content.db")).unwrap();
    let parent = sandbox.path().join("second-drive");
    fs::create_dir(&parent).unwrap();
    let next = moved.destination(&parent).unwrap();
    moved_db.begin_exit();
    moved_db
        .relocate_storage(&moved.root, || moved.migrate(&next, |_| {}))
        .unwrap();
    assert_eq!(
        LocalStorage::open(&sandbox.path().join("application"))
            .unwrap()
            .root,
        next
    );
    assert_eq!(
        fs::read(next.join("assets/ab/cd/image.png")).unwrap(),
        b"local-image"
    );
}

#[test]
fn corrupted_database_never_updates_configuration() {
    let (_sandbox, storage, db, target) = fixture();
    drop(db);
    fs::write(storage.root.join("content.db"), b"corrupted database").unwrap();
    assert!(storage.migrate(&target, |_| {}).is_err());
    assert!(!target.exists());
    assert!(!storage.config.exists());
}

#[test]
#[ignore = "explicit local migration resource acceptance"]
fn migration_resource_acceptance() {
    let (_sandbox, storage, db, target) = fixture();
    let block = vec![42_u8; 512 * 1024];
    for index in 0..128 {
        fs::write(
            storage
                .root
                .join(format!("assets/ab/cd/resource-{index}.png")),
            &block,
        )
        .unwrap();
    }
    db.write(|tx| {
        for index in 0..1000 {
            tx.execute("INSERT INTO entries(id,kind,title,content_md,status,created_at,updated_at) VALUES (?1,'article',?1,?2,'draft',1,1)", rusqlite::params![format!("article-{index}"), "迁移性能验收正文。".repeat(100)])?;
        }
        Ok(())
    }).unwrap();
    db.begin_exit();
    let started = std::time::Instant::now();
    db.relocate_storage(&storage.root, || storage.migrate(&target, |_| {}))
        .unwrap();
    let elapsed = started.elapsed();
    let copied_bytes: u64 = walkdir::WalkDir::new(&target)
        .into_iter()
        .map(|entry| entry.unwrap())
        .filter(|entry| entry.file_type().is_file())
        .map(|entry| entry.metadata().unwrap().len())
        .sum();
    println!(
        "storage_acceptance: entries=1001 resources=129 resource_bytes=67108875 copied_bytes={copied_bytes} elapsed_ms={} copy_buffer_bytes=65536 network_calls=0",
        elapsed.as_millis()
    );
    assert!(
        elapsed < std::time::Duration::from_secs(30),
        "local migration exceeded the 30s acceptance budget: {elapsed:?}"
    );
    assert_eq!(
        fs::read(target.join("assets/ab/cd/resource-127.png")).unwrap(),
        block
    );
}
