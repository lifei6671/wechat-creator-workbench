use super::*;
use rusqlite::{Connection, OptionalExtension};
use std::time::Instant;

const CACHE_KEY: &str = "sync-image-catalog-v1";

// A newly configured image bucket needs a full pass to map existing remote
// copies to its local profile, even when the server's data tag hasn't changed.
pub(super) fn local_scope(conn: &Connection) -> Result<String> {
    let profiles: String = conn.query_row(
        "SELECT json_group_array(json_array(id,endpoint,bucket,public_base_url))
           FROM (SELECT id,endpoint,bucket,public_base_url FROM storage_profiles
                 WHERE purpose='images' ORDER BY id)",
        [],
        |row| row.get(0),
    )?;
    Ok(format!(
        "{}:{}",
        crate::db::workspace_id(conn)?,
        super::super::digest(profiles.as_bytes())
    ))
}

// Only the response header is persisted here. The catalog itself already lives
// in image_gc_remote. Checkpoint acknowledgements are process-local.
#[derive(serde::Serialize, Deserialize)]
struct Snapshot {
    local_scope: String,
    server: String,
    identity: (String, String, String),
    etag: String,
    header: Feed,
    copies: usize,
    jobs: usize,
    heads: usize,
    protections: usize,
}

fn counts(conn: &Connection) -> Result<(usize, usize, usize, usize)> {
    Ok(conn.query_row(
        "SELECT (SELECT count(*) FROM sync_plan_copies),
        (SELECT count(*) FROM sync_plan_jobs), (SELECT count(*) FROM sync_plan_heads),
        (SELECT count(*) FROM sync_plan_protections)",
        [],
        |r| {
            Ok((
                r.get::<_, i64>(0)? as usize,
                r.get::<_, i64>(1)? as usize,
                r.get::<_, i64>(2)? as usize,
                r.get::<_, i64>(3)? as usize,
            ))
        },
    )?)
}

fn save(conn: &Connection, local_scope: &str, remote: &Remote<'_>, feed: &Feed) -> Result<()> {
    let Some(etag) = feed
        .etag
        .as_ref()
        .filter(|_| feed.planning_version == 2 && feed.data_tag.is_some())
    else {
        conn.execute("DELETE FROM app_settings WHERE key=?1", [CACHE_KEY])?;
        return Ok(());
    };
    let (_, _, heads, protections) = counts(conn)?;
    let binding = &remote.binding;
    let snapshot = Snapshot {
        local_scope: local_scope.to_owned(),
        server: remote.base.to_string(),
        identity: (
            binding.instance_id.clone(),
            binding.epoch.clone(),
            binding.device_id.clone(),
        ),
        etag: etag.clone(),
        header: Feed {
            copies: Default::default(),
            jobs: Default::default(),
            protections: vec![],
            removed_copies: vec![],
            removed_jobs: vec![],
            removed_protections: vec![],
            data_delta: false,
            data_unchanged: false,
            ..feed.clone()
        },
        copies: feed.copies.len(),
        jobs: feed.jobs.len(),
        heads,
        protections,
    };
    let value = serde_json::to_string(&snapshot).map_err(super::super::super::invalid_response)?;
    conn.execute(
        "INSERT INTO app_settings(key,value) VALUES(?1,?2) ON CONFLICT(key)
        DO UPDATE SET value=excluded.value WHERE value IS NOT excluded.value",
        params![CACHE_KEY, value],
    )?;
    Ok(())
}

