use super::*;
use crate::sync::{Binding, SyncConnection};

fn remote(sync: &SyncConnection) -> Remote<'_> {
    let base = url::Url::parse("https://sync.example.test/").unwrap();
    Remote {
        sync,
        client_planning: true,
        seed_status: "ready".into(),
        image_gc: 1,
        image_public_registration: 1,
        binding: Binding {
            url: base.to_string(),
            instance_id: "instance".into(),
            epoch: "epoch".into(),
            device_id: "device".into(),
            paused: false,
            pause_reason: None,
        },
        token: "test-only".into(),
        base,
    }
}

fn fixture(size: usize, pins: usize) -> Feed {
    let copies = (0..size).map(|i|{
        let hash=format!("{i:064x}");
        let private = i<1622;
        json!({"id":format!("copy-{i:04}"),"backend":if private {"private"} else {"s3"},
            "scope":"scope","key":format!("key-{i}"),"generation":format!("g{i}"),
            "sha256":hash,"contentSha256":hash,"bytes":4096,"managed":true,"state":"live",
            "current":private,"createdAt":1,"createdEpoch":"epoch","dueAt":null,"publicUrl":null,"version":null})
    }).collect::<Vec<_>>();
    let protections = (0..pins)
        .map(|i| {
            json!({"sha256":copies[i]["sha256"],"reason":"backup",
        "owner":"device","created_at":1})
        })
        .collect::<Vec<_>>();
    let mut feed: Feed = serde_json::from_value(
        json!({"planningVersion":2,"capability":1,"roundId":"coord-1",
        "revision":1,"cursor":1,"copies":copies,"jobs":[],"candidates":[],"protections":protections,
        "dataTag":"instance:epoch:v2:1","expiryTag":"expiry-1","activeDevices":["device"]}),
    )
    .unwrap();
    feed.etag = Some("tag-1".into());
    feed
}

fn changes(db: &Workspace) -> u64 {
    db.read(|c| Ok(c.total_changes())).unwrap()
}

