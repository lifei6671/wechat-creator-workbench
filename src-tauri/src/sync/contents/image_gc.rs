use super::{Operation, Remote, progress};
use crate::{
    assets::{
        Assets,
        version_cleanup::{Protection, scan_remote},
    },
    db::{AppError, Result, Workspace},
};
use reqwest::Method;
use rusqlite::params;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

const REGISTRATION_REJECTED: &str = "SYNC_GC_IDENTITY";
mod client_plan;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Feed {
    #[serde(default)]
    planning_version: u32,
    #[serde(default)]
    active_devices: Vec<String>,
    #[serde(default)]
    plan: Option<Value>,
    #[serde(default)]
    plans: Vec<Value>,
    #[serde(default)]
    protections: Vec<Value>,
    #[serde(default)]
    removed_protections: Vec<String>,
    capability: u32,
    round_id: String,
    revision: i64,
    pub(super) cursor: i64,
    copies: Arc<Vec<Value>>,
    candidates: Vec<Value>,
    jobs: Arc<Vec<Value>>,
    data_tag: Option<String>,
    expiry_tag: Option<String>,
    #[serde(skip)]
    etag: Option<String>,
    #[serde(default)]
    data_unchanged: bool,
    #[serde(default)]
    data_delta: bool,
    #[serde(default)]
    removed_copies: Vec<String>,
    #[serde(default)]
    removed_jobs: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct CachedFeed {
    workspace: String,
    server: url::Url,
    identity: (String, String, String),
    etag: String,
    feed: Feed,
    checkpoint: Option<Arc<CheckpointAck>>,
}

struct CheckpointAck {
    etag: String,
    roots: BTreeSet<String>,
}

impl CachedFeed {
    fn matches(&self, workspace: &str, remote: &Remote<'_>) -> bool {
        self.workspace == workspace
            && self.server == remote.base
            && self.identity
                == (
                    remote.binding.instance_id.clone(),
                    remote.binding.epoch.clone(),
                    remote.binding.device_id.clone(),
                )
    }
}

pub(super) fn verified_revision(db: &Workspace, remote: &Remote<'_>) -> Result<Option<i64>> {
    let workspace = db.read(crate::db::workspace_id)?;
    Ok(remote
        .sync
        .image_gc_feed
        .lock()
        .expect("image GC cache lock poisoned")
        .as_ref()
        .filter(|c| c.matches(&workspace, remote))
        .map(|c| c.feed.revision))
}

async fn post(remote: &Remote<'_>, route: &str, input: Value) -> Result<Value> {
    super::response(
        remote
            .request(Method::POST, &format!("v1/sync/image-gc/{route}"))?
            .json(&input),
    )
    .await
}

fn valid_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

// The durable barrier is installed before the complete scan and checkpoint. Later writes
// stay local until the ordinary push fence admits their references or restoration succeeds.
#[cfg(test)]
pub(super) async fn maintain(
    db: &Workspace,
    _assets: &Assets,
    sync: &super::SyncConnection,
) -> Result<()> {
    let remote = Remote::open(db, sync).await?;
    maintain_mode(db, &remote, true).await.map(|_| ())
}
pub(super) async fn refresh(db: &Workspace, remote: &Remote<'_>) -> Result<Option<Feed>> {
    maintain_mode(db, remote, false).await
}
async fn maintain_mode(db: &Workspace, remote: &Remote<'_>, ack: bool) -> Result<Option<Feed>> {
    if remote.image_gc != 1 {
        return Ok(None);
    }
    if !progress(db)?.0 && remote.sync.meta(&remote.base).await?.seed_status != "ready" {
        return Ok(None);
    }
    // Complete older reservations before their hashes can participate in a push.
    register_public_uploads(db, remote).await?;
    flush_local_protections(db, remote).await?;
    let feed = read_feed(db, remote).await?;
    if ack {
        super::planning::ensure(db, remote).await?;
        acknowledge(db, remote, &feed).await?;
    }
    Ok(Some(feed))
}

pub(super) async fn refresh_remote(db: &Workspace, remote: &Remote<'_>, ack: bool) -> Result<()> {
    if remote.image_gc != 1 {
        return Ok(());
    }
    let feed = read_feed(db, remote).await?;
    if ack {
        acknowledge(db, remote, &feed).await?;
    }
    Ok(())
}

pub(super) async fn maintain_fetched(
    db: &Workspace,
    remote: &Remote<'_>,
    feed: Option<Feed>,
) -> Result<()> {
    if let Some(feed) = feed {
        acknowledge(db, remote, &feed).await?;
    }
    Ok(())
}

fn public_upload_protected(conn: &rusqlite::Connection, hash: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM image_version_protection WHERE sha256=?1)
        OR EXISTS(SELECT 1 FROM asset_public_protection WHERE sha256=?1)",
        [hash],
        |r| r.get(0),
    )?)
}

