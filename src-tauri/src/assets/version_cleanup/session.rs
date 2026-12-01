use crate::assets::references;
use rusqlite::{Connection, functions::FunctionFlags};
use std::{
    collections::BTreeSet,
    sync::{Arc, Mutex},
};

pub(super) fn prepare(conn: &Connection) -> rusqlite::Result<()> {
    let deterministic = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC;
    conn.create_scalar_function("image_reference_stamp", 1, deterministic, |ctx| {
        let markdown = ctx.get::<Option<String>>(0)?.unwrap_or_default();
        let mut refs = references::urls(&markdown)
            .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))?;
        refs.extend(
            references::derived_keys(&markdown)
                .into_iter()
                .map(|key| format!("source:{key}")),
        );
        serde_json::to_string(&refs).map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))
    })?;
    conn.create_scalar_function("image_plan_stamp", 1, deterministic, |ctx| {
        let raw = ctx.get::<Option<String>>(0)?;
        let value: serde_json::Value = match serde_json::from_str(raw.as_deref().unwrap_or("null"))
        {
            Ok(value) => value,
            // Persist corrupt recovery data for the existing diagnostic path;
            // any change to it must invalidate the cached reference decision.
            Err(_) => return Ok(format!("invalid:{}", raw.as_deref().unwrap_or(""))),
        };
        let mut refs = BTreeSet::new();
        plan_references(&value, &mut refs)
            .map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))?;
        serde_json::to_string(&refs).map_err(|e| rusqlite::Error::UserFunctionError(Box::new(e)))
    })?;
    let references = Arc::new(Mutex::new(BTreeSet::<String>::new()));
    let pinned = Arc::clone(&references);
    conn.create_scalar_function(
        "image_session_pin",
        1,
        FunctionFlags::SQLITE_UTF8,
        move |ctx| {
            if let Some(value) = ctx.get::<Option<String>>(0)? {
                pinned
                    .lock()
                    .expect("image session lock poisoned")
                    .insert(format!("asset://{value}"));
            }
            Ok(true)
        },
    )?;
    let counted = Arc::clone(&references);
    conn.create_scalar_function(
        "image_session_size",
        0,
        FunctionFlags::SQLITE_UTF8,
        move |_| Ok(counted.lock().expect("image session lock poisoned").len() as i64),
    )?;
    let pinned = Arc::clone(&references);
    conn.create_scalar_function(
        "image_session_pin_markdown",
        1,
        FunctionFlags::SQLITE_UTF8,
        move |ctx| {
            if let Some(value) = ctx.get::<Option<String>>(0)? {
                let urls = references::urls(&value)
                    .map_err(|error| rusqlite::Error::UserFunctionError(Box::new(error)))?;
                let mut pinned = pinned.lock().expect("image session lock poisoned");
                pinned.extend(urls);
                pinned.extend(
                    references::derived_keys(&value)
                        .into_iter()
                        .map(|key| format!("source:{key}")),
                );
            }
            Ok(true)
        },
    )?;
    conn.create_scalar_function(
        "image_session_has",
        1,
        FunctionFlags::SQLITE_UTF8,
        move |ctx| {
            let value = ctx.get::<Option<String>>(0)?;
            Ok(value.is_some_and(|value| {
                references
                    .lock()
                    .expect("image session lock poisoned")
                    .contains(&value)
            }))
        },
    )?;
    // TEMP triggers live only on this connection and never enter database backups.
    conn.execute_batch("CREATE TEMP TRIGGER image_session_entry BEFORE DELETE ON main.entry_assets BEGIN
        SELECT image_session_pin(OLD.asset_id); END;
        CREATE TEMP TRIGGER image_session_cover BEFORE UPDATE OF cover_asset_id ON main.entries BEGIN
        SELECT image_session_pin(OLD.cover_asset_id); END;
        CREATE TEMP TRIGGER image_session_project BEFORE DELETE ON main.image_project_assets BEGIN
        SELECT image_session_pin(OLD.asset_id); END;
        CREATE TEMP TRIGGER image_session_node_update BEFORE UPDATE OF content_md,asset_id ON main.collection_nodes BEGIN
        SELECT image_session_pin(OLD.asset_id); SELECT image_session_pin_markdown(OLD.content_md); END;
        CREATE TEMP TRIGGER image_session_node_delete BEFORE DELETE ON main.collection_nodes BEGIN
        SELECT image_session_pin(OLD.asset_id); SELECT image_session_pin_markdown(OLD.content_md); END;
        CREATE TEMP TRIGGER image_session_revision BEFORE DELETE ON main.entry_revisions BEGIN
        SELECT image_session_pin_markdown(OLD.content_md); END;
        CREATE TEMP TRIGGER image_session_recovery_update BEFORE UPDATE OF fields_json ON main.editor_recovery BEGIN
        SELECT image_session_pin_markdown(OLD.fields_json->>'$.contentMd');
        SELECT image_session_pin(OLD.fields_json->>'$.coverAssetId'); END;
        CREATE TEMP TRIGGER image_session_recovery_delete BEFORE DELETE ON main.editor_recovery BEGIN
        SELECT image_session_pin_markdown(OLD.fields_json->>'$.contentMd');
        SELECT image_session_pin(OLD.fields_json->>'$.coverAssetId'); END;")?;
    Ok(())
}

fn plan_references(
    value: &serde_json::Value,
    refs: &mut BTreeSet<String>,
) -> crate::db::Result<()> {
    match value {
        serde_json::Value::Array(items) => {
            for item in items {
                plan_references(item, refs)?;
            }
        }
        serde_json::Value::Object(fields) => {
            for (key, value) in fields {
                match key.as_str() {
                    "contentMd" => {
                        if let Some(markdown) = value.as_str() {
                            refs.extend(references::urls(markdown)?);
                            refs.extend(
                                references::derived_keys(markdown)
                                    .into_iter()
                                    .map(|key| format!("source:{key}")),
                            );
                        }
                    }
                    "assetIds" | "coverAssetId" | "assetId" | "sha256" | "sourceKey"
                    | "baseAssetId" | "retainOnExit" | "createdAt" | "outputAssetId"
                    | "projectId" | "contentBlobHash" => {
                        if !value.is_null() {
                            refs.insert(format!("{key}:{value}"));
                        }
                    }
                    "payload" | "mutations" => plan_references(value, refs)?,
                    _ => {}
                }
            }
        }
        _ => {}
    }
    Ok(())
}