#[test]
fn reopens_only_a_complete_scoped_catalog_and_rolls_back_failed_replacements() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("sync.db");
    let sync = SyncConnection::new().unwrap();
    let mut server = remote(&sync);
    let mut feed = fixture(3, 2);
    feed.jobs = Arc::new(vec![
        json!({"id":"job","copy_id":"copy-0000","generation":"g0","round_id":"r",
        "executor":"device","state":"claimed","backup_verified":0,"created_at":2,"permit":"retire"}),
    ]);
    {
        let db = Workspace::open(&path).unwrap();
        apply(&db, "workspace", &server, &feed, None).unwrap();
    }
    let db = Workspace::open_existing(&path).unwrap();
    let restored = load(&db, "workspace", &server).unwrap().unwrap();
    assert_eq!(restored.feed.copies, feed.copies);
    assert_eq!(restored.feed.jobs, feed.jobs);
    assert_eq!(restored.feed.etag, feed.etag);
    assert!(restored.checkpoint.is_none());
    assert!(load(&db, "other", &server).unwrap().is_none());
    server.binding.device_id = "other".into();
    assert!(load(&db, "workspace", &server).unwrap().is_none());
    server = remote(&sync);
    server.binding.epoch = "other".into();
    assert!(load(&db, "workspace", &server).unwrap().is_none());
    server = remote(&sync);
    server.base.set_path("/other");
    assert!(load(&db, "workspace", &server).unwrap().is_none());
    server = remote(&sync);
    db.maintenance(|c| {
        c.execute(
            "UPDATE image_gc_remote SET payload_json='broken' WHERE copy_id='copy-0000'",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert!(load(&db, "workspace", &server).unwrap().is_none());
    apply(&db, "workspace", &server, &feed, None).unwrap();
    assert_eq!(
        load(&db, "workspace", &server).unwrap().unwrap().feed.jobs,
        feed.jobs
    );
    let mut bad = fixture(1, 0);
    bad.etag = Some("bad".into());
    bad.candidates.push(json!({"sha256":"invalid"}));
    assert!(apply(&db, "workspace", &server, &bad, None).is_err());
    assert_eq!(
        load(&db, "workspace", &server)
            .unwrap()
            .unwrap()
            .feed
            .copies,
        feed.copies
    );
    db.maintenance(|c| {
        c.execute("DELETE FROM sync_plan_protections", [])?;
        Ok(())
    })
    .unwrap();
    assert!(load(&db, "workspace", &server).unwrap().is_none());
    apply(&db, "workspace", &server, &feed, None).unwrap();
    db.maintenance(|c| {
        c.execute("DELETE FROM image_gc_remote WHERE copy_id='copy-0001'", [])?;
        Ok(())
    })
    .unwrap();
    assert!(load(&db, "workspace", &server).unwrap().is_none());
    apply(&db, "workspace", &server, &fixture(0, 0), None).unwrap();
    assert!(
        load(&db, "workspace", &server)
            .unwrap()
            .unwrap()
            .feed
            .copies
            .is_empty()
    );
    db.maintenance(|c| {
        c.execute(
            "UPDATE app_settings SET value='broken' WHERE key=?1",
            [CACHE_KEY],
        )?;
        Ok(())
    })
    .unwrap();
    assert!(load(&db, "workspace", &server).unwrap().is_none());
}

#[test]
fn reconciles_only_changed_rows_and_preserves_other_pin_owners() {
    let root = tempfile::tempdir().unwrap();
    let db = Workspace::open(&root.path().join("sync.db")).unwrap();
    let sync = SyncConnection::new().unwrap();
    let server = remote(&sync);
    let mut feed = fixture(4, 3);
    let mut extra = feed.protections[0].clone();
    extra["owner"] = json!("other");
    feed.protections.push(extra.clone());
    apply(&db, "w", &server, &feed, None).unwrap();
    let initial = changes(&db);
    apply(&db, "w", &server, &feed, None).unwrap();
    assert_eq!(changes(&db), initial);
    feed.data_delta = true;
    feed.data_tag = Some("instance:epoch:v2:2".into());
    feed.protections = vec![extra];
    feed.removed_protections.push(format!("{:064x}", 1));
    apply(&db, "w", &server, &feed, Some(&BTreeSet::new())).unwrap();
    db.read(|c| {
        let pins = c
            .prepare("SELECT owner FROM sync_plan_protections ORDER BY sha256")?
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        assert_eq!(pins, ["other", "device"]);
        Ok(())
    })
    .unwrap();
    let mut replacement = fixture(3, 1);
    let copies = Arc::make_mut(&mut replacement.copies);
    copies[0]["current"] = json!(false);
    copies[1]["state"] = json!("waiting");
    copies[1]["dueAt"] = json!(243);
    copies[2]["id"] = json!("replacement");
    apply(&db, "w", &server, &replacement, None).unwrap();
    db.read(|c| {
        assert_eq!(counts(c)?, (3, 0, 2, 1));
        assert_eq!(
            c.query_row(
                "SELECT count(*) FROM image_gc_remote WHERE copy_id IN ('copy-0002','copy-0003')",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            0
        );
        assert_eq!(
            c.query_row(
                "SELECT due_at FROM sync_plan_copies WHERE state='waiting'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            243
        );
        Ok(())
    })
    .unwrap();
    assert_eq!(
        load(&db, "w", &server).unwrap().unwrap().feed.copies,
        replacement.copies
    );
}

fn add_image_profile(db: &Workspace) {
    db.maintenance(|c| {
        c.execute("INSERT INTO storage_profiles VALUES('s','images','https://s3.example.test','test','bucket','','https://images.example.test','s')", [])?;
        Ok(())
    }).unwrap();
}

#[test]
fn adding_a_bucket_after_sync_invalidates_memory_and_disk_catalogs() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("sync.db");
    let sync = SyncConnection::new().unwrap();
    let server = remote(&sync);
    let mut feed = fixture(1, 0);
    let copy = &mut Arc::make_mut(&mut feed.copies)[0];
    copy["backend"] = json!("s3");
    copy["current"] = json!(false);
    copy["scope"] = json!(super::super::super::digest(
        b"https://s3.example.test\nbucket"
    ));
    {
        let db = Workspace::open(&path).unwrap();
        let scope = db.read(local_scope).unwrap();
        apply(&db, &scope, &server, &feed, None).unwrap();
        *sync.image_gc_feed.lock().unwrap() = load(&db, &scope, &server).unwrap();
        assert_eq!(verified_revision(&db, &server).unwrap(), Some(1));
        assert_eq!(
            db.read(|c| Ok(c
                .query_row("SELECT count(*) FROM image_public_copies", [], |r| r
                    .get::<_, i64>(0))?))
                .unwrap(),
            0
        );
        add_image_profile(&db);
        assert_eq!(verified_revision(&db, &server).unwrap(), None);
    }
    let db = Workspace::open_existing(&path).unwrap();
    let scope = db.read(local_scope).unwrap();
    assert!(load(&db, &scope, &server).unwrap().is_none());
    apply(&db, &scope, &server, &feed, None).unwrap();
    let mapped = db
        .read(|c| {
            Ok(c.query_row(
                "SELECT count(*) FROM image_public_copies p
        JOIN asset_locations l ON p.profile_id=l.storage_profile_id AND p.sha256=l.sha256
        WHERE p.id='copy-0000' AND p.profile_id='s' AND l.deleted_at IS NULL",
                [],
                |r| r.get::<_, i64>(0),
            )?)
        })
        .unwrap();
    assert_eq!(mapped, 1);
    assert!(load(&db, &scope, &server).unwrap().is_some());
}

#[test]
#[ignore = "run separately to measure file-backed image catalog latency"]
fn catalog_restart_and_incremental_write_budget() {
    let root = tempfile::tempdir().unwrap();
    let db = Workspace::open(&root.path().join("sync.db")).unwrap();
    let sync = SyncConnection::new().unwrap();
    let server = remote(&sync);
    let mut feed = fixture(1627, 1482);
    add_image_profile(&db);
    let scope = super::super::super::digest(b"https://s3.example.test\nbucket");
    for copy in &mut Arc::make_mut(&mut feed.copies)[1622..] {
        copy["scope"] = json!(scope);
    }
    let key = db.read(local_scope).unwrap();
    let before = changes(&db);
    let start = Instant::now();
    apply(&db, &key, &server, &feed, None).unwrap();
    println!(
        "catalog first {:.2}ms writes={}",
        start.elapsed().as_secs_f64() * 1000.,
        changes(&db) - before
    );
    assert_eq!(
        db.read(|c| Ok(
            c.query_row("SELECT count(*) FROM image_public_copies", [], |r| r
                .get::<_, i64>(0))?
        ))
        .unwrap(),
        5
    );
    let measure = |name: &str, budget: f64, operation: &mut dyn FnMut()| {
        let mut samples = Vec::new();
        let before = changes(&db);
        let reads = std::thread::scope(|scope| {
            let (stop, receiver) = std::sync::mpsc::channel::<()>();
            let (ready, started) = std::sync::mpsc::sync_channel(0);
            let db = &db;
            let probe = scope.spawn(move || {
                let mut latencies = Vec::new();
                ready.send(()).unwrap();
                while let Err(std::sync::mpsc::TryRecvError::Empty) = receiver.try_recv() {
                    let start = Instant::now();
                    db.read(crate::db::workspace_id).unwrap();
                    latencies.push(start.elapsed().as_secs_f64() * 1000.);
                    std::thread::yield_now();
                }
                latencies
            });
            started.recv().unwrap();
            for _ in 0..20 {
                let start = Instant::now();
                operation();
                samples.push(start.elapsed().as_secs_f64() * 1000.);
            }
            drop(stop);
            probe.join().unwrap()
        });
        let max_read = reads.iter().copied().fold(0., f64::max);
        println!(
            "catalog {name} concurrent reads={} max={max_read:.2}ms",
            reads.len()
        );
        let limit = if cfg!(debug_assertions) { 250. } else { 100. };
        assert!(!reads.is_empty() && max_read < limit);
        samples.sort_by(f64::total_cmp);
        let writes = changes(&db) - before;
        println!(
            "catalog {name} n=20 p50={:.2}ms p95={:.2}ms max={:.2}ms writes={writes}",
            samples[9], samples[18], samples[19]
        );
        let limit = if cfg!(debug_assertions) {
            budget
        } else {
            budget.min(50.)
        };
        assert!(samples[18] < limit, "{name} p95 exceeded {limit} ms");
        writes
    };
    assert_eq!(
        measure("restart", 250., &mut || {
            let key = db.read(local_scope).unwrap();
            let cached = load(&db, &key, &server).unwrap().unwrap();
            assert_eq!(cached.feed.copies.len(), 1627);
        }),
        0
    );
    assert_eq!(
        measure("repeated-full", 500., &mut || apply(
            &db, &key, &server, &feed, None
        )
        .unwrap()),
        0
    );
    feed.round_id = "coord-2".into();
    let before = changes(&db);
    apply(&db, &key, &server, &feed, None).unwrap();
    assert_eq!(changes(&db) - before, 1, "only the header may change");
    let ids = BTreeSet::from(["copy-0001".to_owned()]);
    feed.data_delta = true;
    feed.protections.clear();
    let writes = measure("delta", 100., &mut || {
        feed.revision += 1;
        feed.data_tag = Some(format!("instance:epoch:v2:{}", feed.revision));
        feed.etag = Some(format!("tag-{}", feed.revision));
        let mut copy = feed.copies[1].clone();
        copy["state"] = json!("waiting");
        copy["dueAt"] = json!(feed.revision);
        let mut incoming = Arc::new(vec![copy]);
        merge_catalog(&mut incoming, &feed.copies, &[]).unwrap();
        feed.copies = incoming;
        apply(&db, &key, &server, &feed, Some(&ids)).unwrap();
    });
    assert_eq!(
        writes,
        20 * 4,
        "one plan copy, remote payload, catalog key and header per delta"
    );
    assert_eq!(
        load(&db, &key, &server).unwrap().unwrap().feed.copies,
        feed.copies
    );
}