async fn register_public_uploads(db: &Workspace, remote: &Remote<'_>) -> Result<()> {
    if remote.image_public_registration != 1 {
        return Ok(());
    }
    let uploads = db.read(|conn| {
        let mut query = conn.prepare("SELECT c.id,c.sha256,c.content_sha256,c.scope,c.object_key,c.generation,c.bytes,c.public_url,c.object_version
            FROM image_public_registration p JOIN image_public_copies c ON c.id=p.copy_id
            WHERE p.instance_id=?1 AND p.epoch=?2 AND c.state IN ('live','waiting') AND c.error IS NOT ?3 ORDER BY p.copy_id LIMIT 32")?;
        Ok(query.query_map(params![remote.binding.instance_id,remote.binding.epoch,REGISTRATION_REJECTED], |r| {
            Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,json!({
                "copyId":r.get::<_,String>(0)?,"sha256":r.get::<_,String>(1)?,
                "contentSha256":r.get::<_,String>(2)?,"scope":r.get::<_,String>(3)?,"key":r.get::<_,String>(4)?,
                "generation":r.get::<_,String>(5)?,"bytes":r.get::<_,i64>(6)?,"publicUrl":r.get::<_,String>(7)?,
                "version":r.get::<_,Option<String>>(8)?
            })))
        })?.collect::<rusqlite::Result<Vec<_>>>()?)
    })?;
    for (copy, hash, mut input) in uploads {
        let protected = db.read(|conn| public_upload_protected(conn, &hash))?;
        input["protected"] = json!(protected);
        let result = match post(remote, "public/register", input).await {
            Err(error) if error.code() == REGISTRATION_REJECTED => {
                db.maintenance(|conn| {
                    conn.execute(
                        "UPDATE image_public_copies SET error=?2 WHERE id=?1",
                        params![copy, REGISTRATION_REJECTED],
                    )?;
                    Ok(())
                })?;
                continue;
            }
            result => result?,
        };
        if result["registered"] != true || result["copyId"] != copy {
            return Err(super::protocol_error());
        }
        db.maintenance(|conn| {
            conn.execute("UPDATE image_public_copies SET remote=1 WHERE id=?1", [&copy])?;
            // A pin added while the request was in flight must reach the server too.
            if protected || !public_upload_protected(conn, &hash)? {
                conn.execute("DELETE FROM image_public_registration WHERE copy_id=?1 AND instance_id=?2 AND epoch=?3",
                    params![copy,remote.binding.instance_id,remote.binding.epoch])?;
            }
            Ok(())
        })?;
    }
    Ok(())
}

