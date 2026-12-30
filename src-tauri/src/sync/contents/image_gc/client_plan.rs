use super::*;
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Default, Serialize, Deserialize)]
struct Decisions {
    retire: BTreeSet<String>,
    expire: BTreeSet<String>,
    intents: Vec<Value>,
    proposals: Vec<Value>,
}
fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key].as_str().ok_or_else(super::super::protocol_error)
}
fn number(value: &Value, key: &str) -> Result<i64> {
    value[key].as_i64().ok_or_else(super::super::protocol_error)
}

pub(super) fn catalog_key(feed: &Feed) -> Result<String> {
    let devices = feed.active_devices.iter().collect::<BTreeSet<_>>();
    serde_json::to_string(&(&feed.data_tag, devices)).map_err(super::super::invalid_response)
}

pub(super) fn import(conn: &Connection, feed: &Feed, ids: Option<&BTreeSet<String>>) -> Result<()> {
    conn.execute(
        "UPDATE sync_plan_meta SET catalog=?1 WHERE catalog IS NOT ?1",
        [catalog_key(feed)?],
    )?;
    if feed.data_unchanged {
        return Ok(());
    }
    let before = conn.total_changes();
    if !feed.data_delta {
        // Drop only absent keys, in foreign-key order, before reusing object keys.
        let keys = |items: &[Value]| -> Result<String> {
            let ids = items.iter().map(|v| text(v, "id")).collect::<Result<Vec<_>>>()?;
            serde_json::to_string(&ids).map_err(super::super::invalid_response)
        };
        let copies = keys(&feed.copies)?;
        conn.execute("DELETE FROM sync_plan_jobs WHERE id NOT IN (SELECT value FROM json_each(?1))
            OR (restored_copy_id IS NOT NULL AND restored_copy_id NOT IN (SELECT value FROM json_each(?2)))",
            params![keys(&feed.jobs)?, copies])?;
        conn.execute("DELETE FROM sync_plan_heads WHERE copy_id NOT IN (SELECT value FROM json_each(?1))", [&copies])?;
        conn.execute("DELETE FROM sync_plan_copies WHERE id NOT IN (SELECT value FROM json_each(?1))", [&copies])?;
    }
    for id in &feed.removed_jobs {
        conn.execute("DELETE FROM sync_plan_jobs WHERE id=?1", [id])?;
    }
    for id in &feed.removed_copies {
        conn.execute("DELETE FROM sync_plan_heads WHERE copy_id=?1", [id])?;
        conn.execute("DELETE FROM sync_plan_copies WHERE id=?1", [id])?;
    }
    for copy in feed
        .copies
        .iter()
        .filter(|copy| ids.is_none_or(|ids| copy["id"].as_str().is_some_and(|id| ids.contains(id))))
    {
        conn.prepare_cached("INSERT INTO sync_plan_copies(id,backend,scope,object_key,generation,source_sha256,content_sha256,size_bytes,managed,state,created_at,due_at,created_epoch)
          VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13) ON CONFLICT(id) DO UPDATE SET
          (backend,scope,object_key,generation,source_sha256,content_sha256,size_bytes,managed,state,created_at,due_at,created_epoch) =
          (excluded.backend,excluded.scope,excluded.object_key,excluded.generation,excluded.source_sha256,excluded.content_sha256,excluded.size_bytes,excluded.managed,excluded.state,excluded.created_at,excluded.due_at,excluded.created_epoch)
          WHERE (backend,scope,object_key,generation,source_sha256,content_sha256,size_bytes,managed,state,created_at,due_at,created_epoch) IS NOT
          (excluded.backend,excluded.scope,excluded.object_key,excluded.generation,excluded.source_sha256,excluded.content_sha256,excluded.size_bytes,excluded.managed,excluded.state,excluded.created_at,excluded.due_at,excluded.created_epoch)")?.execute(params![
            text(copy,"id")?,text(copy,"backend")?,text(copy,"scope")?,text(copy,"key")?,text(copy,"generation")?,text(copy,"sha256")?,
            text(copy,"contentSha256")?,number(copy,"bytes")?,copy["managed"].as_bool().ok_or_else(super::super::protocol_error)?,text(copy,"state")?,
            number(copy,"createdAt")?,copy["dueAt"].as_i64(),text(copy,"createdEpoch")?])?;
        if copy["backend"] == "private" && copy["current"] == true {
            conn.prepare_cached("INSERT INTO sync_plan_heads VALUES(?1,?2) ON CONFLICT(sha256)
                DO UPDATE SET copy_id=excluded.copy_id WHERE copy_id IS NOT excluded.copy_id")?
                .execute(params![text(copy,"sha256")?,text(copy,"id")?])?;
        } else {
            conn.prepare_cached("DELETE FROM sync_plan_heads WHERE sha256=?1 AND copy_id=?2")?
                .execute(params![text(copy,"sha256")?,text(copy,"id")?])?;
        }
    }
    for job in feed.jobs.iter().filter(|job| {
        ids.is_none_or(|ids| job["copy_id"].as_str().is_some_and(|id| ids.contains(id)))
    }) {
        conn.prepare_cached("INSERT INTO sync_plan_jobs(id,copy_id,generation,round_id,executor,state,backup_verified,created_at,removed_at,expires_at,error,restored_copy_id)
          VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12) ON CONFLICT(id) DO UPDATE SET
          (copy_id,generation,round_id,executor,state,backup_verified,created_at,removed_at,expires_at,error,restored_copy_id) =
          (excluded.copy_id,excluded.generation,excluded.round_id,excluded.executor,excluded.state,excluded.backup_verified,excluded.created_at,excluded.removed_at,excluded.expires_at,excluded.error,excluded.restored_copy_id)
          WHERE (copy_id,generation,round_id,executor,state,backup_verified,created_at,removed_at,expires_at,error,restored_copy_id) IS NOT
          (excluded.copy_id,excluded.generation,excluded.round_id,excluded.executor,excluded.state,excluded.backup_verified,excluded.created_at,excluded.removed_at,excluded.expires_at,excluded.error,excluded.restored_copy_id)")?.execute(params![text(job,"id")?,text(job,"copy_id")?,
            text(job,"generation")?,text(job,"round_id")?,text(job,"executor")?,text(job,"state")?,number(job,"backup_verified")?,number(job,"created_at")?,
            job["removed_at"].as_i64(),job["expires_at"].as_i64(),job["error"].as_str(),job["restored_copy_id"].as_str()])?;
    }
    for hash in &feed.removed_protections {
        conn.execute("DELETE FROM sync_plan_protections WHERE sha256=?1", [hash])?;
    }
    // Deltas carry the complete set of owners for each changed hash.
    if !feed.data_delta || !feed.protections.is_empty() {
        let pins = serde_json::to_string(&feed.protections).map_err(super::super::invalid_response)?;
        conn.execute("WITH incoming AS MATERIALIZED (
              SELECT value->>'sha256' AS sha256, value->>'reason' AS reason, value->>'owner' AS owner FROM json_each(?1)
            ) DELETE FROM sync_plan_protections WHERE (sha256,reason,owner) IN (
              SELECT sha256,reason,owner FROM sync_plan_protections WHERE ?2 OR sha256 IN (SELECT sha256 FROM incoming)
              EXCEPT SELECT * FROM incoming)", params![pins, !feed.data_delta])?;
    }
    for pin in &feed.protections {
        conn.prepare_cached("INSERT INTO sync_plan_protections VALUES(?1,?2,?3,?4) ON CONFLICT(sha256,reason,owner)
            DO UPDATE SET created_at=excluded.created_at WHERE created_at IS NOT excluded.created_at")?.execute(params![
            text(pin,"sha256")?,text(pin,"reason")?,text(pin,"owner")?,number(pin,"created_at")?])?;
    }
    // A full repair can replace missing rows even when the server tag is unchanged.
    if conn.total_changes() != before {
        conn.execute("UPDATE sync_plan_meta SET cached_revision=-1 WHERE cached_revision<>-1", [])?;
    }
    Ok(())
}

