use super::*;
use crate::sync::{ConnectWith, connect, create_access_key};
use std::io::Cursor;

#[tokio::test]
async fn expired_protection_does_not_block_refresh_and_completes_after_reupload() {
    use axum::{
        Json, Router,
        http::StatusCode,
        routing::{get, head, post},
    };
    use std::sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };
    for available in [true, false] {
        let root = tempfile::tempdir().unwrap();
        let db = Workspace::open(std::path::Path::new(":memory:")).unwrap();
        let asset_root = root.path().join("assets");
        let assets = Assets::new(asset_root.clone(), &db).unwrap();
        let mut encoded = Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(2, 3)
            .write_to(&mut encoded, image::ImageFormat::Png)
            .unwrap();
        let bytes = encoded.into_inner();
        let asset = assets.import_canvas(&db, "重新导入", &bytes).unwrap();
        let hash = super::super::digest(&bytes);
        let other = "f".repeat(64);
        db.maintenance(|tx| {
        tx.execute_batch("INSERT INTO sync_binding(id,url,instance_id,epoch,device_id) VALUES(1,'http://localhost/','instance','epoch','device');
            UPDATE sync_progress SET initialized=1,capture=1;")?;
        super::super::remember(tx, &super::super::Key { entity_type: super::super::Kind::Asset, entity_id: asset.clone() }, 1, false)?;
        for (hash, owner) in [(&hash, "expired-owner"), (&other, "other-owner")] {
            tx.execute("INSERT INTO sync_protection_outbox VALUES(?1,?2,'instance','epoch')", params![hash, owner])?;
        }
        Ok(())
    }).unwrap();
        db.write(|tx| {
        tx.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('a-linked','article','引用旧图','draft',?1,0,0),('b-unrelated','article','其他文章','draft','无图片正文',0,0)", [format!("![图](asset://{asset})")])?;
        crate::assets::references::sync_entry(tx, "a-linked", &format!("![图](asset://{asset})"))
    }).unwrap();
        let uploaded = Arc::new(AtomicBool::new(false));
        let protected = Arc::new(AtomicUsize::new(0));
        let pushed = Arc::new(AtomicUsize::new(0));
        let restores = Arc::new(AtomicUsize::new(0));
        let restored = uploaded.clone();
        let stored = uploaded.clone();
        let protected_count = protected.clone();
        let expired_hash = hash.clone();
        let expected_bytes = bytes.clone();
        let before_push = uploaded.clone();
        let push_count = pushed.clone();
        let restore_count = restores.clone();
        let feed_uploaded = uploaded.clone();
        let feed_hash = hash.clone();
        let app = Router::new()
        .route("/v1/sync/image-gc/restore", post(move |Json(input): Json<Value>| {
            restore_count.fetch_add(1, Ordering::SeqCst);
            let expired = input["sha256"] == expired_hash && !restored.load(Ordering::SeqCst);
            async move {
                if expired { (StatusCode::GONE, Json(json!({"error":"gc_recovery_expired"}))) }
                else { (StatusCode::OK, Json(json!({}))) }
            }
        }))
        .route("/v1/sync/image-gc/protect", post(move || {
            protected_count.fetch_add(1, Ordering::SeqCst);
            async { Json(json!({})) }
        }))
        .route("/v1/sync/image-gc", get(move || {
            let live = feed_uploaded.load(Ordering::SeqCst);
            let mut copies = vec![json!({"id":"expired-copy","sha256":feed_hash,"backend":"private","current":!live,"state":"expired"})];
            if live { copies.push(json!({"id":"new-copy","sha256":feed_hash,"backend":"private","current":true,"state":"live"})); }
            async move { Json(json!({"capability":1,"roundId":"round","revision":i64::from(live),
                "cursor":0,"copies":copies,"candidates":[],"jobs":[]})) }
        }))
        .route("/v1/blobs/{hash}", head(|| async { StatusCode::GONE }).put(move |body: axum::body::Bytes| {
            assert_eq!(body.as_ref(), expected_bytes);
            stored.store(true, Ordering::SeqCst);
            async { StatusCode::NO_CONTENT }
        }))
        .route("/v1/sync/push", post(move |Json(input): Json<Value>| {
            let operation = &input["operations"][0];
            let versions = operation["mutations"].as_array().unwrap().iter().map(|mutation| {
                if mutation["entityId"] == "a-linked" { assert!(before_push.load(Ordering::SeqCst)); }
                json!({"entityType":mutation["entityType"],"entityId":mutation["entityId"],"remoteRevision":1})
            }).collect::<Vec<_>>();
            let cursor = push_count.fetch_add(1, Ordering::SeqCst) + 1;
            async move { Json(json!({"results":[{"status":"applied","cursor":cursor,"versions":versions}]})) }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let sync = super::super::SyncConnection::new().unwrap();
        let mut remote = Remote {
            client_planning: false,
            seed_status: "ready".into(),
            image_gc: 1,
            image_public_registration: 0,
            sync: &sync,
            base: reqwest::Url::parse(&url).unwrap(),
            token: "isolated".into(),
            binding: crate::sync::Binding {
                url,
                instance_id: "instance".into(),
                epoch: "epoch".into(),
                device_id: "device".into(),
                paused: false,
                pause_reason: None,
            },
        };
        refresh(&db, &remote).await.unwrap();
        assert_eq!(protected.load(Ordering::SeqCst), 1);
        assert_eq!(
            db.read(|conn| Ok(conn.query_row(
                "SELECT owner FROM sync_protection_outbox",
                [],
                |r| r.get::<_, String>(0)
            )?))
            .unwrap(),
            "expired-owner"
        );
        let snapshot = db
            .read(|conn| super::super::images::snapshot(conn, &asset))
            .unwrap()
            .unwrap();
        if !available {
            let relative = snapshot.relative().unwrap().unwrap();
            std::fs::remove_file(asset_root.join(&relative)).unwrap();
            db.maintenance(|tx| {
            tx.execute("INSERT INTO image_version_cleanup(id,sha256,relative_path,bytes,state,created_at,due_at) VALUES('expired',?1,?2,?3,'expired',0,0)", params![hash,relative,bytes.len() as i64])?;
            Ok(())
        }).unwrap();
        }
        let restore_attempts = restores.load(Ordering::SeqCst);
        flush_local_protections(&db, &remote).await.unwrap();
        flush_local_protections(&db, &remote).await.unwrap();
        assert_eq!(restores.load(Ordering::SeqCst), restore_attempts);
        let (operation, _) = super::super::stage_outbox(&db).unwrap().unwrap();
        assert_eq!(operation.mutations.len(), 1);
        assert_eq!(operation.mutations[0].key.entity_id, "a-linked");
        remote.client_planning = true;
        let prepared = super::super::prepare_uploads(&db, &assets, &remote, &operation).await;
        if available {
            prepared.unwrap();
            assert_eq!(
                db.read(|conn| Ok(conn.query_row(
                    "SELECT size_bytes FROM sync_plan_blobs WHERE sha256=?1",
                    [&hash],
                    |r| r.get::<_, i64>(0)
                )?))
                .unwrap(),
                bytes.len() as i64
            );
        } else {
            assert_eq!(prepared.err().unwrap().code(), "SYNC_ASSET");
        }
        remote.client_planning = false;
        let mut steps = 0;
        while super::super::push_one(&db, &assets, &remote, 0)
            .await
            .unwrap()
        {
            steps += 1;
            assert!(steps <= 2);
        }
        assert_eq!(pushed.load(Ordering::SeqCst), if available { 2 } else { 1 });
        assert!(db.read(|conn| Ok(conn.query_row("SELECT EXISTS(SELECT 1 FROM sync_revisions WHERE entity_type='entry' AND entity_id='b-unrelated' AND revision=1)", [], |r| r.get::<_, bool>(0))?)).unwrap());
        refresh(&db, &remote).await.unwrap();
        if available {
            assert!(db.read(|conn| Ok(conn.query_row("SELECT EXISTS(SELECT 1 FROM image_gc_remote WHERE copy_id='new-copy' AND state='live' AND payload_json->>'$.current'=1)", [], |r| r.get::<_, bool>(0))?)).unwrap());
            refresh(&db, &remote).await.unwrap();
        }
        assert_eq!(
            protected.load(Ordering::SeqCst),
            if available { 2 } else { 1 }
        );
        assert_eq!(
            db.read(|conn| Ok(conn.query_row(
                "SELECT count(*) FROM sync_protection_outbox",
                [],
                |r| r.get::<_, i64>(0)
            )?))
            .unwrap(),
            i64::from(!available)
        );
        server.abort();
    }
}

#[tokio::test]
#[ignore = "requires an isolated fresh sync service from native-client.mjs"]
async fn rejected_public_registration_does_not_block_unrelated_article_sync() {
    let url = std::env::var("WCB_SYNC_TEST_URL").unwrap();
    let setup = std::env::var("WCB_SYNC_TEST_SETUP").unwrap();
    let root = tempfile::tempdir().unwrap();
    let db = Workspace::open(&root.path().join("content.db")).unwrap();
    let assets = Assets::new(root.path().join("assets"), &db).unwrap();
    let sync = super::super::SyncConnection::new().unwrap();
    let binding = connect(
        &db,
        &sync,
        &url,
        "Registration isolation",
        ConnectWith::Claim,
        &setup,
    )
    .await
    .unwrap();
    let instance = binding.instance_id.clone();
    let epoch = binding.epoch.clone();
    struct Key<'a>(&'a Workspace, crate::sync::Binding);
    impl Drop for Key<'_> {
        fn drop(&mut self) {
            let _ = self.1.key(self.0).unwrap().delete_credential();
        }
    }
    let _key = Key(&db, binding);
    async fn sync_once(db: &Workspace, assets: &Assets, sync: &super::super::SyncConnection) {
        super::super::run(db, assets, sync).await.unwrap();
        super::super::apply_received(db).unwrap();
    }
    async fn remote_state(url: &str) -> Value {
        reqwest::get(format!("{url}__test/registration-state"))
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    sync_once(&db, &assets, &sync).await;
    assets
        .configure(
            &db,
            Some(crate::assets::s3::Target {
                endpoint: url.trim_end_matches('/').into(),
                region: "auto".into(),
                bucket: "gc-bucket".into(),
                prefix: "isolation".into(),
                public_base: "https://images.example".into(),
            }),
            Some(crate::assets::s3::Secret {
                access_key: "test".into(),
                secret_key: "test-secret".into(),
            }),
            None,
        )
        .unwrap();
    struct StorageKey(String);
    impl Drop for StorageKey {
        fn drop(&mut self) {
            let _ = keyring::Entry::new("io.github.lifei6671.wechat-creator-workbench.s3", &self.0)
                .unwrap()
                .delete_credential();
        }
    }
    let _storage_key = StorageKey(
        db.read(|conn| {
            Ok(
                conn.query_row("SELECT credential_ref FROM storage_profiles", [], |r| {
                    r.get(0)
                })?,
            )
        })
        .unwrap(),
    );
    let profile = db
        .read(crate::assets::s3::Profile::active)
        .unwrap()
        .unwrap();
    let mut source_png = Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(8, 6)
        .write_to(&mut source_png, image::ImageFormat::Png)
        .unwrap();
    let source = assets
        .import_canvas(&db, "Original", source_png.get_ref())
        .unwrap();
    db.write(|conn| { conn.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('canvas-origin','article','Canvas','draft','',0,0)", [])?; Ok(()) }).unwrap();
    let project = crate::image_canvas::open_project(
        &db,
        &assets,
        "canvas-origin",
        &format!("asset://{source}"),
    )
    .await
    .unwrap();
    let mut asset_ids = Vec::new();
    for (copy, color) in [("00-rejected", 1), ("01-good", 2)] {
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            8,
            6,
            image::Rgba([color, 100, 20, 255]),
        ))
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
        let render = crate::db::id();
        let rendered = crate::image_canvas::prepare_render(
            &db,
            &assets,
            &render,
            project["id"].as_str().unwrap(),
            1,
            &json!({"format":"png","scale":1,"quality":0.9,"jpegBackground":"#ffffff"}),
            png.get_ref(),
        )
        .unwrap();
        crate::image_canvas::commit_render(&db, &render, None).unwrap();
        let asset = rendered["outputAssetId"].as_str().unwrap().to_owned();
        let hash = super::super::digest(png.get_ref());
        let key = format!("isolation/wcbgc-s3-{instance}-{epoch}-{copy}.png");
        let public_url = profile.target.public_url(&key);
        // Completed upload metadata is the persisted boundary under test here.
        db.maintenance(|conn| {
            conn.execute("INSERT INTO image_public_copies(id,sha256,profile_id,scope,object_key,generation,content_sha256,bytes,public_url,state,remote)
                VALUES(?1,?2,?3,?4,?5,?1,?2,?6,?7,'live',0)", params![copy,hash,profile.id,crate::assets::version_cleanup::s3::scope(&profile),key,png.get_ref().len() as i64,public_url])?;
            conn.execute("INSERT INTO image_public_registration VALUES(?1,?2,?3)", params![copy,instance,epoch])?;
            conn.execute("INSERT INTO asset_locations(sha256,storage_profile_id,object_key,public_url,uploaded_at,content_sha256) VALUES(?1,?2,?3,?4,1,?1)", params![hash,profile.id,key,public_url])?;
            conn.execute("INSERT INTO asset_urls VALUES(?1,?2,?3)",params![public_url,hash,profile.id])?;
            Ok(())
        }).unwrap();
        asset_ids.push(asset);
    }
    db.write(|conn| {
        let public: String = conn.query_row("SELECT public_url FROM image_public_copies WHERE id='00-rejected'", [], |r| r.get(0))?;
        let content = format!("![must not publish]({public})");
        conn.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('00-rejected-article','article','Rejected image','published',?1,0,0)", [&content])?;
        crate::assets::references::sync_entry(conn, "00-rejected-article", &content)?;
        conn.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('10-text','article','Independent text','draft','round-1',0,0)", [])?;
        Ok(())
    }).unwrap();
    sync_once(&db, &assets, &sync).await;
    // Reopen before the second round to test durable fault isolation.
    let reopened = Workspace::open(&root.path().join("content.db")).unwrap();
    let reopened_assets = Assets::new(root.path().join("assets"), &reopened).unwrap();
    for round in 1..=2 {
        if round == 2 {
            reopened
                .write(|conn| {
                    conn.execute(
                        "UPDATE entries SET content_md='round-2' WHERE id='10-text'",
                        [],
                    )?;
                    Ok(())
                })
                .unwrap();
            sync_once(&reopened, &reopened_assets, &sync).await;
        }
        let state = remote_state(&url).await;
        let articles = state["articles"].as_array().unwrap();
        assert!(
            !articles
                .iter()
                .any(|entry| entry["entity_id"] == "00-rejected-article")
        );
        let text = articles
            .iter()
            .find(|entry| entry["entity_id"] == "10-text")
            .unwrap();
        let payload: Value = serde_json::from_str(text["payload_json"].as_str().unwrap()).unwrap();
        assert_eq!(payload["contentMd"], format!("round-{round}"));
        assert_eq!(
            state["attempts"]["00-rejected"], 1,
            "Permanent rejection must not be retried automatically"
        );
        assert_eq!(
            state["attempts"]["01-good"], 1,
            "The next registration must not be blocked"
        );
    }
    reopened_assets
        .maintain_image_versions(&reopened, crate::db::now())
        .unwrap();
    reopened.read(|conn| {
        assert_eq!(conn.query_row("SELECT count(*) FROM image_public_registration WHERE copy_id='00-rejected'", [], |r| r.get::<_,i64>(0))?, 1);
        assert_eq!(conn.query_row("SELECT count(*) FROM image_public_registration WHERE copy_id='01-good'", [], |r| r.get::<_,i64>(0))?, 0);
        assert!(conn.query_row("SELECT EXISTS(SELECT 1 FROM sync_issues WHERE entity_type='entry' AND entity_id='00-rejected-article' AND reason LIKE 'SYNC_IMAGE_REGISTRATION:%')", [], |r| r.get::<_,bool>(0))?);
        let hash: String = conn.query_row("SELECT sha256 FROM assets WHERE id=?1", [&asset_ids[0]], |r| r.get(0))?;
        assert!(crate::assets::version_cleanup::scan_remote(conn, crate::db::now())?.files.iter().find(|f| f.sha256 == hash).unwrap()
            .reasons.iter().any(|reason| matches!(reason,crate::assets::version_cleanup::Protection::Public)));
        Ok(())
    }).unwrap();
    assert!(
        reopened_assets
            .read_canvas_original(&reopened, &format!("asset://{}", asset_ids[0]))
            .await
            .is_ok()
    );
    let repaired_content = reopened
        .write(|conn| {
            let public: String = conn.query_row(
                "SELECT public_url FROM image_public_copies WHERE id='01-good'",
                [],
                |r| r.get(0),
            )?;
            let content = format!("![valid replacement]({public})");
            conn.execute(
                "UPDATE entries SET content_md=?1 WHERE id='00-rejected-article'",
                [&content],
            )?;
            crate::assets::references::sync_entry(conn, "00-rejected-article", &content)?;
            Ok(content)
        })
        .unwrap();
    sync_once(&reopened, &reopened_assets, &sync).await;
    let state = remote_state(&url).await;
    let repaired = state["articles"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["entity_id"] == "00-rejected-article")
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(repaired["payload_json"].as_str().unwrap()).unwrap()["contentMd"],
        repaired_content
    );
    assert_eq!(state["attempts"]["00-rejected"], 1);
}

#[tokio::test]
#[ignore = "requires the isolated native-client S3 emulator"]
async fn r2_upload_ignores_sync_outage_and_registers_safely_after_reopen() {
    let url = std::env::var("WCB_SYNC_TEST_URL").unwrap();
    let setup = std::env::var("WCB_SYNC_TEST_SETUP").unwrap();
    let root = tempfile::tempdir().unwrap();
    let db_path = root.path().join("sync.db");
    let db = Workspace::open(&db_path).unwrap();
    let assets_path = root.path().join("assets");
    let assets = Assets::new(assets_path.clone(), &db).unwrap();
    let sync = super::super::SyncConnection::new().unwrap();
    let binding = connect(
        &db,
        &sync,
        &url,
        "Offline uploads",
        ConnectWith::Claim,
        &setup,
    )
    .await
    .unwrap();
    assets
        .configure(
            &db,
            Some(crate::assets::s3::Target {
                endpoint: url.trim_end_matches('/').into(),
                region: "auto".into(),
                bucket: "gc-bucket".into(),
                prefix: "offline".into(),
                public_base: format!("{}gc-bucket", url),
            }),
            Some(crate::assets::s3::Secret {
                access_key: "test".into(),
                secret_key: "test-secret".into(),
            }),
            None,
        )
        .unwrap();
    let profile: String = db
        .read(|conn| {
            Ok(
                conn.query_row("SELECT credential_ref FROM storage_profiles", [], |r| {
                    r.get(0)
                })?,
            )
        })
        .unwrap();
    struct Keys<'a>(&'a Workspace, crate::sync::Binding, String);
    impl Drop for Keys<'_> {
        fn drop(&mut self) {
            let _ = self.1.key(self.0).unwrap().delete_credential();
            let _ = keyring::Entry::new("io.github.lifei6671.wechat-creator-workbench.s3", &self.2)
                .unwrap()
                .delete_credential();
        }
    }
    let _keys = Keys(&db, binding, profile);
    sync_once(&db, &assets, &sync).await.unwrap();
    let mut png = Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(8, 6)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let original = assets
        .import_canvas(&db, "Original", png.get_ref())
        .unwrap();
    db.write(|conn| {
        conn.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('article','article','Article','draft','',0,0)", [])?;
        Ok(())
    }).unwrap();
    let project =
        crate::image_canvas::open_project(&db, &assets, "article", &format!("asset://{original}"))
            .await
            .unwrap();
    let mut outputs = Vec::new();
    for index in 0..8 {
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            8,
            6,
            image::Rgba([index + 1, 100, 20, 255]),
        ))
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
        let render = crate::db::id();
        let output = crate::image_canvas::prepare_render(
            &db,
            &assets,
            &render,
            project["id"].as_str().unwrap(),
            1,
            &json!({"format":"png","scale":1,"quality":0.9,"jpegBackground":"#ffffff"}),
            png.get_ref(),
        )
        .unwrap();
        crate::image_canvas::commit_render(&db, &render, None).unwrap();
        db.write(|conn| {
            conn.execute(
                "UPDATE image_renders SET created_at=?2 WHERE id=?1",
                params![render, crate::db::now() - 40 * 86400000 + index as i64],
            )?;
            Ok(())
        })
        .unwrap();
        outputs.push(output["outputAssetId"].as_str().unwrap().to_owned());
    }
    db.write(|conn| {
        let content = format!("![kept](asset://{})", outputs[0]);
        conn.execute(
            "UPDATE entries SET content_md=?1,status='published' WHERE id='article'",
            [&content],
        )?;
        crate::assets::references::sync_entry(conn, "article", &content)?;
        Ok(())
    })
    .unwrap();
    async fn control(url: &str, action: &str) {
        reqwest::Client::new()
            .post(format!("{url}__test/{action}"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
    }
    async fn stats(url: &str) -> Value {
        reqwest::get(format!("{url}__test/upload-stats"))
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    async fn sync_once(
        db: &Workspace,
        assets: &Assets,
        sync: &super::super::SyncConnection,
    ) -> Result<()> {
        super::super::run(db, assets, sync).await?;
        super::super::apply_received(db)?;
        Ok(())
    }
    // Reproduce an older client's cloud reservation whose commit has not arrived.
    let profile = db
        .read(crate::assets::s3::Profile::active)
        .unwrap()
        .unwrap();
    let legacy_data = assets
        .read_canvas_original(&db, &format!("asset://{}", outputs[3]))
        .await
        .unwrap();
    let legacy_hash = super::super::digest(&legacy_data);
    let prefix = db
        .read(|conn| {
            Ok(profile.target.key(
                &crate::db::workspace_id(conn)?,
                &format!("wcbgc/{}/", profile.id),
            ))
        })
        .unwrap();
    let scope = crate::assets::version_cleanup::s3::scope(&profile);
    let legacy = super::super::image_public_request(
        &db,
        "public/reserve",
        json!({
            "sha256":legacy_hash,"contentSha256":legacy_hash,"scope":scope,"prefix":prefix,
            "bytes":legacy_data.len(),"format":"png"
        }),
    )
    .await
    .unwrap()
    .unwrap();
    db.maintenance(|conn| {
        conn.execute("INSERT INTO image_public_copies(id,sha256,profile_id,scope,object_key,generation,content_sha256,bytes,public_url,state,remote)
            VALUES(?1,?2,?3,?4,?5,?6,?2,?7,?8,'uploading',1)",
            params![legacy["copyId"].as_str().unwrap(),legacy_hash,profile.id,scope,legacy["key"].as_str().unwrap(),legacy["generation"].as_str().unwrap(),legacy_data.len() as i64,profile.target.public_url(legacy["key"].as_str().unwrap())])?;
        Ok(())
    }).unwrap();
    control(&url, "upload-offline").await;
    for asset in std::iter::once(&original).chain(outputs.iter()) {
        crate::assets::version_cleanup::s3::acceptance_upload(&assets, &db, asset)
            .await
            .unwrap();
    }
    let state = stats(&url).await;
    assert_eq!(
        state["syncRequests"], 0,
        "Uploading must not contact the unavailable sync service"
    );
    assert_eq!(state["puts"], 9);
    assert_eq!(state["deletes"], 0);
    let links: Vec<(String, String)> = db
        .read(|conn| {
            let mut query =
                conn.prepare("SELECT sha256,public_url FROM asset_locations ORDER BY sha256")?;
            Ok(query
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?)
        })
        .unwrap();
    assert_eq!(links.len(), 9);
    // A separate workspace connection must recover the queue from persisted state.
    let reopened = Workspace::open(&db_path).unwrap();
    let reopened_assets = Assets::new(assets_path, &reopened).unwrap();
    let pending = |workspace: &Workspace| {
        workspace
            .read(|conn| {
                Ok(
                    conn.query_row("SELECT count(*) FROM image_public_registration", [], |r| {
                        r.get::<_, i64>(0)
                    })?,
                )
            })
            .unwrap()
    };
    assert_eq!(pending(&reopened), 8);
    assert_eq!(
        sync_once(&reopened, &reopened_assets, &sync)
            .await
            .unwrap_err()
            .code(),
        "SYNC_HTTP"
    );
    reopened_assets
        .maintain_image_versions(&reopened, crate::db::now())
        .unwrap();
    reopened_assets
        .maintain_public_versions(&reopened)
        .await
        .unwrap();
    assert_eq!(pending(&reopened), 8);
    assert_eq!(stats(&url).await["deletes"], 0);
    control(&url, "upload-online").await;
    control(&url, "upload-legacy").await;
    sync_once(&reopened, &reopened_assets, &sync).await.unwrap();
    assert_eq!(
        pending(&reopened),
        8,
        "Older servers must leave new objects protected"
    );
    control(&url, "upload-current").await;
    assert_eq!(
        sync.meta(&url::Url::parse(&url).unwrap())
            .await
            .unwrap()
            .image_public_registration,
        1
    );
    let ready = reopened.read(|conn| {
        let mut query = conn.prepare("SELECT c.state,c.remote,p.instance_id=b.instance_id,p.epoch=b.epoch FROM image_public_registration p JOIN image_public_copies c ON c.id=p.copy_id CROSS JOIN sync_binding b")?;
        Ok(query.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,bool>(1)?,r.get::<_,bool>(2)?,r.get::<_,bool>(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?)
    }).unwrap();
    assert!(
        ready.iter().all(|row| row.0 == "live" && row.2 && row.3),
        "{ready:?}"
    );
    reopened.write(|conn| {
        let content = format!("![older upload](asset://{})", outputs[3]);
        conn.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('older-reference','article','Recovered upload','draft',?1,0,0)", [&content])?;
        crate::assets::references::sync_entry(conn, "older-reference", &content)
    }).unwrap();
    let pin_hash: String = reopened
        .read(|conn| {
            Ok(conn.query_row(
                "SELECT sha256 FROM assets WHERE id=?1",
                [&outputs[2]],
                |r| r.get(0),
            )?)
        })
        .unwrap();
    reqwest::Client::new()
        .post(format!("{url}__test/upload-pause-registration"))
        .json(&json!({"sha256":pin_hash}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let (registered, ()) = tokio::join!(sync_once(&reopened, &reopened_assets, &sync), async {
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while stats(&url).await["registrationWaiting"] != true {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        reopened
            .write(|conn| {
                conn.execute(
                    "INSERT INTO image_version_protection VALUES(?1,'external','',0)",
                    [&pin_hash],
                )?;
                Ok(())
            })
            .unwrap();
        control(&url, "upload-release-registration").await;
    });
    registered.unwrap();
    assert_eq!(
        pending(&reopened),
        1,
        "A pin added during registration must remain durably queued"
    );
    for _ in 0..2 {
        sync_once(&reopened, &reopened_assets, &sync).await.unwrap();
    }
    assert!(
        reopened
            .read(|conn| Ok(conn.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM sync_dirty)",
                [],
                |r| r.get::<_, bool>(0)
            )?))
            .unwrap()
    );
    let remaining = reopened.read(|conn| {
        let mut query = conn.prepare("SELECT c.id,c.state,c.sha256 FROM image_public_registration p JOIN image_public_copies c ON c.id=p.copy_id")?;
        Ok(query.query_map([], |r| Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?)
    }).unwrap();
    assert_eq!(pending(&reopened), 0, "{remaining:?}");
    assert_eq!(
        stats(&url).await["puts"],
        9,
        "Metadata retry must not upload another physical object"
    );
    for (hash, public) in &links {
        let actual: String = reopened
            .read(|conn| {
                Ok(conn.query_row(
                    "SELECT public_url FROM asset_locations WHERE sha256=?1",
                    [hash],
                    |r| r.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(
            &actual, public,
            "Registration must preserve the delivered URL"
        );
    }
    control(&url, "gc-s3-due").await;
    for _ in 0..8 {
        sync_once(&reopened, &reopened_assets, &sync).await.unwrap();
    }
    reopened_assets
        .maintain_public_versions(&reopened)
        .await
        .unwrap();
    let unused = reopened
        .read(|conn| {
            let hash: String = conn.query_row(
                "SELECT sha256 FROM assets WHERE id=?1",
                [&outputs[1]],
                |r| r.get(0),
            )?;
            Ok(serde_json::to_value(
                crate::assets::version_cleanup::scan_remote(conn, crate::db::now())?
                    .files
                    .into_iter()
                    .filter(|f| f.sha256 == hash)
                    .collect::<Vec<_>>(),
            )
            .unwrap())
        })
        .unwrap();
    assert_eq!(
        stats(&url).await["deletes"],
        1,
        "Only the unused old render is eligible: {unused}"
    );
    for asset in [&original, &outputs[0], &outputs[2]] {
        let public: String = reopened.read(|conn| Ok(conn.query_row("SELECT l.public_url FROM asset_locations l JOIN assets a ON a.sha256=l.sha256 WHERE a.id=?1", [asset], |r| r.get(0))?)).unwrap();
        assert!(reqwest::get(public).await.unwrap().status().is_success());
    }
    // A waiting remote generation can be replaced from independent S3 bytes
    // even while sync is disconnected, rate limited or failing.
    for status in [500, 429] {
        let (copy,old,asset)=reopened.read(|conn|Ok(conn.query_row("SELECT c.id,c.public_url,a.id FROM image_public_copies c JOIN assets a ON a.sha256=c.sha256 JOIN asset_locations l ON l.sha256=c.sha256 AND l.object_key=c.object_key WHERE c.remote=1 AND c.state IN ('live','waiting') ORDER BY c.id LIMIT 1",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?)))?)).unwrap();
        reopened
            .maintenance(|conn| {
                conn.execute(
                    "UPDATE image_public_copies SET state='waiting' WHERE id=?1",
                    [copy],
                )?;
                Ok(())
            })
            .unwrap();
        reqwest::get(format!("{url}__test/upload-offline?status={status}"))
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        let svg = format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40"><text>{status}</text><animate attributeName="opacity" values="0;1" dur="1s"/></svg>"#);
        let id = reopened_assets.import(&reopened, "animated.svg", svg.as_bytes()).unwrap();
        let local = format!("asset://{id}");
        assert_eq!(reopened_assets.read(&reopened, &local).await.unwrap(), svg.as_bytes());
        crate::assets::version_cleanup::s3::acceptance_upload(&reopened_assets, &reopened, &id)
            .await
            .unwrap();
        let public = reopened_assets.public_image(&reopened, &local).await.unwrap();
        assert!(public.ends_with(".svg"));
        let response = reqwest::get(public).await.unwrap().error_for_status().unwrap();
        assert_eq!(response.headers()["content-type"], "image/svg+xml");
        assert_eq!(response.bytes().await.unwrap().as_ref(), svg.as_bytes());
        let delivered = crate::assets::version_cleanup::protect_external(
            &reopened,
            &reopened_assets,
            &format!("![export]({old})"),
        )
        .await
        .unwrap();
        assert!(!delivered.contains(&old));
        assert_eq!(stats(&url).await["syncRequests"], 0);
        let current=reopened.read(|conn|Ok(conn.query_row("SELECT public_url FROM asset_locations WHERE sha256=(SELECT sha256 FROM assets WHERE id=?1)",[&asset],|r|r.get::<_,String>(0))?)).unwrap();
        assert!(delivered.contains(&current));
        assert!(reqwest::get(&current).await.unwrap().status().is_success());
        reopened.write(|conn|{conn.execute("UPDATE entries SET content_md='offline edit still saves' WHERE id='older-reference'",[])?;Ok(())}).unwrap();
        control(&url, "upload-online").await;
        for _ in 0..3 {
            sync_once(&reopened, &reopened_assets, &sync).await.unwrap();
        }
        assert_eq!(pending(&reopened), 0);
    }
}

#[tokio::test]
#[ignore = "requires an isolated fresh sync service from native-client.mjs"]
async fn sync_reuses_one_gc_feed_and_defers_changed_or_stale_rounds() {
    let url = std::env::var("WCB_SYNC_TEST_URL").unwrap();
    let setup = std::env::var("WCB_SYNC_TEST_SETUP").unwrap();
    let root = tempfile::tempdir().unwrap();
    let db = Workspace::open(&root.path().join("sync.db")).unwrap();
    let assets = Assets::new(root.path().join("assets"), &db).unwrap();
    let sync = super::super::SyncConnection::new().unwrap();
    let binding = connect(
        &db,
        &sync,
        &url,
        "GC request budget",
        ConnectWith::Claim,
        &setup,
    )
    .await
    .unwrap();
    struct Key<'a>(&'a Workspace, crate::sync::Binding);
    impl Drop for Key<'_> {
        fn drop(&mut self) {
            self.1.key(self.0).unwrap().delete_credential().unwrap();
        }
    }
    let _key = Key(&db, binding);
    async fn requests(url: &str) -> Vec<String> {
        reqwest::get(format!("{url}__test/gc-requests"))
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    let mut png = Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(32, 24)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    assets
        .import_canvas(&db, "GC cache source", png.get_ref())
        .unwrap();
    super::super::run(&db, &assets, &sync).await.unwrap();
    super::super::run(&db, &assets, &sync).await.unwrap();
    requests(&url).await;
    let idle = vec!["GET /v1/sync/image-gc"];
    let acknowledged = idle.clone();
    for _ in 0..2 {
        super::super::run(&db, &assets, &sync).await.unwrap();
        assert_eq!(requests(&url).await, idle);
    }
    async fn trace(url: &str) -> Vec<Value> {
        reqwest::get(format!("{url}__test/gc-trace"))
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    trace(&url).await;
    // A fresh client must revalidate the disk snapshot before publishing it.
    let sync = super::super::SyncConnection::new().unwrap();
    let remote = Remote::open(&db, &sync).await.unwrap();
    assert_eq!(verified_revision(&db, &remote).unwrap(), None);
    trace(&url).await;
    super::super::run(&db, &assets, &sync).await.unwrap();
    assert!(verified_revision(&db, &remote).unwrap().is_some());
    assert_eq!(requests(&url).await, idle);
    let unchanged = trace(&url).await;
    let conditional = unchanged
        .iter()
        .find(|request| request["path"] == "/v1/sync/image-gc")
        .unwrap();
    assert_eq!(conditional["status"], 304);
    assert!(conditional["known"].is_string());
    assert!(
        unchanged
            .iter()
            .filter(|request| request["path"] == "/v1/meta")
            .count()
            == 1
    );
    assert_eq!(
        unchanged
            .iter()
            .filter(|request| request["path"] == "/v1/sync/pull")
            .count(),
        0
    );
    for status in [429, 500] {
        let sync = super::super::SyncConnection::new().unwrap();
        reqwest::get(format!("{url}__test/gc-fail?status={status}"))
            .await
            .unwrap()
            .error_for_status()
            .unwrap();
        assert_eq!(
            super::super::run(&db, &assets, &sync)
                .await
                .unwrap_err()
                .code(),
            "SYNC_HTTP"
        );
        assert!(
            trace(&url)
                .await
                .iter()
                .any(|request| request["status"] == status)
        );
        assert!(sync.image_gc_feed.lock().unwrap().is_none());
        db.set_setting("gc-outage-local-save", &status).unwrap();
        assert_eq!(
            db.setting::<i32>("gc-outage-local-save").unwrap(),
            Some(status)
        );
        requests(&url).await;
    }
    db.write(|conn| {
        conn.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('changed','article','Changed','draft','body',0,0)", [])?;
        Ok(())
    }).unwrap();
    super::super::run(&db, &assets, &sync).await.unwrap();
    // The ordinary push changed the cursor: defer GC instead of fetching again
    // or claiming that the pre-sync barrier covers the new round.
    assert_eq!(requests(&url).await, vec!["GET /v1/sync/image-gc"]);
    super::super::run(&db, &assets, &sync).await.unwrap();
    assert_eq!(requests(&url).await, acknowledged);
    trace(&url).await;
    let previous = sync
        .image_gc_feed
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .feed
        .clone();
    assert!(!previous.copies.is_empty());
    db.write(|conn| {
        conn.execute(
            "UPDATE entries SET content_md='body changed' WHERE id='changed'",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    super::super::run(&db, &assets, &sync).await.unwrap();
    requests(&url).await;
    super::super::run(&db, &assets, &sync).await.unwrap();
    assert_eq!(requests(&url).await, acknowledged);
    let updated = sync
        .image_gc_feed
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .feed
        .clone();
    assert_ne!(previous.round_id, updated.round_id);
    assert!(Arc::ptr_eq(&previous.copies, &updated.copies));
    assert!(Arc::ptr_eq(&previous.jobs, &updated.jobs));
    assert!(
        trace(&url)
            .await
            .iter()
            .any(|request| request["dataUnchanged"] == true)
    );
    let mut second_png = Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(33, 25)
        .write_to(&mut second_png, image::ImageFormat::Png)
        .unwrap();
    assets
        .import_canvas(&db, "Second cache source", second_png.get_ref())
        .unwrap();
    let sync = super::super::SyncConnection::new().unwrap();
    super::super::run(&db, &assets, &sync).await.unwrap();
    requests(&url).await;
    let sync = super::super::SyncConnection::new().unwrap();
    super::super::run(&db, &assets, &sync).await.unwrap();
    requests(&url).await;
    let delta = sync
        .image_gc_feed
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .feed
        .clone();
    assert_eq!(delta.copies.len(), previous.copies.len() + 1);
    assert!(
        delta
            .copies
            .iter()
            .any(|copy| copy["id"] == previous.copies[0]["id"])
    );
    assert!(
        trace(&url)
            .await
            .iter()
            .any(|request| request["dataDelta"] == true && request["returnedCopies"] == 1)
    );
    reqwest::get(format!("{url}__test/gc-stale-next-checkpoint"))
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    super::super::run(&db, &assets, &sync).await.unwrap();
    assert_eq!(requests(&url).await, acknowledged);
    super::super::run(&db, &assets, &sync).await.unwrap();
    assert_eq!(requests(&url).await, acknowledged);
    reqwest::get(format!("{url}__test/gc-legacy"))
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    super::super::run(&db, &assets, &sync).await.unwrap();
    trace(&url).await;
    super::super::run(&db, &assets, &sync).await.unwrap();
    let legacy = trace(&url).await;
    let feed = legacy
        .iter()
        .find(|request| request["path"] == "/v1/sync/image-gc")
        .unwrap();
    assert_eq!(feed["status"], 200);
    assert!(feed["known"].is_null());
}

#[test]
fn delta_catalog_replaces_and_removes_objects_and_reuses_unchanged_storage() {
    let original = Arc::new(vec![
        json!({"id":"a","state":"live"}),
        json!({"id":"b","state":"live"}),
    ]);
    let mut unchanged = Arc::new(Vec::new());
    merge_catalog(&mut unchanged, &original, &[]).unwrap();
    assert!(Arc::ptr_eq(&unchanged, &original));
    let mut delta = Arc::new(vec![
        json!({"id":"a","state":"retired"}),
        json!({"id":"c","state":"live"}),
    ]);
    merge_catalog(&mut delta, &original, &["b".into()]).unwrap();
    assert_eq!(
        *delta,
        vec![
            json!({"id":"a","state":"retired"}),
            json!({"id":"c","state":"live"})
        ]
    );
    assert_eq!(original[0]["state"], "live");
    assert!(merge_catalog(&mut Arc::new(vec![json!({"state":"live"})]), &original, &[]).is_err());
}

#[test]
fn retained_expiry_hints_expire_and_follow_the_current_binding_and_snapshot() {
    let job = json!({"expiryCheck":{"stamp":"snapshot","retryAt":200}});
    assert!(expiry_retained(&job, Some("snapshot"), 199));
    assert!(!expiry_retained(&job, Some("snapshot"), 200));
    assert!(!expiry_retained(&job, Some("changed"), 199));
    assert!(!expiry_retained(&job, None, 199));
    assert!(!expiry_retained(
        &json!({"restored_copy_id":"replacement","expiryCheck":{"stamp":"snapshot","retryAt":200}}),
        Some("snapshot"),
        199
    ));
    let root = tempfile::tempdir().unwrap();
    let db = Workspace::open(&root.path().join("hints.db")).unwrap();
    let until = crate::db::now() + 60000;
    db.write(|conn| {
        conn.execute_batch("INSERT INTO sync_binding(id,url,instance_id,epoch,device_id) VALUES(1,'https://sync.example.test','instance','epoch','device')")?;
        conn.execute("INSERT INTO image_gc_remote(copy_id,sha256,state,instance_id,epoch,payload_json) VALUES('copy',?1,'retired','instance','epoch',?2)",params!["a".repeat(64),json!({"job":{"expiryCheck":{"stamp":"snapshot","retryAt":until}}}).to_string()])?;
        Ok(())
    }).unwrap();
    db.set_setting(
        "sync-image-expiry",
        &(
            "https://sync.example.test",
            "instance",
            "epoch",
            "device",
            "snapshot",
        ),
    )
    .unwrap();
    assert!(retained_public_expiry(&db, "copy").unwrap());
    db.set_setting(
        "sync-image-expiry",
        &(
            "https://sync.example.test",
            "instance",
            "epoch",
            "device",
            "changed",
        ),
    )
    .unwrap();
    assert!(!retained_public_expiry(&db, "copy").unwrap());
    db.set_setting(
        "sync-image-expiry",
        &(
            "https://other.example.test",
            "instance",
            "epoch",
            "device",
            "snapshot",
        ),
    )
    .unwrap();
    assert!(!retained_public_expiry(&db, "copy").unwrap());
}

#[tokio::test]
#[ignore = "requires an isolated fresh sync service from native-client.mjs"]
async fn automatic_private_cleanup_between_devices_restores_an_offline_pending_reference() {
    let url = std::env::var("WCB_SYNC_TEST_URL").unwrap();
    let setup = std::env::var("WCB_SYNC_TEST_SETUP").unwrap();
    let root = tempfile::tempdir().unwrap();
    let a = Workspace::open(&root.path().join("a.db")).unwrap();
    let b = Workspace::open(&root.path().join("b.db")).unwrap();
    let a_assets = Assets::new(root.path().join("assets-a"), &a).unwrap();
    let b_assets = Assets::new(root.path().join("assets-b"), &b).unwrap();
    let sync = super::super::SyncConnection::new().unwrap();
    let first = connect(&a, &sync, &url, "GC A", ConnectWith::Claim, &setup)
        .await
        .unwrap();
    let access = create_access_key(&a, &sync).await.unwrap();
    let second = connect(&b, &sync, &url, "GC B", ConnectWith::Join, &access)
        .await
        .unwrap();
    struct Credentials<'a>(&'a Workspace, super::super::super::Binding);
    impl Drop for Credentials<'_> {
        fn drop(&mut self) {
            let _ = self.1.key(self.0).unwrap().delete_credential();
        }
    }
    let _first = Credentials(&a, first);
    let _second = Credentials(&b, second);
    let mut original = Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(8, 6)
        .write_to(&mut original, image::ImageFormat::Png)
        .unwrap();
    let source = a_assets
        .import_canvas(&a, "原图", original.get_ref())
        .unwrap();
    a.write(|conn|{conn.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('article','article','原图','draft',?1,0,0)",[format!("![原图](asset://{source})")])?;crate::assets::references::sync_entry(conn,"article",&format!("![原图](asset://{source})"))}).unwrap();
    let project =
        crate::image_canvas::open_project(&a, &a_assets, "article", &format!("asset://{source}"))
            .await
            .unwrap();
    let project_id = project["id"].as_str().unwrap();
    let mut expected = std::collections::BTreeMap::new();
    for index in 0..8 {
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            8,
            6,
            image::Rgba([index + 1, 40, 90, 255]),
        ))
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
        let render = crate::db::id();
        let result = crate::image_canvas::prepare_render(
            &a,
            &a_assets,
            &render,
            project_id,
            1,
            &json!({"format":"png","scale":1,"quality":0.9,"jpegBackground":"#ffffff"}),
            png.get_ref(),
        )
        .unwrap();
        crate::image_canvas::commit_render(&a, &render, None).unwrap();
        let output = result["outputAssetId"].as_str().unwrap().to_owned();
        a.write(|conn| {
            conn.execute(
                "UPDATE image_renders SET created_at=?2 WHERE id=?1",
                params![render, crate::db::now() - 40 * 86400000 + index as i64],
            )?;
            Ok(())
        })
        .unwrap();
        expected.insert(output, png.into_inner());
    }
    super::super::exchange(&a, &a_assets, &sync).await.unwrap();
    super::super::apply_received(&a).unwrap();
    super::super::exchange(&b, &b_assets, &sync).await.unwrap();
    super::super::apply_received(&b).unwrap();
    super::maintain(&a, &a_assets, &sync).await.unwrap();
    let remote = Remote::open(&a, &sync).await.unwrap();
    let feed: Feed =
        super::super::response(remote.request(Method::GET, "v1/sync/image-gc").unwrap())
            .await
            .unwrap();
    let candidates = feed
        .copies
        .iter()
        .filter(|c| c["backend"] == "private" && c["state"] == "waiting")
        .collect::<Vec<_>>();
    assert_eq!(candidates.len(), 3);
    let target = candidates[0]["sha256"].as_str().unwrap();
    let output = b
        .read(|conn| {
            Ok(
                conn.query_row("SELECT id FROM assets WHERE sha256=?1", [target], |r| {
                    r.get::<_, String>(0)
                })?,
            )
        })
        .unwrap();
    reqwest::Client::new()
        .post(format!("{}__test/gc-due", url))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    super::maintain(&a, &a_assets, &sync).await.unwrap(); // proposal
    super::maintain(&b, &b_assets, &sync).await.unwrap(); // B's durable barrier and ACK
    super::maintain(&a, &a_assets, &sync).await.unwrap(); // A's ACK and cloud admission
    // B edits after acknowledging the barrier, before the admitted old-key deletion.
    b.write(|conn|{conn.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('offline','article','离线草稿','draft',?1,0,0)",[format!("![旧版](asset://{output})")])?;crate::assets::references::sync_entry(conn,"offline",&format!("![旧版](asset://{output})"))}).unwrap();
    let (frozen, generations) = super::super::stage_outbox(&b).unwrap().unwrap();
    let stale = Remote::open(&b, &sync).await.unwrap();
    let wire = super::super::prepare_uploads(&b, &b_assets, &stale, &frozen)
        .await
        .unwrap();
    for _ in 0..4 {
        super::maintain(&a, &a_assets, &sync).await.unwrap();
    }
    let retired: Feed =
        super::super::response(remote.request(Method::GET, "v1/sync/image-gc").unwrap())
            .await
            .unwrap();
    assert!(
        retired
            .copies
            .iter()
            .any(|copy| copy["sha256"] == target && copy["state"] == "retired")
    );
    assert_eq!(
        a.read(|conn| Ok(
            conn.query_row("SELECT count(*) FROM image_renders", [], |r| r
                .get::<_, i64>(0))?
        ))
        .unwrap(),
        8
    );
    b.maintenance(|tx| {
        tx.execute(
            "DELETE FROM sync_plan_entities WHERE entity_type='image_project'",
            [],
        )?;
        tx.execute("UPDATE sync_plan_meta SET cursor=0", [])?;
        Ok(())
    })
    .unwrap();
    // Its prepared request still came from the pre-admission GC catalog. A fresh
    // state number alone must never authorize these old-generation references.
    let result = super::super::planning::push(&b, &b_assets, &stale, &frozen, &wire)
        .await
        .unwrap();
    assert_eq!(result.status, "applied");
    assert!(
        b.read(|tx| Ok(tx.query_row(
            "SELECT count(*) FROM sync_plan_entities WHERE entity_type='image_project'",
            [],
            |r| r.get::<_, i64>(0)
        )?))
        .unwrap()
            > 0,
        "Mirror catch-up must use its own cursor even when native progress is ahead"
    );
    b.write(|tx| super::super::apply_outcome(tx, &frozen, &generations, &result))
        .unwrap();
    super::super::exchange(&b, &b_assets, &sync).await.unwrap();
    super::super::apply_received(&b).unwrap();
    let bytes = b_assets
        .read_canvas_original(&b, &format!("asset://{output}"))
        .await
        .unwrap();
    assert_eq!(bytes, *expected.get(&output).unwrap());
    let restored: Feed =
        super::super::response(remote.request(Method::GET, "v1/sync/image-gc").unwrap())
            .await
            .unwrap();
    let new = restored
        .copies
        .iter()
        .find(|copy| copy["sha256"] == target && copy["current"] == true)
        .unwrap();
    assert_eq!(new["state"], "live");
    assert_ne!(new["id"], candidates[0]["id"]);
    super::super::exchange(&a, &a_assets, &sync).await.unwrap();
    super::super::apply_received(&a).unwrap();
    assert!(
        a.read(|conn| Ok(conn.query_row(
            "SELECT content_md FROM entries WHERE id='offline'",
            [],
            |r| r.get::<_, String>(0)
        )?))
        .unwrap()
        .contains(&output)
    );
}

#[tokio::test]
#[ignore = "requires the isolated sync service and S3 emulator"]
async fn managed_s3_remote_retirement_converges_before_another_device_exports() {
    let url = std::env::var("WCB_SYNC_TEST_URL").unwrap();
    let setup = std::env::var("WCB_SYNC_TEST_SETUP").unwrap();
    let base = url.trim_end_matches('/');
    let root = tempfile::tempdir().unwrap();
    let a = Workspace::open(&root.path().join("a.db")).unwrap();
    let b = Workspace::open(&root.path().join("b.db")).unwrap();
    let a_assets = Assets::new(root.path().join("a-assets"), &a).unwrap();
    let b_assets = Assets::new(root.path().join("b-assets"), &b).unwrap();
    let sync = super::super::SyncConnection::new().unwrap();
    let first = connect(&a, &sync, &url, "Public A", ConnectWith::Claim, &setup)
        .await
        .unwrap();
    let access = create_access_key(&a, &sync).await.unwrap();
    let second = connect(&b, &sync, &url, "Public B", ConnectWith::Join, &access)
        .await
        .unwrap();
    struct Keys<'a>(&'a Workspace, super::super::super::Binding);
    impl Drop for Keys<'_> {
        fn drop(&mut self) {
            let _ = self.1.key(self.0).unwrap().delete_credential();
            if let Ok(ids) = self.0.read(|conn| {
                let mut q = conn.prepare("SELECT credential_ref FROM storage_profiles")?;
                Ok(q.query_map([], |r| r.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?)
            }) {
                for id in ids {
                    let _ =
                        keyring::Entry::new("io.github.lifei6671.wechat-creator-workbench.s3", &id)
                            .unwrap()
                            .delete_credential();
                }
            }
        }
    }
    let _a = Keys(&a, first);
    let _b = Keys(&b, second);
    for (db, assets) in [(&a, &a_assets), (&b, &b_assets)] {
        assets
            .configure(
                db,
                Some(crate::assets::s3::Target {
                    endpoint: base.into(),
                    region: "auto".into(),
                    bucket: "gc-bucket".into(),
                    prefix: "integration".into(),
                    public_base: format!("{base}/gc-bucket"),
                }),
                Some(crate::assets::s3::Secret {
                    access_key: "test".into(),
                    secret_key: "test-secret".into(),
                }),
                Some(crate::assets::upload_format::UploadOptions {
                    quality: crate::assets::upload_format::Quality::Standard,
                    ..Default::default()
                }),
            )
            .unwrap();
    }
    let mut png = Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(8, 6)
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let source = a_assets.import_canvas(&a, "原图", png.get_ref()).unwrap();
    a.write(|conn|{conn.execute("INSERT INTO entries(id,kind,title,status,content_md,created_at,updated_at) VALUES('article','article','原图','draft',?1,0,0)",[format!("![原图](asset://{source})")])?;crate::assets::references::sync_entry(conn,"article",&format!("![原图](asset://{source})"))}).unwrap();
    let project =
        crate::image_canvas::open_project(&a, &a_assets, "article", &format!("asset://{source}"))
            .await
            .unwrap();
    let mut output = String::new();
    for index in 0..8 {
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
            8,
            6,
            image::Rgba([index + 1, 100, 20, 255]),
        ))
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
        let render = crate::db::id();
        let result = crate::image_canvas::prepare_render(
            &a,
            &a_assets,
            &render,
            project["id"].as_str().unwrap(),
            1,
            &json!({"format":"png","scale":1,"quality":0.9,"jpegBackground":"#ffffff"}),
            png.get_ref(),
        )
        .unwrap();
        crate::image_canvas::commit_render(&a, &render, None).unwrap();
        a.write(|conn| {
            conn.execute(
                "UPDATE image_renders SET created_at=?2 WHERE id=?1",
                params![render, crate::db::now() - 40 * 86400000 + index as i64],
            )?;
            Ok(())
        })
        .unwrap();
        if index == 0 {
            output = result["outputAssetId"].as_str().unwrap().to_owned();
        }
    }
    crate::assets::version_cleanup::s3::acceptance_upload(&a_assets, &a, &output)
        .await
        .unwrap();
    let (copy, old, hash, content) = a
        .read(|conn| {
            Ok(conn.query_row(
                "SELECT id,public_url,sha256,content_sha256 FROM image_public_copies",
                [],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                },
            )?)
        })
        .unwrap();
    assert_ne!(hash, content);
    super::super::run(&a, &a_assets, &sync).await.unwrap();
    super::super::apply_received(&a).unwrap();
    // The initial seed has no GC feed; its next normal round adopts the upload.
    super::super::run(&a, &a_assets, &sync).await.unwrap();
    super::super::exchange(&b, &b_assets, &sync).await.unwrap();
    super::super::apply_received(&b).unwrap();
    assert!(
        b.read(|conn| Ok(conn.query_row(
            "SELECT state IN ('live','waiting') FROM image_public_copies WHERE id=?1",
            [&copy],
            |r| r.get::<_, bool>(0)
        )?))
        .unwrap()
    );
    super::maintain(&a, &a_assets, &sync).await.unwrap();
    super::maintain(&b, &b_assets, &sync).await.unwrap();
    reqwest::Client::new()
        .post(format!("{base}/__test/gc-s3-due"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    for _ in 0..8 {
        super::maintain(&a, &a_assets, &sync).await.unwrap();
        super::maintain(&b, &b_assets, &sync).await.unwrap();
    }
    a_assets.maintain_public_versions(&a).await.unwrap();
    super::refresh(&b, &Remote::open(&b, &sync).await.unwrap()).await.unwrap();
    assert_eq!(
        b.read(|conn| Ok(conn.query_row(
            "SELECT state FROM image_public_copies WHERE id=?1",
            [&copy],
            |r| r.get::<_, String>(0)
        )?))
        .unwrap(),
        "removed"
    );
    let delivered =
        crate::assets::version_cleanup::protect_external(&b, &b_assets, &format!("![旧版]({old})"))
            .await
            .unwrap();
    assert!(!delivered.contains(&old));
    let current = b
        .read(|conn| {
            Ok(conn.query_row(
                "SELECT public_url FROM asset_locations WHERE sha256=?1 AND deleted_at IS NULL",
                [&hash],
                |r| r.get::<_, String>(0),
            )?)
        })
        .unwrap();
    assert!(delivered.contains(&current));
    let bytes = reqwest::get(&current)
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .bytes()
        .await
        .unwrap();
    assert_eq!(super::super::digest(&bytes), content);
    assert_eq!(
        reqwest::get(&old).await.unwrap().status(),
        reqwest::StatusCode::NOT_FOUND
    );
    // Reconcile an independently completed S3 replacement with the actual
    // legacy restoration state machine, including a lost successful receipt.
    register_public_uploads(&b, &Remote::open(&b, &sync).await.unwrap())
        .await
        .unwrap();
    let job = b
        .read(|conn| {
            Ok(conn.query_row(
                "SELECT payload_json->>'$.job.id' FROM image_gc_remote WHERE copy_id=?1",
                [&copy],
                |r| r.get::<_, String>(0),
            )?)
        })
        .unwrap();
    reqwest::Client::new()
        .post(format!("{base}/__test/legacy-public-restoration"))
        .json(&json!({"jobId":job}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let legacy = Remote::open(&b, &sync).await.unwrap();
    assert!(!legacy.client_planning);
    assert_eq!(
        flush_local_protections(&b, &legacy)
            .await
            .unwrap_err()
            .code(),
        "SYNC_HTTP"
    );
    flush_local_protections(&b, &legacy).await.unwrap();
    assert_eq!(
        b.read(|conn| Ok(conn.query_row(
            "SELECT count(*) FROM image_public_restore_outbox",
            [],
            |r| r.get::<_, i64>(0)
        )?))
        .unwrap(),
        0
    );
    reqwest::get(format!("{base}/__test/current-public-restoration"))
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    super::refresh(&a, &Remote::open(&a, &sync).await.unwrap())
        .await
        .unwrap();
    assert_eq!(
        a.read(|conn| Ok(conn.query_row(
            "SELECT state FROM image_public_copies WHERE id=?1",
            [&copy],
            |r| r.get::<_, String>(0)
        )?))
        .unwrap(),
        "superseded"
    );
    assert!(
        a.read(|conn| Ok(conn.query_row(
            "SELECT deleted_at IS NULL FROM asset_locations WHERE sha256=?1",
            [&hash],
            |r| r.get::<_, bool>(0)
        )?))
        .unwrap()
    );
    for _ in 0..3 {
        super::maintain(&a, &a_assets, &sync).await.unwrap();
        super::maintain(&b, &b_assets, &sync).await.unwrap();
    }
    let jobs: Vec<String> = reqwest::Client::new()
        .post(format!("{base}/__test/gc-expiry-queue"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    for _ in 0..8 {
        super::maintain(&a, &a_assets, &sync).await.unwrap();
        super::maintain(&b, &b_assets, &sync).await.unwrap();
    }
    let states: Vec<Value> = reqwest::get(format!("{base}/__test/gc-expiry-status"))
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        states.iter().find(|job| job["id"] == jobs[0]).unwrap()["state"],
        "retired"
    );
    assert_eq!(
        states.iter().find(|job| job["id"] == jobs[1]).unwrap()["state"],
        "expired"
    );
    let expired=a.read(|conn|Ok(conn.query_row("SELECT a.relative_path FROM assets a JOIN image_gc_remote g ON g.sha256=a.sha256 WHERE g.payload_json->>'$.job.id'=?1 AND g.payload_json->>'$.backend'='private'",[&jobs[1]],|r|r.get::<_,String>(0))?)).unwrap();
    std::fs::remove_file(root.path().join("a-assets").join(expired)).unwrap();
    a.maintenance(|conn| {
        conn.execute("DELETE FROM image_gc_remote", [])?;
        conn.execute(
            "UPDATE sync_binding SET paused=1,pause_reason='backup_restored'",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    super::super::stage_recovery(&a, &sync).await.unwrap();
    let recovery = super::super::recovery_remote(&a, &sync).await.unwrap();
    super::super::prepare_rebuild_image_projects(&a, &a_assets, &recovery)
        .await
        .unwrap();
}