async fn read_feed(db: &Workspace, remote: &Remote<'_>) -> Result<Feed> {
    let (workspace, imported) =
        db.read(|conn| {
            Ok((crate::db::workspace_id(conn)?, conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM image_gc_remote WHERE instance_id=?1 AND epoch=?2)",
            params![remote.binding.instance_id, remote.binding.epoch], |row| row.get::<_, bool>(0),
        )?))
        })?;
    let identity = (
        remote.binding.instance_id.clone(),
        remote.binding.epoch.clone(),
        remote.binding.device_id.clone(),
    );
    let cached = remote
        .sync
        .image_gc_feed
        .lock()
        .expect("image GC cache lock poisoned")
        .as_ref()
        .filter(|cached| {
            cached.matches(&workspace, remote) && (imported || cached.feed.copies.is_empty())
        })
        .cloned();
    let mut request = remote.request(Method::GET, "v1/sync/image-gc")?;
    if let Some(cached) = &cached {
        request = request.header(reqwest::header::IF_NONE_MATCH, &cached.etag);
        if let Some(tag) = &cached.feed.data_tag {
            request = request.header("X-Image-Gc-Data-Tag", tag);
            request = request.header("X-Image-Gc-Delta", "1");
        }
    }
    let response = request
        .header("X-Sync-Protocol", "4")
        .send()
        .await
        .map_err(super::super::network_error)?;
    if response.status() == reqwest::StatusCode::NOT_MODIFIED {
        return cached
            .map(|cached| cached.feed)
            .ok_or_else(super::protocol_error);
    }
    let response = super::super::received(response).await?;
    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .map(|value| value.to_str().map(str::to_owned))
        .transpose()
        .map_err(super::super::invalid_response)?;
    let mut feed: Feed = response
        .json()
        .await
        .map_err(super::super::invalid_response)?;
    feed.etag = etag.clone();
    if feed.capability != 1
        || feed.revision < 0
        || feed.cursor < 0
        || !super::super::valid_id(&feed.round_id)
    {
        return Err(super::protocol_error());
    }
    let mut import_ids = None;
    if feed.data_unchanged {
        let previous = cached
            .as_ref()
            .filter(|cached| feed.data_tag.is_some() && feed.data_tag == cached.feed.data_tag)
            .ok_or_else(super::protocol_error)?;
        feed.copies = Arc::clone(&previous.feed.copies);
        feed.jobs = Arc::clone(&previous.feed.jobs);
    } else if feed.data_delta {
        let previous = cached
            .as_ref()
            .filter(|cached| cached.feed.data_tag.is_some() && feed.data_tag.is_some())
            .ok_or_else(super::protocol_error)?;
        let mut ids = BTreeSet::new();
        for copy in feed.copies.iter() {
            ids.insert(
                copy["id"]
                    .as_str()
                    .ok_or_else(super::protocol_error)?
                    .to_owned(),
            );
        }
        for job in feed
            .jobs
            .iter()
            .chain(previous.feed.jobs.iter().filter(|job| {
                job["id"]
                    .as_str()
                    .is_some_and(|id| feed.removed_jobs.iter().any(|removed| removed == id))
            }))
        {
            ids.insert(
                job["copy_id"]
                    .as_str()
                    .ok_or_else(super::protocol_error)?
                    .to_owned(),
            );
        }
        merge_catalog(
            &mut feed.copies,
            &previous.feed.copies,
            &feed.removed_copies,
        )?;
        merge_catalog(&mut feed.jobs, &previous.feed.jobs, &feed.removed_jobs)?;
        import_ids = Some(ids);
    }
    db.maintenance(|conn| {
        if let Some(tag) = &feed.expiry_tag {
            let value = serde_json::to_string(&(&remote.binding.url,&remote.binding.instance_id,&remote.binding.epoch,&remote.binding.device_id,tag))
                .map_err(super::super::invalid_response)?;
            conn.execute("INSERT INTO app_settings(key,value) VALUES('sync-image-expiry',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE app_settings.value IS NOT excluded.value",[value])?;
        } else {
            conn.execute("DELETE FROM app_settings WHERE key='sync-image-expiry'",[])?;
        }
        if feed.planning_version == 2 {client_plan::import(conn, &feed, import_ids.as_ref())?;}
        if !feed.data_unchanged {
        conn.execute("DELETE FROM image_gc_remote WHERE instance_id<>?1 OR epoch<>?2",params![remote.binding.instance_id,remote.binding.epoch])?;
        for id in &feed.removed_copies {
            conn.execute("DELETE FROM image_gc_remote WHERE copy_id=?1", [id])?;
        }
        for copy in feed.copies.iter().filter(|copy| import_ids.as_ref().is_none_or(|ids| copy["id"].as_str().is_some_and(|id| ids.contains(id)))) {
            let hash=copy["sha256"].as_str().filter(|h|valid_hash(h)).ok_or_else(super::protocol_error)?;
            let id=copy["id"].as_str().ok_or_else(super::protocol_error)?;
            let state=copy["state"].as_str().ok_or_else(super::protocol_error)?;
            crate::assets::version_cleanup::s3::import_remote(conn,copy,feed.jobs.iter().find(|job|job["copy_id"]==copy["id"]).unwrap_or(&Value::Null))?;
            conn.execute("INSERT INTO image_gc_remote VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(copy_id) DO UPDATE SET state=excluded.state,payload_json=excluded.payload_json",
                params![id,hash,state,remote.binding.instance_id,remote.binding.epoch,{
                    let mut payload=copy.clone();
                    payload["planningVersion"]=json!(feed.planning_version);
                    payload["roundId"]=json!(feed.round_id);
                    payload["job"]=feed.jobs.iter().find(|job|job["copy_id"]==copy["id"]).cloned().unwrap_or(Value::Null);
                    payload.to_string()
                }])?;
        }
        // Resolve live replacements after importing the whole feed, independent of UUID order.
        if import_ids.as_ref().is_none_or(|ids| !ids.is_empty()) {
        conn.execute("UPDATE asset_locations AS l SET (object_key,public_url,content_sha256)=(SELECT c.object_key,c.public_url,c.content_sha256 FROM image_public_copies c WHERE c.sha256=l.sha256 AND c.profile_id=l.storage_profile_id AND c.state='live' ORDER BY c.id LIMIT 1),uploaded_at=?1,deleted_at=NULL WHERE l.deleted_at IS NOT NULL AND EXISTS(SELECT 1 FROM image_public_copies c WHERE c.sha256=l.sha256 AND c.profile_id=l.storage_profile_id AND c.state='live')",[crate::db::now()])?;
        }
        }
        for candidate in &feed.candidates {
            let hash=candidate["sha256"].as_str().filter(|h|valid_hash(h)).ok_or_else(super::protocol_error)?;
            conn.execute("INSERT INTO image_gc_barriers VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(sha256) DO UPDATE SET instance_id=excluded.instance_id,epoch=excluded.epoch,round_id=excluded.round_id,revision=excluded.revision,cursor=excluded.cursor",
                params![hash,remote.binding.instance_id,remote.binding.epoch,feed.round_id,feed.revision,feed.cursor])?;
            if feed.data_unchanged || feed.data_delta {
                conn.execute("UPDATE image_gc_remote SET payload_json=json_set(payload_json,'$.roundId',?2) WHERE copy_id=?1",
                    params![candidate["id"].as_str().ok_or_else(super::protocol_error)?,feed.round_id])?;
            }
        }
        Ok(())
    })?;
    *remote
        .sync
        .image_gc_feed
        .lock()
        .expect("image GC cache lock poisoned") = etag.map(|etag| CachedFeed {
        workspace,
        server: remote.base.clone(),
        identity,
        etag,
        feed: feed.clone(),
        checkpoint: cached.and_then(|cached| cached.checkpoint),
    });
    Ok(feed)
}