pub(super) fn load(
    db: &Workspace,
    local_scope: &str,
    remote: &Remote<'_>,
) -> Result<Option<CachedFeed>> {
    let snapshot = db.read(|conn| {
        let raw = conn
            .query_row(
                "SELECT value FROM app_settings WHERE key=?1",
                [CACHE_KEY],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        let Some(saved) = raw.and_then(|s| serde_json::from_str::<Snapshot>(&s).ok()) else {
            return Ok(None);
        };
        let binding = &remote.binding;
        let header = &saved.header;
        let valid_tag =
            |s: &str| !s.is_empty() && reqwest::header::HeaderValue::from_str(s).is_ok();
        if saved.local_scope != local_scope
            || saved.server != remote.base.as_str()
            || saved.identity.0 != binding.instance_id
            || saved.identity.1 != binding.epoch
            || saved.identity.2 != binding.device_id
            || header.planning_version != 2
            || header.capability != 1
            || header.cursor < 0
            || header.revision < 0
            || !super::super::super::valid_id(&header.round_id)
            || !valid_tag(&saved.etag)
            || !header.data_tag.as_deref().is_some_and(valid_tag)
            || counts(conn)? != (saved.copies, saved.jobs, saved.heads, saved.protections)
            || !conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_plan_meta WHERE catalog=?1)",
                [client_plan::catalog_key(header)?],
                |r| r.get::<_, bool>(0),
            )?
        {
            return Ok(None);
        }
        let mut query = conn.prepare(
            "SELECT copy_id,sha256,state,payload_json FROM image_gc_remote
            WHERE instance_id=?1 AND epoch=?2 ORDER BY copy_id",
        )?;
        let rows = query
            .query_map(params![binding.instance_id, binding.epoch], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Some((saved, rows)))
    })?;
    let Some((saved, rows)) = snapshot else {
        return Ok(None);
    };
    if rows.len() != saved.copies {
        return Ok(None);
    }
    // Parse outside the workspace lock. A partial catalog must force a full GET.
    let mut copies = Vec::with_capacity(rows.len());
    let mut jobs = Vec::with_capacity(saved.jobs);
    for (id, hash, state, raw) in rows {
        let Ok(Value::Object(mut row)) = serde_json::from_str(&raw) else {
            return Ok(None);
        };
        if row.remove("planningVersion") != Some(json!(2))
            || row.get("id").and_then(Value::as_str) != Some(id.as_str())
            || row.get("sha256").and_then(Value::as_str) != Some(hash.as_str())
            || row.get("state").and_then(Value::as_str) != Some(state.as_str())
        {
            return Ok(None);
        }
        row.remove("roundId");
        if let Some(job) = row.remove("job").filter(|v| !v.is_null()) {
            if job["copy_id"] != id || !job["id"].is_string() {
                return Ok(None);
            }
            jobs.push(job);
        }
        copies.push(Value::Object(row));
    }
    if jobs.len() != saved.jobs {
        return Ok(None);
    }
    jobs.sort_by(|a, b| {
        (a["created_at"].as_i64(), a["id"].as_str())
            .cmp(&(b["created_at"].as_i64(), b["id"].as_str()))
    });
    Ok(Some(CachedFeed {
        local_scope: saved.local_scope,
        server: remote.base.clone(),
        identity: saved.identity,
        feed: Feed {
            copies: Arc::new(copies),
            jobs: Arc::new(jobs),
            etag: Some(saved.etag.clone()),
            ..saved.header
        },
        etag: saved.etag,
        checkpoint: None,
    }))
}

