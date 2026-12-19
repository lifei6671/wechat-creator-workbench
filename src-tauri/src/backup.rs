mod migration;
pub(crate) use migration::verify_asset as verify_asset_file;
mod retention;
pub(crate) use retention::unknown as unknown_asset_protection;
mod restore;
mod store;

use crate::{
    assets::Assets,
    db::{AppError, Result, Workspace, id, now, workspace_id},
    wechat_import::Imports,
};
use restore::{Files, PendingRestore, RestoreNotice, file_error};
use serde::Serialize;
use std::path::{Path, PathBuf};
use store::{Backup, Secret, Settings, Target, UploadResult};
use tauri::{AppHandle, Emitter, State};
use tempfile::NamedTempFile;
use tokio::sync::Mutex;

pub struct Backups {
    files: Files,
    prepared: Mutex<Option<(String, PendingRestore)>>,
    notice: Option<RestoreNotice>,
    has_migrated_preferences: bool,
}

impl Backups {
    pub(crate) fn pause_for_storage(&self) -> Result<impl Drop + '_> {
        let guard = self.prepared.try_lock().map_err(|_| {
            AppError::new("STORAGE_BUSY", "正在处理备份或恢复，请完成后重试")
        })?;
        if guard.is_some() {
            return Err(AppError::new("STORAGE_BUSY", "请先取消待恢复操作，再迁移存储目录"));
        }
        Ok(guard)
    }

    pub fn open(root: &Path) -> Result<(Workspace, Self)> {
        let files = Files::new(root)?;
        let (db, notice) = files.open()?;
        // Only an imported database can supply these settings. Inspect it before
        // background maintenance starts competing for the first paint.
        let has_migrated_preferences = db.read(|conn| Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM app_settings WHERE key='migration_preferences')",
            [], |row| row.get(0),
        )?))?;
        Ok((
            db,
            Self {
                files,
                prepared: Mutex::new(None),
                has_migrated_preferences,
                notice,
            },
        ))
    }

    pub(crate) fn archive_sync_recovery(&self, workspace: &str) -> Result<PathBuf> {
        let directory = self.files.database.with_file_name("sync-recovery");
        std::fs::create_dir_all(&directory).map_err(file_error)?;
        let output = directory.join(format!("workspace-{}.zip", id()));
        migration::export_recovery(&self.files.database, &self.files.stage, workspace, &output)?;
        Ok(output)
    }

    #[cfg(test)]
    pub(crate) fn queue_workspace_archive_for_test(&self, path: &Path) -> Result<()> {
        let pending = migration::prepare(path, &self.files.stage, &self.files.incoming)?;
        self.files.write_marker(&pending)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSettings {
    #[serde(flatten)]
    settings: Settings,
    current_workspace: String,
}

fn progress(app: &AppHandle, stage: &'static str) {
    let _ = app.emit_to("main", "backup-progress", stage);
}

#[tauri::command(async)]
pub fn backup_settings(db: State<'_, Workspace>) -> Result<BackupSettings> {
    Ok(BackupSettings {
        settings: store::settings(&db)?,
        current_workspace: db.read(workspace_id)?,
    })
}

#[tauri::command(async)]
pub fn backup_configure(
    db: State<'_, Workspace>,
    target: Target,
    secret: Option<Secret>,
) -> Result<()> {
    store::configure(&db, target, secret)
}

#[tauri::command(async)]
pub fn backup_use_image_storage(db: State<'_, Workspace>) -> Result<()> {
    let profile = db
        .read(crate::assets::s3::Profile::active)?
        .ok_or_else(|| AppError::invalid("请先启用 S3 图床"))?;
    let secret = profile.secret()?;
    let target = profile.target;
    store::configure(
        &db,
        Target {
            endpoint: target.endpoint,
            region: target.region,
            bucket: target.bucket,
            prefix: target.prefix,
        },
        Some(secret),
    )
}

#[tauri::command]
pub async fn backup_workspaces(db: State<'_, Workspace>) -> Result<Vec<String>> {
    store::store(&db)?.workspaces().await
}

#[tauri::command]
pub async fn backup_list(db: State<'_, Workspace>, backups:State<'_,Backups>, workspace: String) -> Result<Vec<Backup>> {
    let _operation=backups.prepared.lock().await;
    let store=store::store(&db)?;
    let local_workspace=db.read_running(workspace_id)?;
    let scope=store.asset_scope(&local_workspace);
    let items=store.list(&workspace).await?;
    if workspace==local_workspace {
        db.write(|tx|retention::reconcile(tx,&scope,&items))?;
    }
    Ok(items)
}

#[tauri::command]
pub async fn backup_create(
    app: AppHandle,
    db: State<'_, Workspace>,
    backups: State<'_, Backups>,
) -> Result<UploadResult> {
    let _operation = backups.prepared.lock().await;
    let workspace = db.read_running(workspace_id)?;
    let store = store::store(&db)?;
    let stamp=now();
    let name=format!("{stamp:013}-{}.sqlite",id());
    let scope=store.asset_scope(&workspace);
    db.write(|tx|retention::reserve(tx,&scope,&name))?;
    progress(&app, "snapshot");
    let source = backups.files.database.clone();
    let stage = backups.files.stage.clone();
    let worker_workspace = workspace.clone();
    let preparation = async {
    let file = tokio::task::spawn_blocking(move || {
        let file = NamedTempFile::new_in(stage)
            .map_err(file_error)?
            .into_temp_path();
        restore::make_snapshot(&source, &file, &worker_workspace)?;
        Ok::<_, AppError>(file)
    })
    .await
    .map_err(|error| AppError::new("BACKUP_SNAPSHOT", error.to_string()))??;
    let hashes={
        let snapshot=rusqlite::Connection::open_with_flags(&file,rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let mut query=snapshot.prepare("SELECT DISTINCT sha256 FROM assets WHERE sha256 IS NOT NULL")?;
        query.query_map([],|row|row.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?
    };
    db.maintenance(|tx|retention::exact(tx,&scope,&name,&hashes))?;
    Ok::<_,AppError>(file)
    }.await;
    let file=match preparation {
        Ok(file)=>file,
        Err(error)=>{
            db.maintenance(|tx|{tx.execute("DELETE FROM backup_asset_manifests WHERE scope=?1 AND snapshot=?2 AND status='pending'",rusqlite::params![scope,name])?;Ok(())})?;
            return Err(error);
        }
    };
    progress(&app, "upload");
    let result = store.upload(&workspace, &file,name.clone(),stamp).await?;
    db.maintenance(|tx| {
        tx.execute("UPDATE backup_asset_manifests SET status='confirmed' WHERE scope=?1 AND snapshot=?2",rusqlite::params![scope,name])?;
        Ok(())
    })?;
    if let Ok(items)=store.list(&workspace).await {
        db.maintenance(|tx|retention::reconcile(tx,&scope,&items))?;
    }
    db.maintenance(|tx| {
        tx.execute(
            "INSERT INTO backup_records VALUES (?1,'backup',?2,'completed',?3,?4)",
            rusqlite::params![id(), result.backup.name, result.warning, now()],
        )?;
        Ok(())
    })?;
    Ok(result)
}

#[tauri::command]
pub async fn backup_prepare_restore(
    app: AppHandle,
    db: State<'_, Workspace>,
    backups: State<'_, Backups>,
    workspace: String,
    name: String,
) -> Result<String> {
    let mut prepared = backups.prepared.lock().await;
    db.read_running(|_| Ok(()))?;
    let store = store::store(&db)?;
    let file = NamedTempFile::new_in(&backups.files.stage)
        .map_err(file_error)?
        .into_temp_path();
    progress(&app, "download");
    store.download(&workspace, &name, &file).await?;
    progress(&app, "validate");
    let incoming = backups.files.incoming.clone();
    let pending = tokio::task::spawn_blocking(move || {
        let pending = PendingRestore {
            workspace,
            name,
            migration: None,
        };
        restore::prepare_file(&file, &pending)?;
        file.persist(&incoming)
            .map_err(|error| file_error(error.error))?;
        Ok::<_, AppError>(pending)
    })
    .await
    .map_err(|error| AppError::new("BACKUP_VALIDATE", error.to_string()))??;
    let ticket = id();
    if let Some((_, previous)) = prepared.replace((ticket.clone(), pending)) {
        backups.files.discard_migration(&previous);
    }
    Ok(ticket)
}

#[tauri::command]
pub async fn backup_discard_restore(backups: State<'_, Backups>, ticket: String) -> Result<()> {
    let mut prepared = backups.prepared.lock().await;
    if let Some((current, pending)) = prepared.as_ref()
        && current == &ticket
    {
        std::fs::remove_file(&backups.files.incoming).map_err(file_error)?;
        backups.files.discard_migration(pending);
        *prepared = None;
    }
    Ok(())
}

#[tauri::command]
pub async fn backup_export_workspace(
    app: AppHandle,
    db: State<'_, Workspace>,
    assets: State<'_, crate::assets::Assets>,
    backups: State<'_, Backups>,
    preferences: std::collections::BTreeMap<String, serde_json::Value>,
) -> Result<Option<String>> {
    let _guard = backups.prepared.lock().await;
    let workspace = db.read_running(workspace_id)?;
    let Some(path) = crate::assets::publishing::destination(
        &app,
        "工作区迁移包",
        "zip",
        "微信创作工作台-迁移.zip",
    )
    .await?
    else {
        return Ok(None);
    };
    assets.prepare_synced_workspace_export(&db).await?;
    let database = backups.files.database.clone();
    let stage = backups.files.stage.clone();
    let saved = tokio::task::spawn_blocking(move || {
        migration::export(&database, &stage, &workspace, &path, &preferences)?;
        Ok::<_, AppError>(path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| AppError::new("MIGRATION_EXPORT", error.to_string()))??;
    Ok(Some(saved))
}

#[tauri::command(async)]
pub fn backup_take_preferences(
    backups: State<'_, Backups>,
    db: State<'_, Workspace>,
) -> Result<Option<std::collections::BTreeMap<String, serde_json::Value>>> {
    use rusqlite::OptionalExtension;
    if !backups.has_migrated_preferences {
        return Ok(None);
    }
    db.write(|tx| {
        let value: Option<String> = tx
            .query_row(
                "SELECT value FROM app_settings WHERE key='migration_preferences'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let Some(value) = value else {
            return Ok(None);
        };
        tx.execute(
            "DELETE FROM app_settings WHERE key='migration_preferences'",
            [],
        )?;
        serde_json::from_str(&value)
            .map(Some)
            .map_err(|_| AppError::invalid("迁移的界面设置无效"))
    })
}

#[tauri::command]
pub async fn backup_import_workspace(
    app: AppHandle,
    db: State<'_, Workspace>,
    backups: State<'_, Backups>,
) -> Result<Option<String>> {
    use tauri_plugin_dialog::DialogExt;
    db.read_running(|_| Ok(()))?;
    let mut prepared = backups.prepared.lock().await;
    let dialog = app.dialog().file().add_filter("工作区迁移包", &["zip"]);
    let Some(path) = tokio::task::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|error| AppError::new("MIGRATION_IMPORT", error.to_string()))?
    else {
        return Ok(None);
    };
    let path = path
        .into_path()
        .map_err(|error| AppError::new("MIGRATION_IMPORT", error.to_string()))?;
    let stage = backups.files.stage.clone();
    let incoming = backups.files.incoming.clone();
    let pending = tokio::task::spawn_blocking(move || migration::prepare(&path, &stage, &incoming))
        .await
        .map_err(|error| AppError::new("MIGRATION_IMPORT", error.to_string()))??;
    let ticket = id();
    if let Some((_, old)) = prepared.replace((ticket.clone(), pending)) {
        backups.files.discard_migration(&old);
    }
    Ok(Some(ticket))
}

#[tauri::command]
pub async fn backup_commit_restore(
    app: AppHandle,
    backups: State<'_, Backups>,
    db: State<'_, Workspace>,
    assets: State<'_, Assets>,
    imports: State<'_, Imports>,
    ticket: String,
) -> Result<()> {
    let prepared = backups.prepared.lock().await;
    let (_, pending) = prepared
        .as_ref()
        .filter(|(current, _)| current == &ticket)
        .ok_or_else(|| AppError::new("BACKUP_PREPARED", "请重新下载并校验要恢复的快照"))?;
    tokio::join!(assets.wait_uploads(), imports.wait_idle());
    let mut marked = false;
    if let Err(error) = db.close_for_restore(|| {
        backups.files.write_marker(pending)?;
        marked = true;
        Ok(())
    }) {
        if marked {
            backups.files.discard_marker()?;
        }
        return Err(error);
    }
    app.request_restart();
    Ok(())
}

#[tauri::command(async)]
pub fn backup_restore_notice(backups: State<'_, Backups>) -> Option<RestoreNotice> {
    backups.notice.clone()
}