fn merge_catalog(
    items: &mut Arc<Vec<Value>>,
    previous: &Arc<Vec<Value>>,
    removed: &[String],
) -> Result<()> {
    if items.is_empty() && removed.is_empty() {
        *items = Arc::clone(previous);
        return Ok(());
    }
    let mut merged: Vec<Value> = previous
        .iter()
        .filter(|item| {
            !item["id"]
                .as_str()
                .is_some_and(|id| removed.iter().any(|removed| removed == id))
        })
        .cloned()
        .collect();
    let mut positions = BTreeMap::new();
    for (index, item) in merged.iter().enumerate() {
        positions.insert(
            item["id"]
                .as_str()
                .ok_or_else(super::protocol_error)?
                .to_owned(),
            index,
        );
    }
    for item in items.iter() {
        let id = item["id"].as_str().ok_or_else(super::protocol_error)?;
        if let Some(index) = positions.get(id) {
            merged[*index] = item.clone();
        } else {
            positions.insert(id.to_owned(), merged.len());
            merged.push(item.clone());
        }
    }
    *items = Arc::new(merged);
    Ok(())
}

fn expiry_retained(job: &Value, tag: Option<&str>, timestamp: i64) -> bool {
    job["restored_copy_id"].is_null()
        && tag.is_some_and(|tag| {
            job["expiryCheck"]["stamp"].as_str() == Some(tag)
                && job["expiryCheck"]["retryAt"]
                    .as_i64()
                    .is_some_and(|due| due > timestamp)
        })
}

pub(crate) fn retained_public_expiry(db: &Workspace, copy_id: &str) -> Result<bool> {
    if let Some(allowed) = public_gc_allowed(db, copy_id, "expireBackup")? {
        return Ok(!allowed);
    }
    use rusqlite::OptionalExtension;
    db.read(|conn| {
        let saved = conn.query_row("SELECT s.value,r.payload_json,b.url,b.instance_id,b.epoch,b.device_id
            FROM app_settings s CROSS JOIN sync_binding b CROSS JOIN image_gc_remote r
            WHERE s.key='sync-image-expiry' AND r.copy_id=?1 AND r.instance_id=b.instance_id AND r.epoch=b.epoch",[copy_id],|row| {
            Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?,row.get::<_,String>(3)?,row.get::<_,String>(4)?,row.get::<_,String>(5)?))
        }).optional()?;
        let Some((saved,payload,url,instance,epoch,device)) = saved else {return Ok(false)};
        let (old_url,old_instance,old_epoch,old_device,tag): (String,String,String,String,String) = serde_json::from_str(&saved).map_err(super::super::invalid_response)?;
        if old_url!=url || old_instance!=instance || old_epoch!=epoch || old_device!=device {return Ok(false)}
        let payload: Value = serde_json::from_str(&payload).map_err(super::super::invalid_response)?;
        Ok(expiry_retained(&payload["job"],Some(&tag),crate::db::now()))
    })
}