fn decisions(db: &Workspace, remote: &Remote<'_>, feed: &Feed) -> Result<Decisions> {
    db.maintenance_named("image_gc.decisions", |conn| {
        let now=crate::db::now();
        let catalog=catalog_key(feed)?;
        let (revision,local,session,cached):(i64,i64,i64,Option<String>)=conn.query_row("SELECT revision,local_revision,image_session_size(),
          CASE WHEN cached_revision=revision AND cached_local_revision=local_revision AND cached_catalog IS ?1
          AND cached_session_size=image_session_size() AND next_scan_at>?2 THEN plan_json END FROM sync_plan_meta",params![catalog,now],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        if let Some(cached)=cached {return serde_json::from_str(&cached).map_err(super::super::invalid_response);}
        conn.execute("UPDATE sync_plan_graph_state SET evaluated_at=?1",[now])?;
        let mut live=conn.prepare("SELECT sha256 FROM sync_plan_live_hashes")?.query_map([],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<BTreeSet<_>>>()?;
        live.extend(scan_remote(conn,now)?.files.into_iter().filter(|f|f.reasons.iter().any(|r|*r!=Protection::Missing)).map(|f|f.sha256));
        let mut recovery=BTreeMap::<String,BTreeSet<String>>::new();
        let mut query=conn.prepare("SELECT sha256,origin_copy_id FROM sync_plan_recovery_hashes UNION SELECT sha256,origin_copy_id FROM sync_plan_local_recovery_hashes")?;
        for row in query.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))? {
            let (hash,origin)=row?;recovery.entry(hash).or_default().insert(origin);
        }
        let derived=conn.prepare("SELECT DISTINCT sha256 FROM sync_plan_render_assets")?.query_map([],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<BTreeSet<_>>>()?;
        let mut result=Decisions::default();
        for copy in feed.copies.iter() {
            let id=text(copy,"id")?;let hash=text(copy,"sha256")?;let state=text(copy,"state")?;
            if copy["managed"]!=true || copy["createdEpoch"]!=remote.binding.epoch {continue;}
            let owned=copy["backend"]=="private" || conn.query_row("SELECT EXISTS(SELECT 1 FROM image_public_copies WHERE id=?1)",[id],|r|r.get::<_,bool>(0))?;
            if live.contains(hash) {
                if owned && state=="waiting" {result.intents.push(json!({"copyId":id,"generation":copy["generation"],"state":"live"}));}
                continue;
            }
            if !derived.contains(hash) {continue;}
            if state=="live" {
                if owned {result.intents.push(json!({"copyId":id,"generation":copy["generation"],"state":"waiting","dueAt":now+crate::assets::version_cleanup::WAIT_MS}));}
            } else if matches!(state,"waiting"|"deleting"|"unknown") && copy["dueAt"].as_i64().is_some_and(|due|due<=now) {
                result.retire.insert(id.into());
                let permitted=feed.jobs.iter().any(|j|j["copy_id"]==id&&j["permit"]=="retire"&&(feed.active_devices.is_empty()||feed.active_devices.iter().any(|id|j["executor"]==*id)));
                if owned && !permitted {result.proposals.push(json!({"copyId":id,"generation":copy["generation"],"action":"retire","retainMs":crate::assets::version_cleanup::RECOVERY_MS}));}
            }
        }
        for job in feed.jobs.iter() {
            let state=text(job,"state")?;
            if !(matches!(state,"retired"|"restored"|"expiring")||(state=="unknown"&&job["error"]=="gc_expire_uncertain"))
              ||job["backup_verified"]!=1||job["expires_at"].as_i64().is_none_or(|expires|expires>now){continue;}
            let copy=feed.copies.iter().find(|c|c["id"]==job["copy_id"]).ok_or_else(super::super::protocol_error)?;
            let hash=text(copy,"sha256")?;
            let replaced=job["restored_copy_id"].as_str().is_some_and(|id|feed.copies.iter().any(|c|c["id"]==id&&c["state"]=="live"&&c["sha256"]==hash));
            let copy_id=text(copy,"id")?;
            let other_recovery=recovery.get(hash).is_some_and(|origins|origins.iter().any(|id|id!=copy_id));
            if !replaced && (live.contains(hash)||other_recovery){continue;}
            let id=text(job,"id")?;result.expire.insert(id.into());
            let owned=copy["backend"]=="private" || conn.query_row("SELECT EXISTS(SELECT 1 FROM image_public_copies WHERE id=?1)",[text(copy,"id")?],|r|r.get::<_,bool>(0))?;
            if owned && (job["permit"]!="expireBackup"||(!feed.active_devices.is_empty()&&!feed.active_devices.iter().any(|id|job["executor"]==*id))) {result.proposals.push(json!({"copyId":copy["id"],"generation":copy["generation"],"jobId":id,"action":"expireBackup","retainMs":0}));}
        }
        let next:i64=conn.query_row("SELECT COALESCE(MIN(due),9223372036854775807) FROM (
          SELECT created_at+2592000000 AS due FROM image_renders UNION ALL SELECT CAST(created_at AS INTEGER)+2592000000 FROM sync_plan_render_assets
          UNION ALL SELECT expires_at FROM sync_plan_jobs UNION ALL SELECT due_at FROM sync_plan_copies WHERE state='waiting'
          UNION ALL SELECT expires_at FROM image_version_cleanup UNION ALL SELECT expires_at FROM image_public_copies) WHERE due>?1",[now],|r|r.get(0))?;
        conn.execute("UPDATE sync_plan_meta SET cached_revision=?1,cached_local_revision=?2,cached_session_size=?3,cached_catalog=?4,next_scan_at=?5,plan_json=?6",
          params![revision,local,session,catalog,next,serde_json::to_string(&result).map_err(super::super::invalid_response)?])?;
        Ok(result)
    })
}

fn mark(db: &Workspace, key: &str, value: &str) -> Result<bool> {
    db.read(|conn| {
        Ok(conn
            .query_row(
                "SELECT value=?2 FROM app_settings WHERE key=?1",
                params![key, value],
                |r| r.get::<_, bool>(0),
            )
            .optional()?
            .unwrap_or(false))
    })
}
fn saved(db: &Workspace, key: &str, value: &str) -> Result<()> {
    db.maintenance(|conn|{conn.execute("INSERT INTO app_settings VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE app_settings.value IS NOT excluded.value",params![key,value])?;Ok(())})
}

pub(super) async fn maintain(db: &Workspace, remote: &Remote<'_>, feed: &Feed) -> Result<()> {
    let decisions = decisions(db, remote, feed)?;
    let mut work = 0;
    for job in feed
        .jobs
        .iter()
        .filter(|job| job["executor"] == remote.binding.device_id)
    {
        let Some(copy) = feed
            .copies
            .iter()
            .find(|c| c["id"] == job["copy_id"] && c["backend"] == "private")
        else {
            continue;
        };
        let route = if job["permit"] == "retire"
            && decisions.retire.contains(text(copy, "id")?)
            && matches!(
                job["state"].as_str(),
                Some("claimed" | "backing_up" | "deleting" | "failed" | "unknown")
            ) {
            "run"
        } else if job["permit"] == "expireBackup" && decisions.expire.contains(text(job, "id")?) {
            "expire"
        } else {
            continue;
        };
        post(remote, route, json!({"jobId":job["id"]})).await?;
        work += 1;
        if work >= 4 {
            break;
        }
    }
    if work > 0 {
        return Ok(());
    }
    let pending = db.read(|conn| {
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_dirty) OR EXISTS(SELECT 1 FROM sync_outbox)
      OR EXISTS(SELECT 1 FROM sync_bootstrap) OR EXISTS(SELECT 1 FROM sync_inbox)
      OR EXISTS(SELECT 1 FROM sync_plan_inbox)",
            [],
            |r| r.get::<_, bool>(0),
        )?)
    })?;
    if pending || progress(db)?.2 != feed.cursor || super::super::planning::head(db)? != feed.cursor
    {
        return Ok(());
    }
    let frame = json!({"headCursor":feed.cursor,"revision":feed.revision});
    if !decisions.intents.is_empty() {
        let mut input = frame.clone();
        input["changes"] = json!(decisions.intents.into_iter().take(32).collect::<Vec<_>>());
        return match post(remote, "intents", input).await {
            Err(e) if e.code() == "SYNC_GC_CHECKPOINT_STALE" => Ok(()),
            r => r.map(|_| ()),
        };
    }
    let plans = if feed.plans.is_empty() {
        feed.plan.iter().collect::<Vec<_>>()
    } else {
        feed.plans.iter().collect::<Vec<_>>()
    };
    let active = plans.iter().map(|p| p["id"].clone()).collect::<Vec<_>>();
    db.maintenance(|conn|{conn.execute("DELETE FROM app_settings WHERE (key GLOB 'sync-client-ack-*' OR key GLOB 'sync-client-admit-*') AND NOT EXISTS(SELECT 1 FROM json_each(?1) p WHERE app_settings.key='sync-client-ack-'||p.value OR app_settings.key='sync-client-admit-'||p.value)",[serde_json::to_string(&active).map_err(super::super::invalid_response)?])?;Ok(())})?;
    let mut proposed = BTreeSet::new();
    for plan in plans {
        let items = plan["items"]
            .as_array()
            .ok_or_else(super::super::protocol_error)?;
        let mut allowed = Vec::new();
        db.maintenance(|conn| {
            for (index,item) in items.iter().enumerate() {
                proposed.insert((text(item,"copyId")?.to_owned(),text(item,"action")?.to_owned()));
                let copy=feed.copies.iter().find(|c|c["id"]==item["copyId"]&&c["generation"]==item["generation"]).ok_or_else(super::super::protocol_error)?;
                conn.execute("INSERT INTO image_gc_barriers VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(sha256) DO UPDATE SET round_id=excluded.round_id,revision=excluded.revision,cursor=excluded.cursor
                  WHERE image_gc_barriers.round_id<>excluded.round_id",params![text(copy,"sha256")?,remote.binding.instance_id,remote.binding.epoch,text(plan,"id")?,feed.revision,feed.cursor])?;
                if (item["action"]=="retire"&&decisions.retire.contains(text(item,"copyId")?)) || (item["action"]=="expireBackup"&&decisions.expire.contains(text(item,"jobId")?)){allowed.push(index);}
            }Ok(())
        })?;
        let stamp = serde_json::to_string(&(
            remote.binding.device_id.as_str(),
            &plan["id"],
            &plan["digest"],
            &allowed,
        ))
        .map_err(super::super::invalid_response)?;
        let ack_key = format!("sync-client-ack-{}", text(plan, "id")?);
        if !mark(db, &ack_key, &stamp)? {
            let mut input = frame.clone();
            input["planId"] = plan["id"].clone();
            input["digest"] = plan["digest"].clone();
            input["complete"] = json!(true);
            input["barrierPersisted"] = json!(true);
            input["allowed"] = json!(allowed);
            match post(remote, "plans/ack", input).await {
                Err(e) if e.code() == "SYNC_GC_CHECKPOINT_STALE" => return Ok(()),
                r => {
                    r?;
                }
            }
            saved(db, &ack_key, &stamp)?;
        }
        // An unchanged ACK is reused; admission itself still checks every current device.
        let admit_key = format!("sync-client-admit-{}", text(plan, "id")?);
        let admit_stamp =
            serde_json::to_string(&(plan, &allowed)).map_err(super::super::invalid_response)?;
        if !mark(db, &admit_key, &admit_stamp)? {
            let mut input = frame.clone();
            input["planId"] = plan["id"].clone();
            match post(remote, "plans/admit", input).await {
                Err(e) if e.code() == "SYNC_GC_CHECKPOINT_STALE" => return Ok(()),
                r => {
                    let r = r?;
                    saved(db, &admit_key, &admit_stamp)?;
                    if r["admitted"].as_i64().is_some_and(|n| n > 0) {
                        return Ok(());
                    }
                }
            }
        }
    }
    let mut items = Vec::new();
    for item in decisions.proposals {
        if !proposed.contains(&(
            text(&item, "copyId")?.to_owned(),
            text(&item, "action")?.to_owned(),
        )) {
            items.push(item);
            if items.len() == 32 {
                break;
            }
        }
    }
    if !items.is_empty() {
        let mut input = frame;
        input["items"] = json!(items);
        match post(remote, "plans", input).await {
            Err(e) if e.code() == "SYNC_GC_CHECKPOINT_STALE" => {}
            r => {
                r?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