pub(super) fn apply(
    db: &Workspace,
    local_scope: &str,
    remote: &Remote<'_>,
    feed: &Feed,
    import_ids: Option<&BTreeSet<String>>,
) -> Result<()> {
    let start = Instant::now();
    let mut jobs = BTreeMap::new();
    for job in feed.jobs.iter() {
        if let Some(id) = job["copy_id"].as_str() {
            jobs.entry(id).or_insert(job);
        }
    }
    let mut rows = Vec::new();
    if !feed.data_unchanged {
        for copy in feed.copies.iter() {
            let id = copy["id"]
                .as_str()
                .ok_or_else(super::super::protocol_error)?;
            if import_ids.is_some_and(|ids| !ids.contains(id)) {
                continue;
            }
            let hash = copy["sha256"]
                .as_str()
                .filter(|h| valid_hash(h))
                .ok_or_else(super::super::protocol_error)?;
            let state = copy["state"]
                .as_str()
                .ok_or_else(super::super::protocol_error)?;
            let job = jobs.get(id).copied().unwrap_or(&Value::Null);
            let mut payload = copy.clone();
            payload["planningVersion"] = json!(feed.planning_version);
            payload["roundId"] = json!(feed.round_id);
            payload["job"] = job.clone();
            rows.push((copy, job, id, hash, state, payload.to_string()));
        }
    }
    let prepare = start.elapsed();
    let (planning,remote_rows,metadata,changes) = db.maintenance_named("image_gc.import", |conn| {
        let before = conn.total_changes();
        let start = Instant::now();
        if feed.planning_version == 2 {
            client_plan::import(conn, feed, import_ids)?;
        }
        let planning = start.elapsed();
        if !feed.data_unchanged {
            if feed.planning_version == 2 && !feed.data_delta {
                conn.execute("DELETE FROM image_gc_remote WHERE copy_id NOT IN (SELECT id FROM sync_plan_copies)",[])?;
            } else if !feed.data_delta {
                conn.execute("DELETE FROM image_gc_remote WHERE instance_id<>?1 OR epoch<>?2",params![remote.binding.instance_id,remote.binding.epoch])?;
            }
            for id in &feed.removed_copies {
                conn.execute("DELETE FROM image_gc_remote WHERE copy_id=?1", [id])?;
            }
            // A v2 coordination round may advance without changing any copy.
            // Only explicit candidates require the new round ID in that case.
            let mut insert = conn.prepare_cached("INSERT INTO image_gc_remote VALUES(?1,?2,?3,?4,?5,?6)
                ON CONFLICT(copy_id) DO UPDATE SET sha256=excluded.sha256,state=excluded.state,
                instance_id=excluded.instance_id,epoch=excluded.epoch,payload_json=excluded.payload_json
                WHERE (sha256,state,instance_id,epoch) IS NOT (?2,?3,?4,?5)
                OR (payload_json IS NOT ?6 AND CASE WHEN ?7=2 AND json_valid(payload_json)
                    THEN json_set(payload_json,'$.roundId',?8) IS NOT ?6 ELSE 1 END)")?;
            for (copy,job,id,hash,state,payload) in &rows {
                crate::assets::version_cleanup::s3::import_remote(conn,copy,job)?;
                insert.execute(params![id,hash,state,remote.binding.instance_id,remote.binding.epoch,payload,feed.planning_version,feed.round_id])?;
            }
            // Resolve live replacements independent of UUID order.
            if !rows.is_empty() {
                conn.execute("UPDATE asset_locations AS l SET (object_key,public_url,content_sha256)=(SELECT c.object_key,c.public_url,c.content_sha256 FROM image_public_copies c WHERE c.sha256=l.sha256 AND c.profile_id=l.storage_profile_id AND c.state='live' ORDER BY c.id LIMIT 1),uploaded_at=?1,deleted_at=NULL WHERE l.deleted_at IS NOT NULL AND EXISTS(SELECT 1 FROM image_public_copies c WHERE c.sha256=l.sha256 AND c.profile_id=l.storage_profile_id AND c.state='live')",[crate::db::now()])?;
            }
        }
        let remote_rows = start.elapsed() - planning;
        if let Some(tag) = &feed.expiry_tag {
            let value = serde_json::to_string(&(&remote.binding.url,&remote.binding.instance_id,&remote.binding.epoch,&remote.binding.device_id,tag))
                .map_err(super::super::super::invalid_response)?;
            conn.execute("INSERT INTO app_settings(key,value) VALUES('sync-image-expiry',?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE app_settings.value IS NOT excluded.value",[value])?;
        } else {
            conn.execute("DELETE FROM app_settings WHERE key='sync-image-expiry'",[])?;
        }
        for candidate in &feed.candidates {
            let hash=candidate["sha256"].as_str().filter(|h|valid_hash(h)).ok_or_else(super::super::protocol_error)?;
            conn.execute("INSERT INTO image_gc_barriers VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(sha256) DO UPDATE SET instance_id=excluded.instance_id,epoch=excluded.epoch,round_id=excluded.round_id,revision=excluded.revision,cursor=excluded.cursor
                WHERE (instance_id,epoch,round_id,revision,cursor) IS NOT (?2,?3,?4,?5,?6)",
                params![hash,remote.binding.instance_id,remote.binding.epoch,feed.round_id,feed.revision,feed.cursor])?;
            if feed.data_unchanged || feed.data_delta || feed.planning_version == 2 {
                conn.execute("UPDATE image_gc_remote SET payload_json=json_set(payload_json,'$.roundId',?2) WHERE copy_id=?1 AND payload_json->>'$.roundId' IS NOT ?2",
                    params![candidate["id"].as_str().ok_or_else(super::super::protocol_error)?,feed.round_id])?;
            }
        }
        save(conn, local_scope, remote, feed)?;
        Ok((planning, remote_rows, start.elapsed()-planning-remote_rows, conn.total_changes()-before))
    })?;
    if start.elapsed().as_millis() >= 50 {
        let mode = if feed.data_unchanged {
            "unchanged"
        } else if feed.data_delta {
            "delta"
        } else {
            "full"
        };
        eprintln!(
            "image_gc.import mode={mode} prepare={}ms plan={}ms remote={}ms metadata={}ms copies={} jobs={} protections={} changes={changes}",
            prepare.as_millis(),
            planning.as_millis(),
            remote_rows.as_millis(),
            metadata.as_millis(),
            rows.len(),
            feed.jobs.len(),
            feed.protections.len()
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests;
