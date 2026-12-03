use super::*;
use crate::sync::{Binding, SyncConnection};
use std::time::Instant;

#[test]
fn plain_text_and_unchanged_asset_links_do_not_invalidate_image_roots() {
    let root = tempfile::tempdir().unwrap();
    let db = Workspace::open(&root.path().join("workspace.db")).unwrap();
    let assets = Assets::new(root.path().join("assets"), &db).unwrap();
    let asset = assets.import_canvas(&db, "Image", &png()).unwrap();
    let markdown = format!("![image](asset://{asset})");
    db.write(|tx|{tx.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('article','article','Article','draft',?1,0,0)",[&markdown])?;crate::assets::references::sync_entry(tx,"article",&markdown)}).unwrap();
    let revisions = || {
        db.read(|tx| {
            Ok(tx.query_row(
                "SELECT revision,local_revision,image_session_size() FROM sync_plan_meta",
                [],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                },
            )?)
        })
        .unwrap()
    };
    db.maintenance(|tx| {
        tx.execute(
            "INSERT INTO sync_plan_entities VALUES('entry','article',1,?1,NULL,0)",
            [json!({"contentMd":markdown,"assetIds":[asset]}).to_string()],
        )?;
        Ok(())
    })
    .unwrap();
    let before = revisions();
    db.write(|tx|{let text=format!("new paragraph\n{markdown}");tx.execute("UPDATE entries SET content_md=?1,title='New title',version=version+1 WHERE id='article'",[&text])?;crate::assets::references::sync_entry(tx,"article",&text)?;
        tx.execute("UPDATE sync_plan_entities SET revision=revision+1,payload_json=json_set(payload_json,'$.contentMd',?1)",[&text])?;Ok(())}).unwrap();
    assert_eq!(
        revisions(),
        before,
        "Identical image links must not rebuild either graph or grow undo pins"
    );
    db.write(|tx| {
        tx.execute(
            "UPDATE entries SET cover_asset_id=?1 WHERE id='article'",
            [asset],
        )?;
        Ok(())
    })
    .unwrap();
    assert!(revisions().1 > before.1);
}

#[test]
#[ignore = "requires isolated process CPU and memory measurement"]
fn client_planner_resource_budget_and_idle_cache() {
    for size in [754, 1508] {
        let root = tempfile::tempdir().unwrap();
        let db = Workspace::open(&root.path().join("workspace.db")).unwrap();
        let sync = SyncConnection::new().unwrap();
        let binding = Binding {
            url: "https://sync.example.test/".into(),
            instance_id: "instance".into(),
            epoch: "epoch".into(),
            device_id: "device".into(),
            paused: false,
            pause_reason: None,
        };
        let remote = Remote {
            client_planning: true,
            seed_status: "ready".into(),
            image_gc: 1,
            image_public_registration: 1,
            sync: &sync,
            base: url::Url::parse(&binding.url).unwrap(),
            token: "test-only".into(),
            binding,
        };
        let render_count = size / 8;
        let original_count = size - render_count;
        let old = crate::db::now() - 40 * 86400000i64;
        let png = png();
        let mut copies = Vec::new();
        db.maintenance(|tx|{
            tx.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('article','article','Article','draft','',0,0)",[])?;
            for i in 0..size {
                let id=format!("asset-{i}");let mut bytes=png.clone();bytes.extend_from_slice(&(i as u64).to_le_bytes());let hash=super::super::super::digest(&bytes);
                let derived=i>=original_count;let n=i-original_count.min(i);let source=derived.then(||format!("image-render:render-{n}"));
                tx.execute("INSERT INTO assets(id,sha256,mime_type,kind,bytes,created_at,name,width,height,source_key) VALUES(?1,?2,'image/png','original',?3,0,?1,1,1,?4)",params![id,hash,bytes.len() as i64,source])?;
                let payload=json!({"sha256":hash,"sourceKey":source,"bytes":bytes.len(),"kind":"original"});
                tx.execute("INSERT INTO sync_plan_entities VALUES('asset',?1,1,?2,NULL,0)",params![id,payload.to_string()])?;
                copies.push(json!({"id":format!("copy-{i}"),"backend":"private","scope":"test","key":format!("key-{i}"),"generation":format!("generation-{i}"),"sha256":hash,"contentSha256":hash,"bytes":bytes.len(),"managed":derived,"state":"live","current":true,"createdAt":old,"createdEpoch":"epoch","dueAt":null}));
                if derived {
                    let project=format!("project-{}",n/12);let render=format!("render-{n}");
                    tx.execute("INSERT OR IGNORE INTO image_projects(id,origin_entry_id,base_asset_id,scene_json,created_at,updated_at) VALUES(?1,'article','asset-0','{}',0,0)",[&project])?;
                    tx.execute("INSERT INTO image_renders VALUES(?1,?2,'{}','scene',?3,'[\"asset-0\"]','{}','test',?4)",params![render,project,id,old+n as i64])?;
                    let payload=json!({"projectId":project,"outputAssetId":id,"assetIds":["asset-0"],"createdAt":old+n as i64});
                    tx.execute("INSERT INTO sync_plan_entities VALUES('image_render',?1,1,?2,NULL,0)",params![render,payload.to_string()])?;
                }
            }
            Ok(())
        }).unwrap();
        let feed:Feed=serde_json::from_value(json!({"planningVersion":2,"capability":1,"roundId":"test","revision":1,"cursor":0,"copies":copies,"jobs":[],"candidates":[],"dataTag":"test:1"})).unwrap();
        db.maintenance(|tx| import(tx, &feed, None)).unwrap();
        let cold = Instant::now();
        let plan = decisions(&db, &remote, &feed).unwrap();
        let cold_ms = cold.elapsed().as_secs_f64() * 1000.;
        assert!(!plan.intents.is_empty());
        assert!(cold_ms < 1500., "Cold {size}-asset graph took {cold_ms}ms");
        let before = db.read(|tx| Ok(tx.total_changes())).unwrap();
        let view = db
            .read(|tx| {
                Ok(tx.query_row(
                    "SELECT sql FROM sqlite_schema WHERE name='sync_plan_live_hashes'",
                    [],
                    |r| r.get::<_, String>(0),
                )?)
            })
            .unwrap();
        db.maintenance(|tx| {
            tx.execute_batch("DROP VIEW sync_plan_live_hashes")?;
            Ok(())
        })
        .unwrap();
        let mut latencies = Vec::new();
        for _ in 0..1000 {
            let started = Instant::now();
            let repeated = decisions(&db, &remote, &feed).unwrap();
            assert_eq!(repeated.intents.len(), plan.intents.len());
            latencies.push(started.elapsed().as_secs_f64() * 1000.);
        }
        latencies.sort_by(f64::total_cmp);
        assert!(
            latencies[989] < 20.,
            "Idle planner p99 exceeded 20ms: {}",
            latencies[989]
        );
        assert_eq!(
            db.read(|tx| Ok(tx.total_changes())).unwrap(),
            before,
            "No-change cycles must not write local plans"
        );
        db.maintenance(|tx| {
            tx.execute_batch(&view)?;
            Ok(())
        })
        .unwrap();
        let mut delegated = feed.clone();
        delegated.active_devices = vec!["device".into(), "old-executor".into()];
        delegated.data_tag = Some("test:delegated".into());
        let copies = Arc::make_mut(&mut delegated.copies);
        let target = copies.iter_mut().find(|c| c["managed"] == true).unwrap();
        target["state"] = json!("waiting");
        target["dueAt"] = json!(0);
        let copy_id = target["id"].as_str().unwrap().to_owned();
        let generation = target["generation"].clone();
        delegated.jobs = Arc::new(vec![
            json!({"id":"delegated-job","copy_id":copy_id,"generation":generation,"round_id":"round","executor":"old-executor","state":"claimed","backup_verified":0,"created_at":0,"removed_at":null,"expires_at":null,"error":null,"restored_copy_id":null,"permit":"retire"}),
        ]);
        db.maintenance(|tx| import(tx, &delegated, None)).unwrap();
        let warm = decisions(&db, &remote, &delegated).unwrap();
        assert!(!warm.proposals.iter().any(|p| p["copyId"] == copy_id));
        delegated.active_devices = vec!["device".into()];
        delegated.data_unchanged = true;
        db.maintenance(|tx| import(tx, &delegated, None)).unwrap();
        let resumed = decisions(&db, &remote, &delegated).unwrap();
        assert!(
            resumed.proposals.iter().any(|p| p["copyId"] == copy_id),
            "Device revocation must invalidate cached executor decisions without entity or catalog changes"
        );
        db.maintenance(|tx|{tx.execute("INSERT INTO backup_asset_manifests VALUES('scope','unknown.sqlite','unverified',0)",[])?;Ok(())}).unwrap();
        assert!(
            decisions(&db, &remote, &delegated)
                .unwrap()
                .retire
                .is_empty(),
            "Unknown backup manifests must invalidate warm cleanup decisions"
        );
        db.maintenance(|tx| {
            tx.execute("DELETE FROM backup_asset_manifests", [])?;
            tx.execute("INSERT INTO app_settings VALUES('backup_target','{}')", [])?;
            Ok(())
        })
        .unwrap();
        assert!(
            decisions(&db, &remote, &delegated)
                .unwrap()
                .retire
                .is_empty(),
            "New backup targets must conservatively retain history before their inventory is known"
        );
        db.maintenance(|tx| {
            tx.execute("DELETE FROM app_settings WHERE key='backup_target'", [])?;
            tx.execute(
                "INSERT INTO app_settings VALUES('asset-backup-state:unknown','false')",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        assert!(
            decisions(&db, &remote, &delegated)
                .unwrap()
                .retire
                .is_empty()
        );
        db.maintenance(|tx| {
            tx.execute(
                "UPDATE app_settings SET value='true' WHERE key='asset-backup-state:unknown'",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        assert!(
            decisions(&db, &remote, &delegated)
                .unwrap()
                .retire
                .contains(&copy_id),
            "Resolving unknown backup inventory must release the cached conservative decision"
        );
        println!(
            "CLIENT_PLANNER_RESOURCE {{\"assets\":{size},\"coldMs\":{cold_ms},\"idleP50Ms\":{},\"idleP99Ms\":{},\"idleCalls\":1000,\"idleWrites\":0}}",
            latencies[499], latencies[989]
        );
    }
}

fn png() -> Vec<u8> {
    let mut bytes = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(2, 3)
        .write_to(&mut bytes, image::ImageFormat::Png)
        .unwrap();
    bytes.into_inner()
}
