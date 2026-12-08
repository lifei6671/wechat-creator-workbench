mod collection;
mod facts;
mod followers;
mod importer;
mod jobs;
mod query;
mod repository;
#[cfg(test)]
mod tests;
pub(crate) mod transport;

use crate::db::{AppError, Result, Workspace};
use chrono::NaiveDate;
use serde::Serialize;
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

pub use collection::{analytics_confirm_collection_report, analytics_preview_collection_report};
pub use jobs::{AnalyticsJobs, analytics_import_status};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Changed<'a> {
    account_id: Option<&'a str>,
    publication_id: Option<&'a str>,
}

fn changed(app: &AppHandle, account_id: Option<&str>, publication_id: Option<&str>) {
    let _ = app.emit(
        "analytics-changed",
        Changed {
            account_id,
            publication_id,
        },
    );
    if let Some(sync) = app.try_state::<crate::sync::SyncConnection>() {
        sync.wake();
    }
}

async fn background<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|error| AppError::new("ANALYTICS_TASK", format!("报表任务中断：{error}")))?
}

#[tauri::command]
pub async fn analytics_accounts(app: AppHandle) -> Result<Vec<repository::Account>> {
    background(move || app.state::<Workspace>().read_running(repository::accounts)).await
}

#[tauri::command]
pub async fn analytics_create_account(app: AppHandle, name: String) -> Result<repository::Account> {
    background(move || {
        let account = app
            .state::<Workspace>()
            .write_analytics(|tx| repository::create_account(tx, &name))?;
        changed(&app, Some(&account.id), None);
        Ok(account)
    })
    .await
}

#[tauri::command]
pub async fn analytics_pick_files(app: AppHandle, multiple: bool) -> Result<Vec<PathBuf>> {
    background(move || {
        let picker = app.dialog().file().add_filter("微信报表", &["xls", "xlsx"]);
        let files = if multiple {
            picker.blocking_pick_files().unwrap_or_default()
        } else {
            picker.blocking_pick_file().into_iter().collect()
        };
        files
            .into_iter()
            .map(|file| {
                file.into_path()
                    .map_err(|error| AppError::invalid(error.to_string()))
            })
            .collect()
    })
    .await
}

#[tauri::command]
pub async fn analytics_import_article_report(
    app: AppHandle,
    path: PathBuf,
    entry_id: String,
    account_id: Option<String>,
    publication_id: Option<String>,
    identity_revision: Option<i64>,
) -> Result<repository::ImportRecord> {
    background(move || {
        if publication_id.is_some() != identity_revision.is_some() {
            return Err(AppError::invalid("发布记录身份信息不完整"));
        }
        let bytes = importer::read_bytes(&path)?;
        let jobs = app.state::<AnalyticsJobs>();
        let _parser = jobs.parser.lock().expect("analytics parser lock");
        let file = repository::PreparedImport::parse(&bytes, importer::digest(&bytes))?;
        let record = app.state::<Workspace>().write_analytics(|tx| {
            repository::import_for_entry(
                tx,
                &entry_id,
                account_id.as_deref(),
                publication_id.as_deref().zip(identity_revision),
                &jobs::file_name(&path),
                &file,
            )
        })?;
        changed(
            &app,
            record.account_id.as_deref(),
            record.publication_id.as_deref(),
        );
        Ok(record)
    })
    .await
}

#[tauri::command]
pub async fn analytics_import_files(
    app: AppHandle,
    jobs: State<'_, AnalyticsJobs>,
    paths: Vec<PathBuf>,
    account_id: Option<String>,
) -> Result<String> {
    jobs.start(app, paths, account_id)
}

#[tauri::command]
pub async fn analytics_import_drop(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<repository::ImportRecord> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(AppError::invalid("请发送报表文件字节"));
    };
    let name = request
        .headers()
        .get("x-analytics-name")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| AppError::invalid("缺少报表文件名"))?;
    let mut decoded = url::form_urlencoded::parse(name.as_bytes());
    let (_, name) = decoded
        .next()
        .ok_or_else(|| AppError::invalid("报表文件名无效"))?;
    let account_id = request
        .headers()
        .get("x-analytics-account")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let bytes = bytes.clone();
    let name = name.into_owned();
    background(move || jobs::ingest(&app, &name, &bytes, account_id.as_deref(), None)).await
}

