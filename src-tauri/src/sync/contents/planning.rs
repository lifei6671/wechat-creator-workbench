use super::*;

/// Business decisions use the confirmed remote state, never unrelated local drafts.
pub(super) async fn ensure(db: &Workspace, remote: &Remote<'_>) -> Result<()> {
    if !remote.client_planning {
        return Ok(());
    }
    let identity = encode(&(&remote.binding.instance_id, &remote.binding.epoch))?;
    let ready = db.read(|conn| {
        Ok(conn.query_row(
            "SELECT ready=1 AND identity=?1 FROM sync_plan_meta",
            [&identity],
            |r| r.get::<_, bool>(0),
        )?)
    })?;
    if ready {
        return Ok(());
    }
    db.maintenance(|tx| {
        tx.execute_batch("DELETE FROM sync_plan_bootstrap; DELETE FROM sync_plan_pending; DELETE FROM sync_plan_inbox;")?;
        tx.execute("UPDATE sync_plan_meta SET ready=0,identity=?1", [&identity])?;
        Ok(())
    })?;
    if remote.seed_status != "ready" {
        db.maintenance(|tx| {
            tx.execute_batch(
                "DELETE FROM sync_plan_entities; UPDATE sync_plan_meta SET ready=1,cursor=0;",
            )?;
            Ok(())
        })?;
        return Ok(());
    }
    let mut after: Option<Key> = None;
    let mut start = None;
    let end = loop {
        let route = after.as_ref().map_or_else(
            || "v1/sync/bootstrap".into(),
            |key| {
                format!(
                    "v1/sync/bootstrap?afterType={}&afterId={}",
                    key.entity_type.key(),
                    key.entity_id
                )
            },
        );
        let page: BootstrapPage = response(remote.request(Method::GET, &route)?).await?;
        remote.check(&page.server_instance_id, &page.sync_epoch)?;
        start = start.or(page.snapshot_start_cursor);
        db.maintenance(|tx| {
            for entity in &page.entities {
                store(tx, "sync_plan_bootstrap", entity)?;
            }
            Ok(())
        })?;
        after = page.next_after;
        if after.is_none() {
            break page.snapshot_end_cursor.ok_or_else(protocol_error)?;
        }
    };
    let mut cursor = start.ok_or_else(protocol_error)?;
    while cursor < end {
        let page = remote.pull(cursor, Some(end)).await?;
        if page.next_cursor <= cursor || page.next_cursor > end {
            return Err(protocol_error());
        }
        db.maintenance(|tx| {
            for change in &page.changes {
                store(tx, "sync_plan_bootstrap", &change.entity)?;
            }
            Ok(())
        })?;
        cursor = page.next_cursor;
    }
    db.maintenance(|tx| {
        tx.execute_batch("DELETE FROM sync_plan_entities; INSERT INTO sync_plan_entities SELECT * FROM sync_plan_bootstrap; DELETE FROM sync_plan_bootstrap;")?;
        tx.execute("UPDATE sync_plan_meta SET ready=1,cursor=?1", [end])?;
        Ok(())
    })
}