pub(crate) fn public_gc_allowed(
    db: &Workspace,
    copy_id: &str,
    action: &str,
) -> Result<Option<bool>> {
    use rusqlite::OptionalExtension;
    db.read(|conn|Ok(conn.query_row("SELECT CASE WHEN r.payload_json->>'$.planningVersion'=2 THEN COALESCE(
       (r.payload_json->>'$.job.state'='expired' AND ?2='expireBackup') OR (
        p.cached_revision=p.revision AND p.cached_local_revision=p.local_revision AND p.cached_session_size=image_session_size()
        AND p.cached_catalog IS p.catalog AND p.next_scan_at>?3
        AND r.payload_json->>'$.job.permit'=?2 AND r.payload_json->>'$.job.executor'=b.device_id
        AND EXISTS(SELECT 1 FROM json_each(p.plan_json,CASE WHEN ?2='retire' THEN '$.retire' ELSE '$.expire' END) x
          WHERE x.value=CASE WHEN ?2='retire' THEN r.copy_id ELSE r.payload_json->>'$.job.id' END)),0) END
       FROM image_gc_remote r CROSS JOIN sync_plan_meta p CROSS JOIN sync_binding b WHERE r.copy_id=?1
       AND r.instance_id=b.instance_id AND r.epoch=b.epoch",params![copy_id,action,crate::db::now()],|r|r.get::<_,Option<bool>>(0)).optional()?.flatten()))
}

async fn acknowledge(db: &Workspace, remote: &Remote<'_>, feed: &Feed) -> Result<()> {
    if feed.planning_version == 2 {
        return client_plan::maintain(db, remote, feed).await;
    }
    let roots=db.maintenance(|conn| {
        let pending:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM sync_dirty) OR EXISTS(SELECT 1 FROM sync_outbox) OR EXISTS(SELECT 1 FROM sync_bootstrap)",[],|row|row.get(0))?;
        if pending {return Ok(None);}
        let roots=scan_remote(conn,crate::db::now())?.files.into_iter().filter(|file|
            file.reasons.iter().any(|reason| !matches!(reason,Protection::Missing)))
            .map(|file|file.sha256).collect::<BTreeSet<_>>();
        Ok(Some(roots))
    })?;
    let Some(roots) = roots else {
        return Ok(());
    };
    if progress(db)?.2 != feed.cursor {
        return Ok(());
    }
    let workspace = db.read(crate::db::workspace_id)?;
    let acknowledged = remote
        .sync
        .image_gc_feed
        .lock()
        .expect("image GC cache lock poisoned")
        .as_ref()
        .filter(|cached| cached.matches(&workspace, remote))
        .and_then(|cached| cached.checkpoint.as_ref())
        .is_some_and(|ack| feed.etag.as_deref() == Some(&ack.etag) && roots == ack.roots);
    if !acknowledged {
        match post(
            remote,
            "checkpoint",
            json!({"roundId":feed.round_id,"revision":feed.revision,"cursor":feed.cursor,
        "capability":1,"complete":true,"barrierPersisted":true,"roots":roots}),
        )
        .await
        {
            // Ordinary sync or another device can invalidate the fetched round. A later
            // sync will acknowledge a new round; never delete against this stale one.
            Err(error) if error.code() == "SYNC_GC_CHECKPOINT_STALE" => return Ok(()),
            result => {
                result?;
            }
        }
        if let Some(etag) = &feed.etag {
            let mut cache = remote
                .sync
                .image_gc_feed
                .lock()
                .expect("image GC cache lock poisoned");
            if let Some(cached) = cache
                .as_mut()
                .filter(|cached| cached.matches(&workspace, remote) && cached.etag == *etag)
            {
                cached.checkpoint = Some(Arc::new(CheckpointAck {
                    etag: etag.clone(),
                    roots,
                }));
            }
        }
    }
    for candidate in &feed.candidates {
        let copy = feed
            .copies
            .iter()
            .find(|copy| copy["id"] == candidate["id"]);
        if copy.is_none_or(|copy| {
            copy["backend"] != "private"
                || copy["dueAt"]
                    .as_i64()
                    .is_none_or(|due| due > crate::db::now())
        }) {
            continue;
        }
        match post(
            remote,
            "delete",
            json!({"copyId":candidate["id"],"roundId":feed.round_id}),
        )
        .await
        {
            Ok(job) => {
                post(remote, "run", json!({"jobId":job["id"]})).await?;
            }
            Err(error) if error.code() == "SYNC_GC_NOT_ELIGIBLE" => {}
            Err(error) => return Err(error),
        }
        break;
    }
    for job in feed.jobs.iter() {
        let Some(copy) = feed
            .copies
            .iter()
            .find(|copy| copy["id"] == job["copy_id"] && copy["backend"] == "private")
        else {
            continue;
        };
        let _ = copy;
        let state = job["state"].as_str().ok_or_else(super::protocol_error)?;
        if matches!(
            state,
            "claimed" | "backing_up" | "deleting" | "failed" | "unknown"
        ) {
            post(remote, "run", json!({"jobId":job["id"]})).await?;
            break;
        }
        if matches!(state, "retired" | "restored" | "expiring")
            && job["expires_at"]
                .as_i64()
                .is_some_and(|due| due <= crate::db::now())
        {
            if expiry_retained(job, feed.expiry_tag.as_deref(), crate::db::now()) {
                continue;
            }
            match post(remote, "expire", json!({"jobId":job["id"]})).await {
                Err(error) if error.code() == "SYNC_GC_RETAINED" => continue,
                result => {
                    result?;
                }
            }
            break;
        }
    }
    Ok(())
}

pub(super) async fn prepare_references(
    db: &Workspace,
    assets: &Assets,
    remote: &Remote<'_>,
    operation: &Operation,
) -> Result<()> {
    if remote.image_gc != 1 {
        return Ok(());
    }
    let mut ids = BTreeSet::new();
    for mutation in &operation.mutations {
        if !matches!(
            mutation.key.entity_type,
            super::Kind::Entry | super::Kind::CollectionNode | super::Kind::ImageProject
        ) {
            continue;
        }
        let Some(data) = mutation.payload.as_ref() else {
            continue;
        };
        for id in data["assetIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            ids.insert(id.to_owned());
        }
        for field in ["coverAssetId", "assetId", "baseAssetId"] {
            if let Some(id) = data[field].as_str() {
                ids.insert(id.to_owned());
            }
        }
    }
    let hashes=db.read(|conn| {
        let mut hashes=BTreeSet::new();
        for id in &ids {
            let rejected:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM assets a JOIN image_public_copies c ON c.sha256=a.sha256
                JOIN image_public_registration p ON p.copy_id=c.id
                WHERE a.id=?1 AND p.instance_id=?2 AND p.epoch=?3 AND c.error=?4)",
                params![id,remote.binding.instance_id,remote.binding.epoch,REGISTRATION_REJECTED],|r|r.get(0))?;
            if rejected {
                return Err(AppError::new("SYNC_IMAGE_REGISTRATION", "关联图片的云端登记被拒绝，请处理图片后重试同步"));
            }
            let mut query=conn.prepare("WITH RECURSIVE refs(id) AS (SELECT ?1 UNION SELECT a.value FROM refs r JOIN image_renders x ON x.output_asset_id=r.id,json_each(x.asset_ids_json) a) SELECT DISTINCT a.sha256 FROM refs r JOIN assets a ON a.id=r.id JOIN image_gc_remote g ON g.sha256=a.sha256 WHERE g.state NOT IN ('live','waiting') AND ((g.payload_json->>'$.backend'='private' AND g.payload_json->>'$.current'=1) OR (g.payload_json->>'$.backend'='s3' AND g.payload_json->>'$.job.restored_copy_id' IS NULL))")?;
            hashes.extend(query.query_map([id],|row|row.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?);
        }
        Ok(hashes)
    })?;
    for hash in hashes {
        let urls=db.read(|conn|{let mut query=conn.prepare("SELECT public_url FROM image_public_copies WHERE sha256=?1 AND state IN ('removed','deleting','restoring')")?;Ok(query.query_map([&hash],|row|row.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?)})?;
        assets.restore_public_versions(db, &urls.join("\n")).await?;
        match post(remote, "restore", json!({"sha256":hash,"retain":false})).await {
            Err(error) if error.code() == "SYNC_GC_EXPIRED" => {
                let source = db.read(|conn| {
                    use rusqlite::OptionalExtension;
                    let private: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM image_gc_remote WHERE sha256=?1 AND payload_json->>'$.backend'='private' AND payload_json->>'$.current'=1)", [&hash], |r| r.get(0))?;
                    if !private { return Ok(None); }
                    let id: String = conn.query_row("SELECT id FROM assets WHERE sha256=?1 ORDER BY relative_path IS NULL,id LIMIT 1", [&hash], |r| r.get(0)).optional()?
                        .ok_or_else(|| AppError::new("SYNC_ASSET", "找不到可重新上传的图片，请重新导入"))?;
                    let snapshot = super::images::snapshot(conn, &id)?
                        .ok_or_else(|| AppError::new("SYNC_ASSET", "找不到可重新上传的图片，请重新导入"))?;
                    Ok(Some((id, snapshot)))
                })?;
                let Some((id, snapshot)) = source else { return Err(error); };
                let bytes = assets.sync_upload_bytes(&id, &snapshot, db).await.map_err(|error| {
                    if matches!(error.code(), "IMAGE_VERSION_EXPIRED" | "SYNC_GC_EXPIRED" | "SYNC_GC_RESTORE" | "SYNC_BLOB_NOT_FOUND") {
                        AppError::new("SYNC_ASSET", format!("无法重新上传已过期图片，请重新导入：{error}"))
                    } else { error }
                })?;
                let size = bytes.len() as i64;
                remote.upload(&hash, bytes, super::BlobKind::Image).await?;
                if remote.client_planning {
                    db.maintenance(|tx| super::planning::blob(tx, &hash, size))?;
                }
            }
            result => { result?; }
        }
    }
    Ok(())
}