#[tauri::command]
pub async fn analytics_list_imports(
    app: AppHandle,
    account_id: String,
    pending: bool,
    offset: u32,
) -> Result<Vec<repository::ImportRecord>> {
    background(move || {
        app.state::<Workspace>()
            .read_running(|conn| repository::imports(conn, &account_id, pending, offset))
    })
    .await
}

#[tauri::command]
pub async fn analytics_preview_import(
    app: AppHandle,
    import_id: String,
) -> Result<repository::Preview> {
    background(move || {
        app.state::<Workspace>()
            .read_running(|conn| repository::preview(conn, &import_id))
    })
    .await
}

#[tauri::command]
pub async fn analytics_entry_candidates(
    app: AppHandle,
    search: String,
    offset: u32,
) -> Result<Vec<repository::EntryCandidate>> {
    background(move || {
        app.state::<Workspace>()
            .read_running(|conn| repository::entry_candidates(conn, &search, offset))
    })
    .await
}

#[tauri::command]
pub async fn analytics_publications_for_entry(
    app: AppHandle,
    entry_id: String,
    account_id: Option<String>,
) -> Result<Vec<repository::Publication>> {
    background(move || {
        app.state::<Workspace>()
            .read_running(|conn| match account_id {
                Some(account_id) => {
                    repository::publication_candidates(conn, &entry_id, &account_id)
                }
                None => repository::publications_for_entry(conn, &entry_id),
            })
    })
    .await
}

#[tauri::command]
pub async fn analytics_register_publication(
    app: AppHandle,
    account_id: String,
    binding: repository::Binding,
) -> Result<String> {
    background(move || {
        let id = app
            .state::<Workspace>()
            .write_analytics(|tx| repository::select_publication(tx, &account_id, &binding))?;
        changed(&app, Some(&account_id), Some(&id));
        Ok(id)
    })
    .await
}

#[tauri::command]
pub async fn analytics_match_publication(
    app: AppHandle,
    import_id: String,
    account_id: String,
    expected_publication_id: Option<String>,
    binding: repository::Binding,
) -> Result<repository::ImportRecord> {
    background(move || {
        let result = app.state::<Workspace>().write_analytics(|tx| {
            repository::bind(
                tx,
                &import_id,
                &account_id,
                expected_publication_id.as_deref(),
                &binding,
            )
        })?;
        changed(&app, None, None);
        Ok(result)
    })
    .await
}

#[tauri::command]
pub async fn analytics_confirm_account_report(
    app: AppHandle,
    import_id: String,
    account_id: String,
    expected_account: Option<String>,
) -> Result<repository::ImportRecord> {
    background(move || {
        let result = app.state::<Workspace>().write_analytics(|tx| {
            repository::confirm_fans(tx, &import_id, &account_id, expected_account.as_deref())
        })?;
        changed(&app, Some(&account_id), None);
        Ok(result)
    })
    .await
}

