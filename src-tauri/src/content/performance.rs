use super::*;
use crate::{assets::Assets, db::performance, sync::contents::benchmark_sync_receipt};
use rusqlite::wal::CheckpointMode;
use std::{
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

fn progress(db: &Workspace) -> (i32, i32, i64) {
    db.read(|conn| {
        // A concurrent PASSIVE checkpoint owns the checkpoint lock. A missed
        // sample must not count as evidence that the worker drained the WAL.
        let (frames, done) = match conn.wal_checkpoint_v2(Some("main"), CheckpointMode::NOOP) {
            Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) => (-1, -1),
            result => result?,
        };
        Ok((
            frames,
            done,
            conn.query_row("SELECT count(*) FROM pending_search", [], |r| r.get(0))?,
        ))
    })
    .unwrap()
}

fn run(inline: bool) -> i32 {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("stress.db");
    let db = Workspace::open(&path).unwrap();
    let assets = Assets::new(root.path().join("assets"), &db).unwrap();
    let mode = if inline { "inline" } else { "background" };
    let body = (0..96).map(|i| {
        format!("## {i} 编辑文稿和图片清理\n在后台同步期间验证全文搜索与本地自动保存。section-{i:04} markdown text\n")
    }).collect::<String>();
    let entry = db
        .create_external(
            Kind::Article,
            EntryPatch {
                title: Some("bench".into()),
                content_md: Some(body.clone()),
                status: Some("draft".into()),
                ..EntryPatch::default()
            },
        )
        .unwrap();
    db.write(|tx| {
        tx.execute_batch("INSERT INTO sync_binding(id,url,instance_id,epoch,device_id)
        VALUES(1,'http://127.0.0.1:1/','instance','epoch','device');
        UPDATE sync_plan_meta SET ready=1;
        UPDATE sync_progress SET capture=1,initialized=1;
        INSERT INTO jobs(id,kind,status,created_at,updated_at) VALUES('upload','upload','running',0,0);")?;
        Ok(())
    }).unwrap();
    performance::configure(&db, inline);
    let id = entry.row.id;
    let mut peak = 0;
    let mut burst = 0;
    let started = Instant::now();
    let (reads, mut writes) = thread::scope(|scope| {
        let (stop, done) = mpsc::channel();
        let workspace = &db;
        let entry_id = id.clone();
        let reader = scope.spawn(move || {
            performance::begin();
            let mut total = Vec::new();
            while done
                .recv_timeout(Duration::from_millis(2))
                .is_err_and(|e| e == mpsc::RecvTimeoutError::Timeout)
            {
                let start = Instant::now();
                workspace.get_entry(&entry_id).unwrap();
                total.push(start.elapsed());
            }
            let mut reads = performance::finish();
            reads.insert("probe_total", total);
            reads
        });
        performance::begin();
        for n in 1..=96 {
            let mut current = db.get_entry(&id).unwrap();
            current.fields.content_md = format!("{body}\nchanges{n:04}");
            db.save_entry(&id, current.version, current.fields, SaveMode::Auto)
                .unwrap();
            if n == 8 {
                burst = progress(&db).0;
            }
            benchmark_sync_receipt(&db, n).unwrap();
            if n % 4 == 0 {
                db.maintenance_named("upload.progress", |tx| {
                    tx.execute("UPDATE jobs SET updated_at=?1 WHERE id='upload'", [n])?;
                    Ok(())
                })
                .unwrap();
                assets.maintain_image_versions(&db, now()).unwrap();
            }
            if n % 12 == 0 && n < 96 {
                let page = db
                    .entries(Filter {
                        query: Some(format!("changes{n:04}")),
                        ..Filter::default()
                    })
                    .unwrap();
                assert_eq!(page.items[0].id, id);
            }
            peak = peak.max(progress(&db).0);
            thread::sleep(Duration::from_millis(4));
        }
        let writes = performance::finish();
        stop.send(()).unwrap();
        (reader.join().unwrap(), writes)
    });
    let elapsed = started.elapsed();
    let idle = Instant::now();
    if !inline {
        loop {
            let (frames, done, pending) = progress(&db);
            if frames >= 0 && frames == done && pending == 0 {
                break;
            }
            assert!(
                idle.elapsed() < Duration::from_secs(12),
                "stalled {frames} {done} {pending}"
            );
            thread::sleep(Duration::from_millis(20));
        }
    }
    let final_state = progress(&db);
    assert_eq!(final_state.2, 0);
    println!(
        "drive={} mode={mode} bytes={} elapsed={elapsed:.2?} idle={:.2?} first8_frames={burst} peak_sample={peak} final={final_state:?} wal_bytes={}",
        path.display(),
        body.len(),
        idle.elapsed(),
        std::fs::metadata(root.path().join("stress.db-wal"))
            .unwrap()
            .len()
    );
    assert_eq!(writes["receipt"].len(), 96);
    assert_eq!(writes["save"].len(), 96);
    assert!(!reads["read_wait"].is_empty());
    writes.insert("probe_total", reads["probe_total"].clone());
    writes.insert("probe_wait", reads["read_wait"].clone());
    writes.insert("probe_hold", reads["read_hold"].clone());
    for (label, mut sample) in writes {
        sample.sort_unstable();
        let pct = |p: usize| sample[(sample.len() * p).div_ceil(100) - 1].as_secs_f64() * 1000.;
        println!(
            "{mode} {label} n={} p50={:.3} p95={:.3} p99={:.3} max={:.3} ms",
            sample.len(),
            pct(50),
            pct(95),
            pct(99),
            pct(100)
        );
        if !inline {
            match label {
                "write" => assert!(pct(95) < 50. && pct(99) < 100.),
                "probe_wait" | "probe_total" => assert!(pct(99) < 50.),
                _ => {}
            }
        }
    }
    db.read(|c| {
        assert_eq!(
            c.query_row("SELECT count(*) FROM sync_dirty", [], |r| r
                .get::<_, i64>(0))?,
            0
        );
        assert_eq!(
            c.query_row(
                "SELECT sync_plan_entities.revision,sync_plan_meta.cursor FROM sync_plan_entities,sync_plan_meta
            WHERE entity_type='entry' AND entity_id=?1",
                [&id],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            )?,
            (96, 96)
        );
        c.execute(
            "INSERT INTO entries_fts(entries_fts,rank) VALUES('integrity-check',1)",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    burst
}

#[test]
#[ignore = "run in release mode with TEMP/TMP on each target drive"]
fn mixed_wal_latency_budget() {
    let baseline = run(true);
    let optimized = run(false);
    assert!(
        optimized > 0 && optimized < baseline,
        "expected fewer WAL frames during an edit burst"
    );
}

#[test]
#[ignore = "full pending queue; run in release mode"]
fn immediate_search_full_queue_budget() {
    let root = tempfile::tempdir().unwrap();
    let db = Workspace::open(&root.path().join("full.db")).unwrap();
    let ids = (0..8)
        .map(|i| {
            db.create_external(
                Kind::Article,
                EntryPatch {
                    title: Some(format!("article{i}")),
                    content_md: Some("original".into()),
                    status: Some("draft".into()),
                    ..EntryPatch::default()
                },
            )
            .unwrap()
            .row
            .id
        })
        .collect::<Vec<_>>();
    // Prevent time-based drains to reproduce the maximum pending depth.
    db.begin_exit();
    let body = "这是一个用于验证全文检索延迟的长段落，包含多次编辑后的内容。\n".repeat(320);
    for id in ids {
        let mut current = db.get_entry(&id).unwrap();
        current.fields.content_md = format!("{body}latestphrase 公众号\n排版技巧");
        db.save_entry(&id, current.version, current.fields, SaveMode::Auto)
            .unwrap();
    }
    assert_eq!(progress(&db).2, 8);
    performance::begin();
    let start = Instant::now();
    let results = db
        .entries(Filter {
            workspace_search: Some(WorkspaceSearch {
                text: "公众号排版".into(),
                case_sensitive: false,
                match_page: None,
            }),
            ..Filter::default()
        })
        .unwrap();
    let elapsed = start.elapsed();
    let samples = performance::finish();
    let longest = samples["read_hold"].iter().max().unwrap();
    println!(
        "8 pending bytes_each={} search={elapsed:.2?} max_hold={longest:.2?}",
        body.len()
    );
    assert_eq!(results.items.len(), 8);
    assert_eq!(progress(&db).2, 0);
    assert!(*longest < Duration::from_millis(100));
}
