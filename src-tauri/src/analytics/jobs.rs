use super::{changed, importer, repository};
use crate::db::{AppError, Result, Workspace, id};
use serde::Serialize;
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio_util::sync::CancellationToken;

const MAX_BATCH: usize = 256;
const MAX_JOB_HISTORY: usize = 8;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FileResult {
    name: String,
    import_id: Option<String>,
    error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    id: String,
    pub(super) total: usize,
    pub(super) files: Vec<FileResult>,
    pub(super) finished: bool,
}

#[derive(Default)]
pub struct AnalyticsJobs {
    state: Arc<Mutex<VecDeque<Job>>>,
    pub(super) parser: Mutex<()>,
}

impl AnalyticsJobs {
    pub(super) fn start(
        &self,
        app: AppHandle,
        paths: Vec<PathBuf>,
        account_id: Option<String>,
    ) -> Result<String> {
        if paths.is_empty() || paths.len() > MAX_BATCH {
            return Err(AppError::invalid("请一次选择 1–256 份报表"));
        }
        let lifetime = app.state::<Workspace>().running_lifetime();
        if lifetime.is_cancelled() {
            return Err(AppError::new("EXIT_PENDING", "工作区正在关闭"));
        }
        let job_id = id();
        {
            let mut jobs = self.state.lock().expect("analytics job state");
            if jobs.back().is_some_and(|job| !job.finished) {
                return Err(AppError::new("ANALYTICS_BUSY", "正在导入另一批报表"));
            }
            if jobs.len() == MAX_JOB_HISTORY {
                jobs.pop_front();
            }
            jobs.push_back(Job {
                id: job_id.clone(),
                total: paths.len(),
                files: Vec::new(),
                finished: false,
            });
        }
        let state = Arc::clone(&self.state);
        let worker_id = job_id.clone();
        tauri::async_runtime::spawn_blocking(move || {
            for path in paths {
                if lifetime.is_cancelled() {
                    break;
                }
                let name = file_name(&path);
                let result = ingest_path(&app, &path, account_id.as_deref(), &lifetime);
                let result = match result {
                    Ok(import) => FileResult {
                        name,
                        import_id: Some(import.id),
                        error: None,
                    },
                    Err(error) => FileResult {
                        name,
                        import_id: None,
                        error: Some(error.to_string()),
                    },
                };
                {
                    let mut jobs = state.lock().expect("analytics job state");
                    if let Some(job) = jobs.back_mut() {
                        job.files.push(result);
                    }
                }
                let _ = app.emit("analytics-import-progress", &worker_id);
            }
            {
                let mut jobs = state.lock().expect("analytics job state");
                if let Some(job) = jobs.back_mut() {
                    job.finished = true;
                }
            }
            let _ = app.emit("analytics-import-progress", &worker_id);
        });
        Ok(job_id)
    }
}

#[tauri::command]
pub fn analytics_import_status(jobs: State<'_, AnalyticsJobs>, job_id: String) -> Result<Job> {
    jobs.state
        .lock()
        .expect("analytics job state")
        .iter()
        .find(|job| job.id == job_id)
        .cloned()
        .ok_or_else(|| AppError::new("NOT_FOUND", "找不到这批导入记录"))
}

pub(super) fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

pub(super) fn ingest_path(
    app: &AppHandle,
    path: &Path,
    account_id: Option<&str>,
    cancellation: &CancellationToken,
) -> Result<repository::ImportRecord> {
    let bytes = importer::read_bytes(path)?;
    ingest(
        app,
        &file_name(path),
        &bytes,
        account_id,
        Some(cancellation),
    )
}

pub(super) fn ingest(
    app: &AppHandle,
    name: &str,
    bytes: &[u8],
    account_id: Option<&str>,
    cancellation: Option<&CancellationToken>,
) -> Result<repository::ImportRecord> {
    if name.trim().is_empty() || name.contains(['/', '\\', '\0']) || name.len() > 1024 {
        return Err(AppError::invalid("报表文件名无效"));
    }
    let job_state = app.state::<AnalyticsJobs>();
    let _parser = job_state.parser.lock().expect("analytics parser lock");
    let db = app.state::<Workspace>();
    let hash = importer::digest(bytes);
    let kind = repository::report_type(bytes);
    if let Some(import) =
        db.read_running(|conn| repository::existing_file(conn, account_id, kind, &hash))?
    {
        return Ok(import);
    }
    let file = repository::PreparedImport::parse(bytes, hash)?;
    if cancellation.is_some_and(CancellationToken::is_cancelled) {
        return Err(AppError::new("ANALYTICS_CANCELLED", "导入已停止"));
    }
    let result = db.write_analytics(|tx| {
        if cancellation.is_some_and(CancellationToken::is_cancelled) {
            return Err(AppError::new("ANALYTICS_CANCELLED", "导入已停止"));
        }
        repository::stage_file(tx, account_id, name, &file)
    })?;
    changed(
        app,
        result.account_id.as_deref(),
        result.publication_id.as_deref(),
    );
    Ok(result)
}