#[tauri::command]
pub async fn analytics_revoke_import(
    app: AppHandle,
    import_id: String,
    publication_id: Option<String>,
) -> Result<()> {
    background(move || {
        app.state::<Workspace>()
            .write_analytics(|tx| repository::revoke(tx, &import_id, publication_id.as_deref()))?;
        changed(&app, None, publication_id.as_deref());
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn analytics_reparse_import(
    app: AppHandle,
    import_id: String,
    path: PathBuf,
) -> Result<repository::ImportRecord> {
    background(move || {
        let bytes = importer::read_bytes(&path)?;
        let file = repository::PreparedImport::parse(&bytes, importer::digest(&bytes))?;
        let result = app
            .state::<Workspace>()
            .write_analytics(|tx| repository::reparse(tx, &import_id, &file))?;
        changed(
            &app,
            result.account_id.as_deref(),
            result.publication_id.as_deref(),
        );
        Ok(result)
    })
    .await
}

#[tauri::command]
pub async fn analytics_reaggregate_import(
    app: AppHandle,
    import_id: String,
) -> Result<repository::ImportRecord> {
    background(move || {
        let result = app
            .state::<Workspace>()
            .write_analytics(|tx| repository::rebuild_import(tx, &import_id))?;
        changed(
            &app,
            result.account_id.as_deref(),
            result.publication_id.as_deref(),
        );
        Ok(result)
    })
    .await
}

#[tauri::command]
pub async fn analytics_confirm_period(
    app: AppHandle,
    import_id: String,
    section: importer::Section,
    period: Option<importer::Period>,
    expected: Option<importer::Period>,
) -> Result<repository::ImportRecord> {
    background(move || {
        let result = app.state::<Workspace>().write_analytics(|tx| {
            repository::confirm_period(tx, &import_id, section, period, expected)
        })?;
        changed(
            &app,
            result.account_id.as_deref(),
            result.publication_id.as_deref(),
        );
        Ok(result)
    })
    .await
}

#[tauri::command]
pub async fn analytics_list_conflicts(
    app: AppHandle,
    account_id: String,
    offset: u32,
) -> Result<Vec<facts::Conflict>> {
    background(move || {
        app.state::<Workspace>()
            .read_running(|conn| facts::list(conn, &account_id, offset))
    })
    .await
}

#[tauri::command]
pub async fn analytics_resolve_conflict(
    app: AppHandle,
    resolution: facts::Resolution,
) -> Result<()> {
    background(move || {
        app.state::<Workspace>()
            .write_analytics(|tx| facts::resolve(tx, &resolution))?;
        changed(&app, None, Some(&resolution.publication_id));
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn analytics_article_detail(
    app: AppHandle,
    publication_id: String,
    import_id: Option<String>,
    full: bool,
) -> Result<query::ArticleDetail> {
    background(move || {
        app.state::<Workspace>().read_running(|conn| {
            query::article_detail(conn, &publication_id, import_id.as_deref(), full)
        })
    })
    .await
}

#[tauri::command]
pub async fn analytics_overview(
    app: AppHandle,
    filter: query::Filters,
    from: NaiveDate,
    to: NaiveDate,
    source: String,
) -> Result<query::Overview> {
    background(move || {
        app.state::<Workspace>()
            .read_running(|conn| query::overview(conn, &filter, from, to, &source))
    })
    .await
}

#[tauri::command]
pub async fn analytics_published_articles(
    app: AppHandle,
    account_id: String,
    offset: u32,
    filter: Option<query::ImportFilter>,
) -> Result<Vec<query::PublishedArticle>> {
    background(move || {
        let rows = app
            .state::<Workspace>()
            .read_running(|conn| query::published_articles(conn, &account_id, offset, filter))?;
        Ok(rows
            .into_iter()
            .map(query::PublishedArticleRow::into_article)
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn analytics_list_articles(
    app: AppHandle,
    filter: query::Filters,
    sort: query::Sort,
    offset: u32,
) -> Result<Vec<query::Article>> {
    background(move || {
        app.state::<Workspace>()
            .read_running(|conn| query::articles(conn, &filter, sort, offset))
    })
    .await
}

#[tauri::command]
pub async fn analytics_compare_articles(
    app: AppHandle,
    filter: query::Filters,
    ids: Vec<String>,
) -> Result<Vec<query::Article>> {
    background(move || {
        app.state::<Workspace>()
            .read_running(|conn| query::compare(conn, &filter, &ids))
    })
    .await
}

#[tauri::command]
pub async fn analytics_topic_performance(
    app: AppHandle,
    filter: query::Filters,
) -> Result<Vec<query::Topic>> {
    background(move || {
        app.state::<Workspace>()
            .read_running(|conn| query::topics(conn, &filter))
    })
    .await
}

#[tauri::command]
pub async fn analytics_collection_tasks(
    app: AppHandle,
    publication_id: String,
    mode: String,
) -> Result<Vec<query::CollectionTask>> {
    background(move || {
        app.state::<Workspace>()
            .read_running(|conn| query::collection_tasks(conn, &publication_id, &mode))
    })
    .await
}

#[tauri::command]
pub async fn analytics_account_trends(
    app: AppHandle,
    account_id: String,
    from: Option<NaiveDate>,
    to: Option<NaiveDate>,
) -> Result<Vec<query::AccountDay>> {
    background(move || {
        app.state::<Workspace>()
            .read_running(|conn| match (from, to) {
                (Some(from), Some(to)) => query::account_trends(conn, &account_id, from, to),
                (None, None) => query::recent_account_trends(conn, &account_id),
                _ => Err(AppError::invalid("请选择完整的日期区间")),
            })
    })
    .await
}

#[tauri::command]
pub async fn analytics_record_followers(
    app: AppHandle,
    account_id: String,
    date: NaiveDate,
    total: i64,
    expected: Option<i64>,
) -> Result<()> {
    background(move || {
        app.state::<Workspace>().write_analytics(|tx| {
            followers::record_total(tx, &account_id, date, total, expected)
        })?;
        changed(&app, Some(&account_id), None);
        Ok(())
    })
    .await
}