fn store(conn: &Connection, table: &str, entity: &Entity) -> Result<()> {
    conn.execute(&format!("INSERT INTO {table}(entity_type,entity_id,revision,payload_json,deleted_at,updated_at)
        VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(entity_type,entity_id) DO UPDATE SET
        revision=excluded.revision,payload_json=excluded.payload_json,deleted_at=excluded.deleted_at,updated_at=excluded.updated_at
        WHERE excluded.revision>{table}.revision"),
        params![entity.key.entity_type.key(),entity.key.entity_id,entity.remote_revision,encode(&entity.payload)?,entity.deleted_at,crate::db::now()])?;
    Ok(())
}

pub(super) fn received(conn: &Connection, changes: &[Change], cursor: i64) -> Result<()> {
    for change in changes {
        conn.execute(
            "INSERT OR IGNORE INTO sync_plan_inbox VALUES(?1,?2,?3,?4)",
            params![
                change.cursor,
                change.group_id,
                change.group_size,
                encode(&change.entity)?
            ],
        )?;
    }
    loop {
        let group: Option<(String, i64)> = conn
            .query_row(
                "SELECT group_id,group_size FROM sync_plan_inbox ORDER BY cursor LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((group, size)) = group else {
            break;
        };
        let (count, last): (i64, i64) = conn.query_row(
            "SELECT count(*),MAX(cursor) FROM sync_plan_inbox WHERE group_id=?1",
            [&group],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if count != size {
            break;
        }
        let mut query = conn.prepare(
            "SELECT payload_json FROM sync_plan_inbox WHERE group_id=?1 ORDER BY cursor",
        )?;
        for payload in query.query_map([&group], |r| r.get::<_, String>(0))? {
            store(
                conn,
                "sync_plan_entities",
                &serde_json::from_str(&payload?).map_err(invalid_response)?,
            )?;
        }
        conn.execute("DELETE FROM sync_plan_inbox WHERE group_id=?1", [&group])?;
        conn.execute(
            "UPDATE sync_plan_meta SET cursor=?1 WHERE cursor<?1",
            [last],
        )?;
    }
    let incomplete: bool =
        conn.query_row("SELECT EXISTS(SELECT 1 FROM sync_plan_inbox)", [], |r| {
            r.get(0)
        })?;
    if !incomplete {
        conn.execute(
            "UPDATE sync_plan_meta SET cursor=?1 WHERE cursor<?1",
            [cursor],
        )?;
    }
    Ok(())
}

pub(super) fn blob(conn: &Connection, hash: &str, bytes: i64) -> Result<()> {
    conn.execute("INSERT INTO sync_plan_blobs VALUES(?1,?2) ON CONFLICT(sha256) DO UPDATE SET size_bytes=excluded.size_bytes
        WHERE sync_plan_blobs.size_bytes<>excluded.size_bytes", params![hash,bytes])?;
    Ok(())
}

pub(super) fn validate(db: &Workspace, operation: &Operation) -> Result<Option<Outcome>> {
    for mutation in &operation.mutations {
        if mutation.key.entity_type == Kind::ImageRender
            && let Some(payload) = &mutation.payload
            && payload["sceneHash"] != crate::image_canvas::scene_hash(&payload["scene"])?
        {
            return Ok(Some(Outcome {
                cursor: None,
                status: "rejected".into(),
                reason: Some("invalid_image_scene_hash".into()),
                versions: None,
            }));
        }
    }
    db.maintenance(|tx| {
        tx.execute("DELETE FROM sync_plan_pending", [])?;
        let now = crate::db::now();
        for (index, mutation) in operation.mutations.iter().enumerate() {
            let previous: Option<(i64, String, Option<i64>)> = tx.query_row(
                "SELECT revision,payload_json,deleted_at FROM sync_plan_entities WHERE (entity_type,entity_id)=(?1,?2)",
                params![mutation.key.entity_type.key(),mutation.key.entity_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)),
            ).optional()?;
            let deleting = mutation.operation == "delete";
            let payload = mutation.payload.as_ref().map(encode).transpose()?
                .unwrap_or_else(|| previous.as_ref().map_or_else(|| "{}".into(), |p| p.1.clone()));
            let action = if deleting && mutation.key.entity_type == Kind::Entry && mutation.payload.is_some() {
                if previous.as_ref().is_none_or(|p| p.2.is_none()) { "upsert" } else { "restore" }
            } else { mutation.operation.as_str() };
            tx.execute("INSERT INTO sync_plan_pending VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",params![
                mutation.key.entity_type.key(),mutation.key.entity_id,mutation.base_revision,
                previous.as_ref().map_or(1,|p|p.0+1),action,payload,deleting.then_some(now),index as i64])?;
        }
        let reason: Option<String> = tx.query_row("SELECT COALESCE(CASE WHEN image_reason='image_asset_immutable' THEN image_reason END,gc_reason,reason,dependency_reason,canvas_reason,image_reason)
            FROM sync_plan_validation CROSS JOIN sync_plan_article_dependencies CROSS JOIN sync_plan_canvas_dependencies
            CROSS JOIN sync_plan_image_dependencies CROSS JOIN sync_plan_image_gc_dependencies",[],|r|r.get(0))?;
        tx.execute("DELETE FROM sync_plan_pending", [])?;
        Ok(reason.map(|reason| Outcome { cursor: None,status: if matches!(reason.as_str(),"revision_conflict"|"category_name_conflict"|"category_in_use"|"canvas_in_use"|"derived_asset_conflict"|"image_render_immutable") {"conflict"} else {"rejected"}.into(),reason:Some(reason),versions:None}))
    })
}

pub(super) fn head(db: &Workspace) -> Result<i64> {
    db.read(|conn| {
        Ok(
            conn.query_row("SELECT cursor FROM sync_plan_meta WHERE ready=1", [], |r| {
                r.get(0)
            })?,
        )
    })
}

pub(super) fn frozen(db: &Workspace) -> Result<Option<Value>> {
    db.read(|conn| {
        conn.query_row(
            "SELECT planning_json FROM sync_outbox WHERE id=1",
            [],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .map(|s| serde_json::from_str(&s).map_err(invalid_response))
        .transpose()
    })
}

pub(super) fn declarations(db: &Workspace, operation: &Operation) -> Result<Value> {
    db.read(|conn| {
        let mut pins = std::collections::BTreeMap::new();
        let mut blobs = std::collections::BTreeMap::new();
        for mutation in &operation.mutations {
            if let Some(payload) = &mutation.payload {
                if mutation.key.entity_type == Kind::Asset && let Some(hash) = payload["sha256"].as_str() {
                    let imported:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM sync_plan_imports WHERE asset_id=?1 AND sha256=?2)",params![mutation.key.entity_id,hash],|r|r.get(0))?;
                    if !imported {blobs.insert(hash.to_owned(),payload["bytes"].as_i64().ok_or_else(protocol_error)?);}
                }
                if let Some(hash) = payload["contentBlobHash"].as_str() {blobs.insert(hash.to_owned(),payload["contentBlobSize"].as_i64().ok_or_else(protocol_error)?);}
            }
            if mutation.key.entity_type != Kind::Entry {continue;}
            let previous:Option<String>=conn.query_row("SELECT payload_json FROM sync_plan_entities WHERE entity_type='entry' AND entity_id=?1",[&mutation.key.entity_id],|r|r.get(0)).optional()?;
            let previous:Option<Value>=previous.map(|s|serde_json::from_str(&s).map_err(invalid_response)).transpose()?;
            for payload in previous.iter().chain(mutation.payload.iter()).filter(|p|p["status"]=="published") {
                let mut ids=std::collections::BTreeSet::new();
                if let Some(cover)=payload["coverAssetId"].as_str(){ids.insert(cover);}
                if let Some(assets)=payload["assetIds"].as_array(){ids.extend(assets.iter().filter_map(Value::as_str));}
                for id in ids {
                    let hash=if let Some(asset)=operation.mutations.iter().find(|m|m.key.entity_type==Kind::Asset&&m.key.entity_id==id) {
                        asset.payload.as_ref().and_then(|p|p["sha256"].as_str()).map(str::to_owned)
                    } else {conn.query_row("SELECT payload_json->>'$.sha256' FROM sync_plan_entities WHERE entity_type='asset' AND entity_id=?1",[id],|r|r.get::<_,Option<String>>(0)).optional()?.flatten()};
                    if let Some(hash)=hash {pins.insert((hash,mutation.key.entity_id.clone()),());}
                }
            }
        }
        Ok(json!({"pins":pins.keys().map(|(hash,owner)|json!({"sha256":hash,"reason":"published","owner":owner})).collect::<Vec<_>>(),
            "blobs":blobs.into_iter().map(|(hash,bytes)|json!({"sha256":hash,"bytes":bytes})).collect::<Vec<_>>() }))
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    head_cursor: i64,
    gc_revision: i64,
    seed_status: String,
}

pub(super) async fn push(
    db: &Workspace,
    assets: &Assets,
    remote: &Remote<'_>,
    original: &Operation,
    wire: &Operation,
) -> Result<Outcome> {
    let mut operation = original.clone();
    let mut wire = wire.clone();
    for _ in 0..3 {
        let state: State = response(remote.request(Method::GET, "v1/sync/state")?).await?;
        if state.seed_status == "ready"
            && image_gc::verified_revision(db, remote)? != Some(state.gc_revision)
        {
            image_gc::refresh(db, remote).await?;
            wire = prepare_uploads(db, assets, remote, &operation).await?;
            continue;
        }
        if head(db)? < state.head_cursor {
            let mut cursor = head(db)?;
            loop {
                let page = match remote.pull(cursor, Some(state.head_cursor)).await {
                    Err(e) if e.code() == "SYNC_CURSOR_EXPIRED" => {
                        db.maintenance(|tx| {
                            tx.execute("UPDATE sync_plan_meta SET ready=0", [])?;
                            Ok(())
                        })?;
                        ensure(db, remote).await?;
                        break;
                    }
                    r => r?,
                };
                if page.next_cursor <= cursor {
                    return Err(protocol_error());
                }
                db.maintenance(|tx| received(tx, &page.changes, page.next_cursor))?;
                cursor = page.next_cursor;
                if cursor >= state.head_cursor {
                    break;
                }
            }
        }
        if let Some(outcome) = validate(db, &wire)? {
            return Ok(outcome);
        }
        let declared = if let Some(frozen) = frozen(db)? {
            frozen
        } else {
            let declared = declarations(db, &wire)?;
            db.maintenance(|tx| {
                tx.execute(
                    "UPDATE sync_outbox SET planning_json=?1 WHERE id=1",
                    [encode(&declared)?],
                )?;
                Ok(())
            })?;
            declared
        };
        let mut value = serde_json::to_value(&wire).map_err(invalid_response)?;
        value["declarations"] = declared;
        let receipt:Result<Receipt>=response(remote.request(Method::POST,"v1/sync/push")?.json(&json!({
            "protocolVersion":4,"cursor":progress(db)?.2,"planning":{"expectedHead":head(db)?,"gcRevision":state.gc_revision},"operations":[value]
        }))).await;
        match receipt {
            Err(error) if error.code() == "SYNC_SNAPSHOT_CHANGED" => {
                operation.operation_id = id();
                wire.operation_id = operation.operation_id.clone();
                db.maintenance(|tx| {
                    tx.execute(
                        "UPDATE sync_outbox SET operation_json=?1,planning_json=NULL WHERE id=1",
                        [encode(&operation)?],
                    )?;
                    Ok(())
                })?;
            }
            result => {
                return result?
                    .results
                    .into_iter()
                    .next()
                    .ok_or_else(protocol_error);
            }
        }
    }
    Err(AppError::new(
        "SYNC_SNAPSHOT_CHANGED",
        "同步版本持续变化，稍后重新核对",
    ))
}

pub(super) fn acknowledged(
    conn: &Connection,
    operation: &Operation,
    outcome: &Outcome,
) -> Result<()> {
    let planned: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sync_outbox WHERE planning_json IS NOT NULL)",
        [],
        |r| r.get(0),
    )?;
    if !planned {
        return Ok(());
    }
    let (wire, _) = wire_operation(operation)?;
    let versions = outcome.versions.as_ref().ok_or_else(protocol_error)?;
    for (mutation, version) in wire.mutations.iter().zip(versions) {
        let previous: Option<String> = conn
            .query_row(
                "SELECT payload_json FROM sync_plan_entities WHERE (entity_type,entity_id)=(?1,?2)",
                params![mutation.key.entity_type.key(), mutation.key.entity_id],
                |r| r.get(0),
            )
            .optional()?;
        let payload = mutation
            .payload
            .clone()
            .or(previous
                .map(|p| serde_json::from_str(&p).map_err(invalid_response))
                .transpose()?)
            .unwrap_or_else(|| json!({}));
        store(
            conn,
            "sync_plan_entities",
            &Entity {
                key: mutation.key.clone(),
                remote_revision: version.remote_revision,
                deleted_at: (mutation.operation == "delete").then(crate::db::now),
                payload,
            },
        )?;
    }
    conn.execute(
        "UPDATE sync_plan_meta SET cursor=MAX(cursor,?1)",
        [outcome.cursor.ok_or_else(protocol_error)?],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn business_validation_uses_remote_snapshot_without_unrelated_local_drafts() {
        let db = Workspace::open(std::path::Path::new(":memory:")).unwrap();
        db.maintenance(|tx| {
            tx.execute_batch("INSERT INTO sync_plan_entities VALUES('category','root',1,'{\"name\":\"Root\",\"parentId\":null}',NULL,1);
                INSERT INTO sync_plan_entities VALUES('entry','article',1,'{\"kind\":\"article\",\"status\":\"draft\",\"categoryId\":\"root\",\"contentMd\":\"\"}',NULL,1);
                INSERT INTO categories(id,name,depth,sort_order) VALUES('local-only','Local draft',1,0);")?;
            Ok(())
        }).unwrap();
        let operation:Operation=serde_json::from_value(json!({"operationId":"delete-root","mutations":[{"entityType":"category","entityId":"root","baseRevision":1,"operation":"delete","payload":null}]})).unwrap();
        assert_eq!(
            validate(&db, &operation)
                .unwrap()
                .unwrap()
                .reason
                .as_deref(),
            Some("category_in_use")
        );
        let name:Operation=serde_json::from_value(json!({"operationId":"create","mutations":[{"entityType":"category","entityId":"new","baseRevision":0,"operation":"upsert","payload":{"name":"root","parentId":null}}]})).unwrap();
        assert_eq!(
            validate(&db, &name).unwrap().unwrap().reason.as_deref(),
            Some("category_name_conflict")
        );
        db.read(|conn| {
            assert_eq!(
                conn.query_row("SELECT count(*) FROM sync_plan_pending", [], |r| r
                    .get::<_, i64>(0))?,
                0
            );
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn remote_mirror_waits_for_the_complete_atomic_group() {
        let db = Workspace::open(std::path::Path::new(":memory:")).unwrap();
        let change = |cursor, id| {
            serde_json::from_value::<Change>(json!({"entityType":"category","entityId":id,"remoteRevision":1,"deletedAt":null,
            "payload":{"name":id,"parentId":null},"cursor":cursor,"groupId":"atomic","groupIndex":cursor-1,"groupSize":2})).unwrap()
        };
        db.maintenance(|tx| received(tx, &[change(1, "a")], 1))
            .unwrap();
        assert_eq!(head_unready(&db), 0);
        db.read(|conn| {
            assert_eq!(
                conn.query_row("SELECT count(*) FROM sync_plan_entities", [], |r| r
                    .get::<_, i64>(0))?,
                0
            );
            Ok(())
        })
        .unwrap();
        db.maintenance(|tx| received(tx, &[change(2, "b")], 2))
            .unwrap();
        assert_eq!(head_unready(&db), 2);
    }

    fn head_unready(db: &Workspace) -> i64 {
        db.read(|conn| Ok(conn.query_row("SELECT cursor FROM sync_plan_meta", [], |r| r.get(0))?))
            .unwrap()
    }
}
