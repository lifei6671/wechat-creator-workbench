use crate::{
    assets::Assets,
    backup::Backups,
    db::{AppError, Result, Workspace, check_integrity, validate_backup_schema, workspace_id},
    wechat_import::Imports,
};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::Mutex;

const FOLDER: &str = "微信创作工作台";

pub struct LocalStorage {
    root: PathBuf,
    config: PathBuf,
    operation: Mutex<()>,
}

#[derive(Deserialize, Serialize)]
struct Configuration {
    directory: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageStatus {
    directory: String,
    busy: bool,
}

fn file_error(error: impl std::fmt::Display) -> AppError {
    AppError::new(
        "STORAGE_FILE",
        format!("无法迁移本地数据：{error}。请检查目录权限和剩余空间后重试"),
    )
}

fn display_path(path: &Path) -> String {
    let value = path.to_string_lossy();
    if let Some(unc) = value.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        value.strip_prefix(r"\\?\").unwrap_or(&value).to_owned()
    }
}

impl LocalStorage {
    pub(crate) fn open(base: &Path) -> Result<Self> {
        fs::create_dir_all(base).map_err(file_error)?;
        let config = base.join("storage.json");
        let root = match fs::read(&config) {
            Ok(bytes) => {
                let saved: Configuration = serde_json::from_slice(&bytes).map_err(|error| {
                    AppError::new("STORAGE_CONFIG", format!("无法读取存储目录设置：{error}"))
                })?;
                if !saved.directory.is_absolute() || !saved.directory.join("content.db").is_file() {
                    return Err(AppError::new(
                        "STORAGE_UNAVAILABLE",
                        format!(
                            "存储目录不可用：{}。请连接对应磁盘并确认目录权限后重试",
                            display_path(&saved.directory)
                        ),
                    ));
                }
                saved.directory
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let root = base.join("workspace");
                fs::create_dir_all(&root).map_err(file_error)?;
                root
            }
            Err(error) => return Err(file_error(error)),
        };
        Ok(Self {
            root,
            config,
            operation: Mutex::new(()),
        })
    }

    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    fn try_operation(&self) -> Result<tokio::sync::MutexGuard<'_, ()>> {
        self.operation
            .try_lock()
            .map_err(|_| AppError::new("STORAGE_BUSY", "正在迁移本地数据，无法再次更改目录"))
    }

    fn destination(&self, parent: &Path) -> Result<PathBuf> {
        if !parent.is_absolute() {
            return Err(AppError::invalid("请选择完整的存储目录"));
        }
        let parent = parent.canonicalize().map_err(file_error)?;
        let target = parent.join(FOLDER);
        self.validate_destination(&target)?;
        Ok(target)
    }