pub(crate) async fn protect(db: &Workspace, hashes: &BTreeSet<String>) -> Result<()> {
    let Some(binding) = super::super::Binding::read(db)? else {
        return Ok(());
    };
    let owner = crate::db::id();
    db.maintenance(|conn| {
        for hash in hashes {
            conn.execute(
                "INSERT OR IGNORE INTO sync_protection_outbox VALUES(?1,?2,?3,?4)",
                params![hash, owner, binding.instance_id, binding.epoch],
            )?;
        }
        Ok(())
    })
}

async fn flush_local_protections(db: &Workspace, remote: &Remote<'_>) -> Result<()> {
    {
        let restored=db.read(|conn|{let mut q=conn.prepare("SELECT o.job_id,o.copy_id FROM image_public_restore_outbox o JOIN image_public_copies c ON c.id=o.copy_id
           WHERE o.instance_id=?1 AND o.epoch=?2 AND c.remote=1 ORDER BY o.job_id LIMIT 32")?;
           Ok(q.query_map(params![remote.binding.instance_id,remote.binding.epoch],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?)})?;
        for (job, copy) in restored {
            let input = json!({"jobId":job,"copyId":copy});
            match post(remote, "public/restored", input.clone()).await {
                Err(e) if !remote.client_planning && e.code() == "SYNC_GC_JOB_CHANGED" => {
                    // Older coordinators require a backup claim. This happens
                    // after S3 delivery, and retries first recover a lost receipt.
                    match public_backup(db, &job, None).await {
                        Err(e)
                            if matches!(e.code(), "SYNC_GC_BACKUP_PENDING" | "SYNC_GC_EXPIRED") =>
                        {
                            continue;
                        }
                        r => {
                            r?;
                        }
                    }
                    post(remote, "public/restored", input).await?;
                }
                r => {
                    r?;
                }
            }
            db.maintenance(|conn| {
                conn.execute(
                    "DELETE FROM image_public_restore_outbox WHERE job_id=?1 AND copy_id=?2",
                    params![job, copy],
                )?;
                Ok(())
            })?;
        }
    }
    let rows=db.read(|conn|{let mut q=conn.prepare("SELECT o.sha256,o.owner FROM sync_protection_outbox o WHERE o.instance_id=?1 AND o.epoch=?2
        AND NOT EXISTS(SELECT 1 FROM image_gc_remote g WHERE g.sha256=o.sha256 AND g.instance_id=o.instance_id AND g.epoch=o.epoch
            AND g.state='expired' AND g.payload_json->>'$.backend'='private' AND g.payload_json->>'$.current'=1)
        ORDER BY o.sha256 LIMIT 32")?;
        Ok(q.query_map(params![remote.binding.instance_id,remote.binding.epoch],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?)})?;
    for (hash, owner) in rows {
        match post(remote, "restore", json!({"sha256":hash,"retain":false})).await {
            // Keep the protection queued while ordinary uploads can publish new local bytes.
            Err(e) if e.code() == "SYNC_GC_EXPIRED" => continue,
            Err(e) if e.code() == "SYNC_BLOB_NOT_FOUND" => {}
            r => {
                r?;
            }
        }
        match post(remote, "protect", json!({"hashes":[hash],"owner":owner})).await {
            Err(e) if e.code() == "SYNC_GC_RESTORE" => continue,
            r => {
                r?;
            }
        }
        db.maintenance(|conn|{conn.execute("DELETE FROM sync_protection_outbox WHERE sha256=?1 AND instance_id=?2 AND epoch=?3",params![hash,remote.binding.instance_id,remote.binding.epoch])?;Ok(())})?;
    }
    Ok(())
}

pub(crate) async fn public_request(
    db: &Workspace,
    route: &str,
    input: Value,
) -> Result<Option<Value>> {
    if super::super::Binding::read(db)?.is_none() {
        return Ok(None);
    }
    let sync = super::SyncConnection::new()?;
    let remote = Remote::open(db, &sync).await?;
    if remote.image_gc != 1 {
        return Ok(None);
    }
    Ok(Some(post(&remote, route, input).await?))
}
pub(crate) async fn public_backup(
    db: &Workspace,
    job: &str,
    bytes: Option<Vec<u8>>,
) -> Result<Vec<u8>> {
    let sync = super::SyncConnection::new()?;
    let remote = Remote::open(db, &sync).await?;
    if remote.image_gc != 1 {
        return Err(crate::db::AppError::new(
            "SYNC_SERVER_UPDATE",
            "同步服务不支持图片回收",
        ));
    }
    let request = remote.request(
        if bytes.is_some() {
            Method::PUT
        } else {
            Method::GET
        },
        &format!("v1/sync/image-gc/public/backup/{job}"),
    )?;
    let response = super::send(if let Some(bytes) = bytes {
        request.body(bytes)
    } else {
        request
    })
    .await?;
    Ok(response
        .bytes()
        .await
        .map_err(super::network_error)?
        .to_vec())
}

pub(crate) async fn restore_blob(db: &Workspace, hash: &str) -> Result<()> {
    let known=db.read(|conn|Ok(conn.query_row("SELECT EXISTS(SELECT 1 FROM image_gc_remote g JOIN sync_binding b ON b.instance_id=g.instance_id AND b.epoch=g.epoch WHERE g.sha256=?1 AND g.payload_json->>'$.backend'='private')",[hash],|row|row.get::<_,bool>(0))?))?;
    if !known {
        return Ok(());
    }
    public_request(db, "restore", json!({"sha256":hash,"retain":false})).await?;
    Ok(())
}

pub(super) async fn history_only(
    db: &Workspace,
    remote: &Remote<'_>,
    asset_id: &str,
    data: &Value,
) -> Result<bool> {
    if remote.image_gc != 1
        || !data["sourceKey"]
            .as_str()
            .is_some_and(|key| key.starts_with("image-render:"))
    {
        return Ok(false);
    }
    let Some(hash) = data["sha256"].as_str() else {
        return Ok(false);
    };
    let retired=db.read(|conn|{
        let file=scan_remote(conn,crate::db::now())?.files.into_iter().find(|file|file.sha256==hash);
        let unused=file.is_some_and(|f|f.reasons.iter().all(|reason|matches!(reason,Protection::Missing|Protection::Backup)));
        if !unused{return Ok((false,false));}
        let cloud:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM image_gc_remote WHERE sha256=?1 AND state IN ('deleting','retired','expired','restoring') AND payload_json->>'$.current'=1)",[hash],|r|r.get(0))?;
        let local:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM image_version_cleanup WHERE sha256=?1 AND state='expired') AND EXISTS(SELECT 1 FROM sync_progress WHERE seeding=1)",[hash],|r|r.get(0))?;
        Ok((cloud,local))
    })?;
    if retired.0 {
        return Ok(true);
    }
    if retired.1 {
        post(remote,"import",json!({"assetId":asset_id,"sha256":hash,"sourceKey":data["sourceKey"],"bytes":data["bytes"]})).await?;
        return Ok(true);
    }
    Ok(false)
}

#[cfg(test)]
#[path = "image_gc_tests.rs"]
mod tests;
