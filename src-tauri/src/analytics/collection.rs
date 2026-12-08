use super::{AnalyticsJobs, background, changed, importer, jobs, repository};
use crate::db::{AppError, Result, Workspace};
use rusqlite::{Connection, Transaction, params};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    title: String,
    period: Option<importer::Period>,
    pub(super) confirmation: Confirmation,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Confirmation {
    file_sha256: String,
    identity_revision: i64,
    binding_revision: i64,
    binding_active: bool,
}

fn binding_state(
    conn: &Connection,
    publication: &repository::Publication,
    hash: &str,
) -> Result<(i64, bool)> {
    let (revision, other, active): (i64, bool, bool) = conn.query_row(
        "WITH current AS (SELECT COALESCE(MAX(revision),0) AS revision FROM analytics_sync_sources
          WHERE account_id=?1 AND file_sha256=?2)
        SELECT revision, EXISTS(SELECT 1 FROM analytics_sync_sources s WHERE s.account_id=?1 AND s.file_sha256=?2
           AND s.revision=current.revision AND s.active=1 AND s.publication_id<>?3),
          EXISTS(SELECT 1 FROM analytics_sync_sources s WHERE s.account_id=?1 AND s.file_sha256=?2
           AND s.revision=current.revision AND s.active=1 AND s.publication_id=?3) FROM current",
        params![publication.account_id, hash, publication.id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    if other {
        return Err(AppError::invalid(
            "这份报表已关联其他发布记录，请在「数据管理」中处理",
        ));
    }
    Ok((revision, active))
}

fn check_title(publication: &repository::Publication, file: &importer::ImportFile) -> Result<()> {
    if publication.published_title.trim() != file.report.title.trim() {
        return Err(AppError::invalid(format!(
            "报表《{}》与当前发布标题不一致。如需关联，请在「数据管理」中核对发布记录",
            file.report.title
        )));
    }
    if let (Some(published_on), Some(period)) =
        (&publication.published_on, file.report.daily.period)
        && period.end.to_string().as_str() < published_on.as_str()
    {
        return Err(AppError::invalid(
            "报表的日趋势在当前发布日之前，请核对发布记录",
        ));
    }
    Ok(())
}

pub(super) fn preview(
    conn: &Connection,
    publication_id: &str,
    file: &importer::ImportFile,
) -> Result<Preview> {
    let publication = repository::publication(conn, publication_id)?;
    check_title(&publication, file)?;
    let (binding_revision, binding_active) = binding_state(conn, &publication, &file.sha256)?;
    Ok(Preview {
        title: file.report.title.clone(),
        period: file.report.daily.period,
        confirmation: Confirmation {
            file_sha256: file.sha256.clone(),
            identity_revision: publication.identity_revision,
            binding_revision,
            binding_active,
        },
    })
}

fn read_file(app: &AppHandle, path: &Path) -> Result<importer::ImportFile> {
    let bytes = importer::read_bytes(path)?;
    let jobs = app.state::<AnalyticsJobs>();
    let _parser = jobs.parser.lock().expect("analytics parser lock");
    importer::parse(&bytes)
}

pub(super) fn confirm(
    tx: &Transaction<'_>,
    publication_id: &str,
    expected: &Confirmation,
    name: &str,
    file: importer::ImportFile,
) -> Result<repository::ImportRecord> {
    if file.sha256 != expected.file_sha256 {
        return Err(AppError::invalid("报表文件已变化，请重新选择并预览"));
    }
    let publication = repository::publication(tx, publication_id)?;
    if publication.identity_revision != expected.identity_revision {
        return Err(AppError::conflict(publication.identity_revision));
    }
    check_title(&publication, &file)?;
    let (revision, active) = binding_state(tx, &publication, &file.sha256)?;
    let existing = match repository::existing_file(
        tx,
        Some(&publication.account_id),
        "wechat_article",
        &file.sha256,
    )? {
        Some(record) => Some(record),
        None => repository::existing_file(tx, None, "wechat_article", &file.sha256)?,
    };
    let existing = match existing {
        Some(record) if record.publication_id.as_deref() == Some(publication_id) => {
            if active || revision == 0 {
                return Ok(record);
            }
            return Err(AppError::new(
                "ANALYTICS_BINDING_CHANGED",
                "这份报表的关联已撤销，请在「数据管理」中核对",
            ));
        }
        Some(record) if record.publication_id.is_some() => {
            return Err(AppError::invalid(
                "这份报表已关联其他发布记录，请在「数据管理」中处理",
            ));
        }
        unbound => unbound,
    };
    if (revision, active) != (expected.binding_revision, expected.binding_active) {
        return Err(AppError::new(
            "ANALYTICS_BINDING_CHANGED",
            "报表归属已变化，请重新预览",
        ));
    }
    let record = match existing {
        Some(record) => record,
        None => repository::stage_file(tx, Some(&publication.account_id), name, &file.try_into()?)?,
    };
    repository::bind(
        tx,
        &record.id,
        &publication.account_id,
        None,
        &repository::Binding::Publication {
            id: publication.id,
            identity_revision: expected.identity_revision,
        },
    )
}

#[tauri::command]
pub async fn analytics_preview_collection_report(
    app: AppHandle,
    publication_id: String,
    path: PathBuf,
) -> Result<Preview> {
    background(move || {
        let file = read_file(&app, &path)?;
        app.state::<Workspace>()
            .read_running(|conn| preview(conn, &publication_id, &file))
    })
    .await
}

#[tauri::command]
pub async fn analytics_confirm_collection_report(
    app: AppHandle,
    publication_id: String,
    path: PathBuf,
    confirmation: Confirmation,
) -> Result<()> {
    background(move || {
        let file = read_file(&app, &path)?;
        let record = app.state::<Workspace>().write_analytics(|tx| {
            confirm(
                tx,
                &publication_id,
                &confirmation,
                &jobs::file_name(&path),
                file,
            )
        })?;
        changed(
            &app,
            record.account_id.as_deref(),
            record.publication_id.as_deref(),
        );
        Ok(())
    })
    .await
}