    fn validate_destination(&self, target: &Path) -> Result<()> {
        if !target.is_absolute() || target.file_name().is_none_or(|name| name != FOLDER) {
            return Err(AppError::invalid(
                "新目录必须是所选目录下的“微信创作工作台”文件夹",
            ));
        }
        let parent = target
            .parent()
            .expect("absolute destination has parent")
            .canonicalize()
            .map_err(file_error)?;
        let source = self.root.canonicalize().map_err(file_error)?;
        let resolved = match fs::symlink_metadata(target) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(AppError::invalid("新目录必须是普通文件夹，请选择其他目录"));
                }
                target.canonicalize().map_err(file_error)?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => parent.join(FOLDER),
            Err(error) => return Err(file_error(error)),
        };
        if source.starts_with(&resolved) || resolved.starts_with(&source) {
            return Err(AppError::invalid(
                "新目录不能与当前目录相同，也不能互相包含",
            ));
        }
        if target.try_exists().map_err(file_error)?
            && fs::read_dir(target)
                .map_err(file_error)?
                .next()
                .transpose()
                .map_err(file_error)?
                .is_some()
        {
            return Err(AppError::invalid(
                "新目录中已有文件，请选择其他目录，避免覆盖现有数据",
            ));
        }
        Ok(())
    }

    fn migrate(&self, target: &Path, progress: impl Fn(&'static str)) -> Result<()> {
        self.validate_destination(target)?;
        let parent = target.parent().expect("validated destination has parent");
        let staging = tempfile::Builder::new()
            .prefix(".wechat-storage-")
            .tempdir_in(parent)
            .map_err(file_error)?;
        progress("copy");
        for entry in walkdir::WalkDir::new(&self.root).min_depth(1) {
            let entry = entry.map_err(file_error)?;
            let relative = entry
                .path()
                .strip_prefix(&self.root)
                .expect("entry belongs to source");
            if matches!(relative.to_str(), Some("content.db-wal" | "content.db-shm")) {
                continue;
            }
            let destination = staging.path().join(relative);
            if entry.file_type().is_dir() {
                fs::create_dir(&destination).map_err(file_error)?;
            } else if entry.file_type().is_file() {
                copy_verified(entry.path(), &destination)?;
            } else {
                return Err(AppError::new(
                    "STORAGE_LINK",
                    format!(
                        "数据目录包含不支持迁移的链接或特殊文件：{}",
                        display_path(entry.path())
                    ),
                ));
            }
        }
        progress("verify");
        let original = Connection::open_with_flags(
            self.root.join("content.db"),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        let migrated = Connection::open_with_flags(
            staging.path().join("content.db"),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?;
        validate_backup_schema(&migrated)?;
        check_integrity(&migrated)?;
        if workspace_id(&original)? != workspace_id(&migrated)? {
            return Err(AppError::new(
                "STORAGE_VERIFY",
                "迁移后的工作区身份不一致，已保留原目录",
            ));
        }
        drop((original, migrated));

        let mut config = tempfile::NamedTempFile::new_in(
            self.config.parent().expect("storage config has parent"),
        )
        .map_err(file_error)?;
        serde_json::to_writer(
            &mut config,
            &Configuration {
                directory: target.to_owned(),
            },
        )
        .map_err(file_error)?;
        config.as_file().sync_all().map_err(file_error)?;
        self.validate_destination(target)?;
        if target.try_exists().map_err(file_error)? {
            fs::remove_dir(target).map_err(file_error)?;
        }
        fs::rename(staging.path(), target).map_err(file_error)?;
        // Only the directory promoted from our private staging directory is removed on failure.
        if let Err(error) = config.persist(&self.config) {
            fs::remove_dir_all(target).map_err(file_error)?;
            return Err(file_error(error.error));
        }
        progress("restart");
        Ok(())
    }
}

fn copy_verified(source: &Path, destination: &Path) -> Result<()> {
    let mut source = File::open(source).map_err(file_error)?;
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_err(file_error)?;
    let mut expected = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let size = source.read(&mut buffer).map_err(file_error)?;
        if size == 0 {
            break;
        }
        expected.update(&buffer[..size]);
        output.write_all(&buffer[..size]).map_err(file_error)?;
    }
    output.sync_all().map_err(file_error)?;
    drop(output);
    let mut copied = File::open(destination).map_err(file_error)?;
    let mut actual = Sha256::new();
    loop {
        let size = copied.read(&mut buffer).map_err(file_error)?;
        if size == 0 {
            break;
        }
        actual.update(&buffer[..size]);
    }
    if expected.finalize() != actual.finalize() {
        return Err(AppError::new(
            "STORAGE_VERIFY",
            "迁移文件校验失败，已保留原目录，请检查磁盘后重试",
        ));
    }
    Ok(())
}

#[tauri::command(async)]
pub fn storage_status(storage: State<'_, LocalStorage>) -> StorageStatus {
    StorageStatus {
        directory: display_path(&storage.root),
        busy: storage.operation.try_lock().is_err(),
    }
}

#[tauri::command]
pub async fn storage_choose_directory(
    app: AppHandle,
    storage: State<'_, LocalStorage>,
    db: State<'_, Workspace>,
) -> Result<Option<String>> {
    let _operation = storage.try_operation()?;
    db.read_running(|_| Ok(()))?;
    let dialog = app.dialog().file();
    let folder = tokio::task::spawn_blocking(move || dialog.blocking_pick_folder())
        .await
        .map_err(|error| AppError::new("STORAGE_DIALOG", error.to_string()))?;
    let Some(folder) = folder else {
        return Ok(None);
    };
    let parent = folder.into_path().map_err(file_error)?;
    let handle = app.clone();
    tokio::task::spawn_blocking(move || {
        handle
            .state::<LocalStorage>()
            .destination(&parent)
            .map(|path| Some(display_path(&path)))
    })
    .await
    .map_err(|error| AppError::new("STORAGE_DIRECTORY", error.to_string()))?
}

#[tauri::command]
pub async fn storage_commit_migration(
    app: AppHandle,
    storage: State<'_, LocalStorage>,
    backups: State<'_, Backups>,
    assets: State<'_, Assets>,
    imports: State<'_, Imports>,
    directory: String,
) -> Result<()> {
    let _operation = storage.try_operation()?;
    let _backups = backups.pause_for_storage()?;
    let _ = app.emit_to("main", "storage-progress", "wait");
    let _versions = assets.version_gate.lock().await;
    tokio::join!(assets.wait_uploads(), imports.wait_idle());
    let worker = app.clone();
    let result = tokio::task::spawn_blocking(move || {
        let storage = worker.state::<LocalStorage>();
        let db = worker.state::<Workspace>();
        let target = PathBuf::from(directory);
        storage.validate_destination(&target)?;
        let result = db.relocate_storage(&storage.root, || {
            storage.migrate(&target, |stage| {
                let _ = worker.emit_to("main", "storage-progress", stage);
            })
        });
        if result.is_err() {
            let notify = worker.clone();
            db.start_search_index(move || {
                let _ = notify.emit("workspace-changed", ());
            })?;
        }
        result
    })
    .await
    .map_err(|error| AppError::new("STORAGE_MIGRATION", error.to_string()))?;
    result?;
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests;
