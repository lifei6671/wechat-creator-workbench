use super::importer::ImportFile;
use super::importer::{self, PARSER_VERSION, Period, Report, Section};
use super::{facts, followers, transport};
use crate::{
    content::publication::article_url,
    db::{AppError, Result, id, now},
};
use chrono::{DateTime, FixedOffset, NaiveDate};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use url::Url;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Account {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Publication {
    pub id: String,
    pub account_id: String,
    pub entry_id: Option<String>,
    pub published_title: String,
    pub published_url: String,
    pub published_on: Option<String>,
    pub identity_revision: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportRecord {
    pub id: String,
    pub account_id: Option<String>,
    pub publication_id: Option<String>,
    pub source_name: String,
    pub title: String,
    pub imported_at: i64,
    pub status: String,
    pub daily_start: Option<String>,
    pub daily_end: Option<String>,
    pub report_type: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EntryCandidate {
    pub id: String,
    pub version: i64,
    pub title: String,
    pub url: String,
    pub published_on: Option<NaiveDate>,
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Binding {
    Publication {
        id: String,
        identity_revision: i64,
    },
    Entry {
        id: String,
        version: i64,
        #[serde(default)]
        new_publication: bool,
    },
    CorrectDate {
        id: String,
        identity_revision: i64,
        entry_version: i64,
    },
    ReattachEntry {
        id: String,
        identity_revision: i64,
        entry_id: String,
        entry_version: i64,
    },
}

pub(super) fn accounts(conn: &Connection) -> Result<Vec<Account>> {
    let mut stmt = conn.prepare("SELECT id,name FROM analytics_accounts ORDER BY created_at,id")?;
    Ok(stmt
        .query_map([], |row| {
            Ok(Account {
                id: row.get(0)?,
                name: row.get(1)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?)
}

pub(super) fn create_account(tx: &Transaction<'_>, name: &str) -> Result<Account> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 100 {
        return Err(AppError::invalid("请输入 1–100 字的公众号名称"));
    }
    if tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM analytics_accounts WHERE name=?1)",
        [name],
        |row| row.get::<_, bool>(0),
    )? {
        return Err(AppError::invalid("已存在同名公众号"));
    }
    let id = id();
    tx.execute(
        "INSERT INTO analytics_accounts(id,name,created_at) VALUES (?1,?2,?3)",
        params![id, name, now()],
    )?;
    Ok(Account {
        id,
        name: name.into(),
    })
}

pub(super) fn import_for_entry(
    tx: &Transaction<'_>,
    entry_id: &str,
    account_id: Option<&str>,
    selected_publication: Option<(&str, i64)>,
    name: &str,
    file: &PreparedImport,
) -> Result<ImportRecord> {
    if file.report_type != "wechat_article" {
        return Err(AppError::invalid("请选择单篇文章的数据明细报表"));
    }
    let entry = current_entry(tx, entry_id)?;
    let selected = selected_publication
        .map(|(id, revision)| {
            let record = publication(tx, id)?;
            if record.entry_id.as_deref() != Some(entry_id)
                || account_id.is_some_and(|account| account != record.account_id)
            {
                return Err(AppError::invalid("发布记录与当前文章或公众号不一致"));
            }
            if record.identity_revision != revision {
                return Err(AppError::conflict(record.identity_revision));
            }
            Ok(record)
        })
        .transpose()?;
    let account_id = selected
        .as_ref()
        .map(|record| record.account_id.as_str())
        .or(account_id);
    let account_id = match account_id {
        Some(id) => id.to_owned(),
        None => {
            let mut stmt =
                tx.prepare("SELECT DISTINCT author FROM wechat_author_entries WHERE entry_id=?1")?;
            let names = stmt
                .query_map([entry_id], |row| row.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            if names.len() != 1 {
                return Err(AppError::invalid(
                    "请在文章属性中填写唯一的微信公众号作者后导入",
                ));
            }
            let matches: Vec<_> = accounts(tx)?
                .into_iter()
                .filter(|account| account.name == names[0])
                .collect();
            match matches.as_slice() {
                [account] => account.id.clone(),
                [] => create_account(tx, &names[0])?.id,
                _ => {
                    return Err(AppError::invalid(
                        "存在同名公众号，请从对应公众号的文章列表导入",
                    ));
                }
            }
        }
    };
    let publication_id = if let Some(record) = selected {
        record.id
    } else {
        select_publication(
            tx,
            &account_id,
            &Binding::Entry {
                id: entry_id.to_owned(),
                version: entry.version,
                new_publication: false,
            },
        )?
    };
    let file = importer::ImportFile {
        sha256: file.hash.clone(),
        report: decode(&file.payload)?,
    };
    let confirmation = super::collection::preview(tx, &publication_id, &file)?.confirmation;
    super::collection::confirm(tx, &publication_id, &confirmation, name, file)
}

fn import_summary(row: &rusqlite::Row<'_>) -> rusqlite::Result<ImportRecord> {
    Ok(ImportRecord {
        id: row.get(0)?,
        account_id: row.get(1)?,
        publication_id: row.get(2)?,
        source_name: row.get(3)?,
        title: row.get(4)?,
        imported_at: row.get(5)?,
        status: row.get(6)?,
        daily_start: row.get(7)?,
        daily_end: row.get(8)?,
        report_type: row.get(9)?,
    })
}

const SELECT_IMPORT: &str =
    "SELECT id,account_id,publication_id,source_name,normalized_payload ->> '$.title',
            imported_at,status,normalized_payload ->> '$.daily.period.start',
            normalized_payload ->> '$.daily.period.end',report_type FROM analytics_imports";

fn import_record(conn: &Connection, id: &str) -> Result<ImportRecord> {
    Ok(conn.query_row(
        &format!("{SELECT_IMPORT} WHERE id=?1"),
        [id],
        import_summary,
    )?)
}

pub(super) fn publication_imports(conn: &Connection, id: &str) -> Result<Vec<ImportRecord>> {
    let mut stmt = conn.prepare(&format!(
        "{SELECT_IMPORT}
        WHERE publication_id=?1 ORDER BY imported_at DESC,id LIMIT 100"
    ))?;
    Ok(stmt
        .query_map([id], import_summary)?
        .collect::<rusqlite::Result<_>>()?)
}

pub(super) fn imports(
    conn: &Connection,
    account_id: &str,
    pending: bool,
    offset: u32,
) -> Result<Vec<ImportRecord>> {
    let status = if pending {
        "status='pending'"
    } else {
        "status<>'pending'"
    };
    let mut stmt = conn.prepare(&format!(
        "{SELECT_IMPORT}
        WHERE (account_id=?1 OR account_id IS NULL) AND {status}
        ORDER BY imported_at DESC,id LIMIT 50 OFFSET ?2"
    ))?;
    Ok(stmt
        .query_map(params![account_id, offset], import_summary)?
        .collect::<rusqlite::Result<_>>()?)
}

pub(super) struct PreparedImport {
    hash: String,
    payload: String,
    report_type: &'static str,
}

pub(super) fn report_type(bytes: &[u8]) -> &'static str {
    if importer::is_html(bytes) {
        "wechat_fans"
    } else {
        "wechat_article"
    }
}

impl PreparedImport {
    pub(super) fn parse(bytes: &[u8], hash: String) -> Result<Self> {
        if importer::is_html(bytes) {
            let report = followers::parse(bytes)?;
            return Ok(Self {
                hash,
                payload: encode(&report)?,
                report_type: "wechat_fans",
            });
        }
        Self::try_from(importer::parse(bytes)?)
    }
}

impl TryFrom<ImportFile> for PreparedImport {
    type Error = AppError;

    fn try_from(file: ImportFile) -> Result<Self> {
        Ok(Self {
            hash: file.sha256,
            payload: encode(&file.report)?,
            report_type: "wechat_article",
        })
    }
}

pub(super) fn stage_file(
    tx: &Transaction<'_>,
    account_id: Option<&str>,
    name: &str,
    file: &PreparedImport,
) -> Result<ImportRecord> {
    if let Some(existing) = same_file(tx, account_id, file.report_type, &file.hash)? {
        return import_record(tx, &existing);
    }
    let id = id();
    tx.execute("INSERT INTO analytics_imports
        (id,account_id,report_type,file_sha256,source_name,parser_version,imported_at,status,normalized_payload)
        VALUES (?1,?2,?3,?4,?5,?6,?7,'pending',?8)",
        params![id, account_id, file.report_type, file.hash, name, PARSER_VERSION, now(), file.payload])?;
    import_record(tx, &id)
}

fn same_file(
    conn: &Connection,
    account_id: Option<&str>,
    kind: &str,
    hash: &str,
) -> Result<Option<String>> {
    let sql = if account_id.is_some() {
        "SELECT id FROM analytics_imports WHERE account_id=?1 AND report_type=?2 AND file_sha256=?3"
    } else {
        "SELECT id FROM analytics_imports WHERE account_id IS NULL AND report_type=?2 AND file_sha256=?3"
    };
    Ok(conn
        .query_row(sql, params![account_id, kind, hash], |row| row.get(0))
        .optional()?)
}

pub(super) fn existing_file(
    conn: &Connection,
    account_id: Option<&str>,
    kind: &str,
    hash: &str,
) -> Result<Option<ImportRecord>> {
    same_file(conn, account_id, kind, hash)?
        .map(|id| import_record(conn, &id))
        .transpose()
}

#[derive(Debug, Serialize)]
#[serde(tag = "reportType", content = "report", rename_all = "snake_case")]
pub(crate) enum Preview {
    WechatArticle(Report),
    WechatFans(followers::Report),
}

pub(super) fn preview(conn: &Connection, id: &str) -> Result<Preview> {
    let import = import_record(conn, id)?;
    if import.report_type == "wechat_article" {
        return report(conn, id).map(Preview::WechatArticle);
    }
    let payload: String = conn.query_row(
        "SELECT normalized_payload FROM analytics_imports WHERE id=?1",
        [id],
        |row| row.get(0),
    )?;
    decode(&payload).map(Preview::WechatFans)
}

pub(super) fn report(conn: &Connection, import_id: &str) -> Result<Report> {
    let (payload, periods): (String, Option<String>) = conn.query_row(
        "SELECT normalized_payload,confirmed_periods FROM analytics_imports WHERE id=?1",
        [import_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    parse_report(&payload, periods.as_deref())
}

pub(super) fn parse_report(payload: &str, periods: Option<&str>) -> Result<Report> {
    let mut report: Report = decode(payload)?;
    if let Some(periods) = periods {
        for (section, period) in decode::<BTreeMap<Section, Period>>(periods)? {
            let scope = match section {
                Section::Summary => Some(&mut report.summary.period),
                Section::Conversion => report.conversion.as_mut().map(|block| &mut block.period),
                Section::Gender | Section::Age | Section::Region => report
                    .audiences
                    .get_mut(&section)
                    .map(|block| &mut block.period),
                Section::Daily => None,
            };
            if let Some(scope) = scope {
                *scope = Some(period);
            }
        }
    }
    Ok(report)
}

pub(super) fn confirm_period(
    tx: &Transaction<'_>,
    import_id: &str,
    section: Section,
    period: Option<Period>,
    expected: Option<Period>,
) -> Result<ImportRecord> {
    let report = report(tx, import_id)?;
    match section {
        Section::Summary => {}
        Section::Conversion if report.conversion.is_some() => {}
        Section::Gender | Section::Age | Section::Region
            if report.audiences.contains_key(&section) => {}
        _ => return Err(AppError::invalid("报表没有该统计区块")),
    }
    if period.is_some_and(|period| period.start > period.end) {
        return Err(AppError::invalid("统计开始日期晚于结束日期"));
    }
    let stored: Option<String> = tx.query_row(
        "SELECT confirmed_periods FROM analytics_imports WHERE id=?1",
        [import_id],
        |row| row.get(0),
    )?;
    let mut periods: BTreeMap<Section, Period> = stored
        .as_deref()
        .map(decode)
        .transpose()?
        .unwrap_or_default();
    if periods.get(&section).copied() != expected {
        return Err(AppError::new(
            "ANALYTICS_PERIOD_CHANGED",
            "报表统计区间已变化，请刷新后重试",
        ));
    }
    if let Some(period) = period {
        periods.insert(section, period);
    } else {
        periods.remove(&section);
    }
    tx.execute("UPDATE analytics_imports SET confirmed_periods=?2,input_revision=input_revision+1 WHERE id=?1", params![import_id, encode(&periods)?])?;
    rebuild_import(tx, import_id)
}

pub(super) fn entry_candidates(
    conn: &Connection,
    search: &str,
    offset: u32,
) -> Result<Vec<EntryCandidate>> {
    let search = search.trim();
    let mut stmt = conn.prepare(
        "SELECT e.id,e.version,e.title,e.published_at,
            COALESCE((SELECT trim(value ->> '$.url') FROM json_each(e.publication_platforms)
                      WHERE trim(value ->> '$.platform')='微信公众号' LIMIT 1), trim(e.published_url))
         FROM entries e WHERE e.kind='article' AND e.status='published' AND e.deleted_at IS NULL
            AND instr(lower(e.title),lower(?1))>0
         ORDER BY e.published_at DESC,e.id",
    )?;
    // Preserve pagination over valid WeChat candidates even with older, invalid publication URLs.
    let entries = stmt.query_map([search], entry_row)?;
    let mut candidates = Vec::new();
    let mut remaining_offset = offset;
    for entry in entries {
        let entry = entry?;
        if article_url(&entry.url).is_some() {
            if remaining_offset > 0 {
                remaining_offset -= 1;
                continue;
            }
            candidates.push(entry);
            if candidates.len() == 50 {
                break;
            }
        }
    }
    Ok(candidates)
}

fn entry_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<EntryCandidate> {
    let timestamp: Option<i64> = row.get(3)?;
    Ok(EntryCandidate {
        id: row.get(0)?,
        version: row.get(1)?,
        title: row.get(2)?,
        published_on: timestamp.and_then(beijing_date),
        url: row.get(4)?,
    })
}

fn current_entry(conn: &Connection, id: &str) -> Result<EntryCandidate> {
    Ok(conn.query_row(
        "SELECT e.id,e.version,e.title,e.published_at,
            COALESCE((SELECT trim(value ->> '$.url') FROM json_each(e.publication_platforms)
                      WHERE trim(value ->> '$.platform')='微信公众号' LIMIT 1), trim(e.published_url))
         FROM entries e WHERE e.id=?1 AND e.kind='article' AND e.status='published' AND e.deleted_at IS NULL",
        [id], entry_row,
    )?)
}

fn link_key(url: &str) -> Result<String> {
    article_url(url).ok_or_else(|| AppError::invalid("请先填写有效的微信公众号发布链接"))
}

fn check_account_key(tx: &Transaction<'_>, account_id: &str, external_key: &str) -> Result<()> {
    let url = Url::parse(external_key).map_err(|_| AppError::invalid("微信公众号发布链接无效"))?;
    let account_key = url
        .query_pairs()
        .find(|(key, _)| key == "__biz")
        .map(|(_, value)| value);
    let Some(account_key) = account_key.filter(|value| !value.is_empty()) else {
        return Err(AppError::invalid("微信公众号发布链接缺少账号标识"));
    };
    let existing: Option<String> = tx.query_row(
        "SELECT wechat_account_key FROM analytics_accounts WHERE id=?1",
        [account_id],
        |row| row.get(0),
    )?;
    if existing.as_deref().is_some_and(|existing| existing != account_key)
        || tx.query_row("SELECT EXISTS(SELECT 1 FROM analytics_accounts WHERE id<>?1 AND wechat_account_key=?2)",
            params![account_id, account_key], |row| row.get::<_, bool>(0))?
    {
        return Err(AppError::invalid("该微信发布链接属于另一个公众号"));
    }
    if existing.is_none() {
        tx.execute(
            "UPDATE analytics_accounts SET wechat_account_key=?2 WHERE id=?1",
            params![account_id, account_key],
        )?;
    }
    Ok(())
}

pub(super) fn beijing_date(timestamp: i64) -> Option<NaiveDate> {
    let date = DateTime::from_timestamp_millis(timestamp)?;
    Some(
        date.with_timezone(&FixedOffset::east_opt(8 * 3600)?)
            .date_naive(),
    )
}

fn publication_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Publication> {
    Ok(Publication {
        id: row.get(0)?,
        account_id: row.get(1)?,
        entry_id: row.get(2)?,
        published_title: row.get(3)?,
        published_url: row.get(4)?,
        published_on: row.get(5)?,
        identity_revision: row.get(6)?,
    })
}

const SELECT_PUBLICATION: &str =
    "SELECT id,account_id,entry_id,published_title,published_url,published_on,identity_revision
     FROM analytics_publications";

pub(super) fn publication(conn: &Connection, id: &str) -> Result<Publication> {
    Ok(conn.query_row(
        &format!("{SELECT_PUBLICATION} WHERE id=?1"),
        [id],
        publication_row,
    )?)
}

pub(super) fn publications_for_entry(
    conn: &Connection,
    entry_id: &str,
) -> Result<Vec<Publication>> {
    let mut stmt = conn.prepare(&format!(
        "{SELECT_PUBLICATION} WHERE entry_id=?1 ORDER BY published_on DESC,id"
    ))?;
    Ok(stmt
        .query_map([entry_id], publication_row)?
        .collect::<rusqlite::Result<_>>()?)
}

pub(super) fn publication_candidates(
    conn: &Connection,
    entry_id: &str,
    account_id: &str,
) -> Result<Vec<Publication>> {
    let entry = current_entry(conn, entry_id)?;
    let url = article_url(&entry.url);
    let external = url
        .as_deref()
        .filter(|url| url.starts_with("https://mp.weixin.qq.com/s?"));
    let mut stmt = conn.prepare(&format!(
        "{SELECT_PUBLICATION} WHERE account_id=?1 AND (entry_id=?2 OR external_key=?3)
        ORDER BY published_on DESC,id"
    ))?;
    Ok(stmt
        .query_map(params![account_id, entry_id, external], publication_row)?
        .collect::<rusqlite::Result<_>>()?)
}

pub(super) fn select_publication(
    tx: &Transaction<'_>,
    account_id: &str,
    binding: &Binding,
) -> Result<String> {
    match binding {
        Binding::Publication {
            id,
            identity_revision,
        } => {
            let record = publication(tx, id)?;
            if record.account_id != account_id {
                return Err(AppError::invalid("发布记录归属另一个公众号"));
            }
            if record.identity_revision != *identity_revision {
                return Err(AppError::conflict(record.identity_revision));
            }
            Ok(record.id)
        }
        Binding::Entry {
            id: entry_id,
            version,
            new_publication,
        } => {
            let entry = current_entry(tx, entry_id)?;
            if entry.version != *version {
                return Err(AppError::conflict(entry.version));
            }
            let canonical = link_key(&entry.url)?;
            let external_key = canonical
                .starts_with("https://mp.weixin.qq.com/s?")
                .then_some(&canonical);
            if let Some(key) = external_key {
                check_account_key(tx, account_id, key)?;
            }
            let date = entry.published_on.map(|date| date.to_string());
            let existing: Option<Publication> = tx
                .query_row(
                    &format!(
                        "{SELECT_PUBLICATION} WHERE account_id=?1 AND
                     (external_key=?2 OR (?2 IS NULL AND entry_id=?3 AND url_key=?4))
                     ORDER BY id LIMIT 1"
                    ),
                    params![account_id, external_key, entry_id, canonical],
                    publication_row,
                )
                .optional()?;
            if let Some(existing) = existing {
                if existing
                    .entry_id
                    .as_deref()
                    .is_some_and(|id| id != entry_id)
                    || existing.published_on != date
                {
                    return Err(AppError::invalid(
                        "当前文章的发布信息与已确认发布记录不同，请选择已有发布记录",
                    ));
                }
                if existing.entry_id.is_none() || existing.published_url != entry.url {
                    tx.execute(
                        "UPDATE analytics_publications SET entry_id=?2,published_url=?3,identity_revision=identity_revision+1 WHERE id=?1",
                        params![existing.id, entry_id, entry.url],
                    )?;
                }
                return Ok(existing.id);
            }
            if !new_publication && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM analytics_publications WHERE account_id=?1 AND entry_id=?2)",
                params![account_id, entry_id], |row| row.get::<_, bool>(0),
            )? {
                return Err(AppError::invalid("微信发布链接已变化，请选择原记录或明确登记为另一次发布"));
            }
            let identity = external_key.map(String::as_str).unwrap_or(entry_id);
            let id = hex::encode(Sha256::digest(
                format!("publication/{account_id}/{identity}/{canonical}").as_bytes(),
            ));
            tx.execute(
                "INSERT INTO analytics_publications
                     (id,account_id,entry_id,published_title,published_url,url_key,external_key,published_on)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
                params![id, account_id, entry_id, entry.title, entry.url, canonical, external_key, date],
            )?;
            Ok(id)
        }
        Binding::CorrectDate {
            id,
            identity_revision,
            entry_version,
        } => {
            let record = publication(tx, id)?;
            if record.account_id != account_id || record.identity_revision != *identity_revision {
                return Err(AppError::conflict(record.identity_revision));
            }
            let entry = current_entry(
                tx,
                record
                    .entry_id
                    .as_deref()
                    .ok_or_else(|| AppError::invalid("发布记录尚未绑定工作台文章"))?,
            )?;
            if entry.version != *entry_version {
                return Err(AppError::conflict(entry.version));
            }
            if link_key(&entry.url)? != link_key(&record.published_url)? {
                return Err(AppError::invalid(
                    "微信发布身份发生变化，请保留原记录或登记另一次发布",
                ));
            }
            tx.execute("UPDATE analytics_publications SET published_on=?2,published_url=?3,identity_revision=identity_revision+1
                        WHERE id=?1 AND (published_on IS NOT ?2 OR published_url<>?3)", params![id, entry.published_on, entry.url])?;
            Ok(record.id)
        }
        Binding::ReattachEntry {
            id,
            identity_revision,
            entry_id,
            entry_version,
        } => {
            let record = publication(tx, id)?;
            if record.account_id != account_id || record.identity_revision != *identity_revision {
                return Err(AppError::conflict(record.identity_revision));
            }
            let entry = current_entry(tx, entry_id)?;
            if entry.version != *entry_version {
                return Err(AppError::conflict(entry.version));
            }
            let canonical = link_key(&entry.url)?;
            if !canonical.starts_with("https://mp.weixin.qq.com/s?")
                || canonical != link_key(&record.published_url)?
            {
                return Err(AppError::invalid("无法核实两条记录是同一次发布"));
            }
            tx.execute("UPDATE analytics_publications SET entry_id=?2,identity_revision=identity_revision+1
                WHERE id=?1 AND entry_id IS NOT ?2",params![id,entry_id])?;
            Ok(record.id)
        }
    }
}

pub(super) fn bind(
    tx: &Transaction<'_>,
    import_id: &str,
    account_id: &str,
    expected_publication_id: Option<&str>,
    binding: &Binding,
) -> Result<ImportRecord> {
    let mut old = import_record(tx, import_id)?;
    if old.report_type != "wechat_article"
        || old.publication_id.as_deref() != expected_publication_id
    {
        return Err(AppError::new(
            "ANALYTICS_BINDING_CHANGED",
            "报表关联已变化，请刷新后重试",
        ));
    }
    let hash: String = tx.query_row(
        "SELECT file_sha256 FROM analytics_imports WHERE id=?1",
        [import_id],
        |row| row.get(0),
    )?;
    if old.account_id.as_deref() != Some(account_id)
        && let Some(existing) = same_file(tx, Some(account_id), "wechat_article", &hash)?
    {
        let existing = import_record(tx, &existing)?;
        if old.account_id.is_some() {
            return Err(AppError::invalid(
                "该公众号已保存同一份报表，请处理已有记录",
            ));
        }
        tx.execute("DELETE FROM analytics_imports WHERE id=?1", [import_id])?;
        if existing.publication_id.is_some() {
            return Ok(existing);
        }
        old = existing;
    }
    let publication_id = select_publication(tx, account_id, binding)?;
    if old.publication_id.as_deref() == Some(&publication_id) {
        return Ok(old);
    }
    if let Some(old_id) = &old.publication_id {
        transport::require_history(tx, old_id)?;
        transport::require_history(tx, &publication_id)?;
        if old.account_id.as_deref() != Some(account_id)
            && let Some(old_account) = &old.account_id
        {
            transport::bind_source(tx, old_account, &hash, Some(old_id), None)?;
        }
    }
    transport::bind_source(
        tx,
        account_id,
        &hash,
        old.publication_id
            .as_deref()
            .filter(|_| old.account_id.as_deref() == Some(account_id)),
        Some(&publication_id),
    )?;
    tx.execute(
        "UPDATE analytics_imports SET account_id=?2,publication_id=?3,status='matched' WHERE id=?1",
        params![old.id, account_id, publication_id],
    )?;
    if let Some(old_publication_id) = &old.publication_id {
        facts::rebuild(tx, old_publication_id)?;
        transport::mark_publications(tx, &[old_publication_id, &publication_id])?;
    } else {
        transport::mark_publications(tx, &[&publication_id])?;
    }
    facts::rebuild(tx, &publication_id)?;
    import_record(tx, &old.id)
}

pub(super) fn confirm_fans(
    tx: &Transaction<'_>,
    id: &str,
    account_id: &str,
    expected_account: Option<&str>,
) -> Result<ImportRecord> {
    let mut old = import_record(tx, id)?;
    if old.report_type != "wechat_fans"
        || old.account_id.as_deref() != expected_account
        || old.status == "matched"
    {
        return Err(AppError::new(
            "ANALYTICS_BINDING_CHANGED",
            "报表归属已变化，请刷新后重试",
        ));
    }
    let hash: String = tx.query_row(
        "SELECT file_sha256 FROM analytics_imports WHERE id=?1",
        [id],
        |row| row.get(0),
    )?;
    if old.account_id.as_deref() != Some(account_id)
        && let Some(existing) = same_file(tx, Some(account_id), "wechat_fans", &hash)?
    {
        if old.account_id.is_some() {
            return Err(AppError::invalid("该公众号已保存同一份报表"));
        }
        tx.execute("DELETE FROM analytics_imports WHERE id=?1", [id])?;
        old = import_record(tx, &existing)?;
        if old.status == "matched" {
            return Ok(old);
        }
    }
    tx.execute(
        "UPDATE analytics_imports SET status='matched',account_id=?2 WHERE id=?1",
        params![old.id, account_id],
    )?;
    transport::bind_source(
        tx,
        account_id,
        &hash,
        None,
        Some(&format!("account:{account_id}")),
    )?;
    followers::rebuild(tx, account_id)?;
    transport::mark_account(tx, account_id)?;
    import_record(tx, &old.id)
}

pub(super) fn revoke(
    tx: &Transaction<'_>,
    import_id: &str,
    publication_id: Option<&str>,
) -> Result<()> {
    let Some(publication_id) = publication_id else {
        let old = import_record(tx, import_id)?;
        if old.report_type == "wechat_fans"
            && old.status == "matched"
            && let Some(account_id) = old.account_id
        {
            transport::require_follower_history(tx, &account_id)?;
            let hash: String = tx.query_row(
                "SELECT file_sha256 FROM analytics_imports WHERE id=?1",
                [import_id],
                |row| row.get(0),
            )?;
            transport::bind_source(
                tx,
                &account_id,
                &hash,
                Some(&format!("account:{account_id}")),
                None,
            )?;
            tx.execute(
                "UPDATE analytics_imports SET status='revoked' WHERE id=?1",
                [import_id],
            )?;
            followers::rebuild(tx, &account_id)?;
            return transport::mark_account(tx, &account_id);
        }
        return Err(AppError::new(
            "ANALYTICS_BINDING_CHANGED",
            "报表关联已变化，请刷新后重试",
        ));
    };
    transport::require_history(tx, publication_id)?;
    let source:Option<(String,String)>=tx.query_row("SELECT account_id,file_sha256 FROM analytics_imports WHERE id=?1 AND publication_id=?2",
        params![import_id,publication_id],|row|Ok((row.get(0)?,row.get(1)?))).optional()?;
    if tx.execute("UPDATE analytics_imports SET publication_id=NULL,status='revoked' WHERE id=?1 AND publication_id=?2",
        params![import_id, publication_id])? == 0
    {
        return Err(AppError::new("ANALYTICS_BINDING_CHANGED", "报表关联已变化，请刷新后重试"));
    }
    let (account, hash) = source.ok_or_else(|| AppError::invalid("报表关联已变化"))?;
    transport::bind_source(tx, &account, &hash, Some(publication_id), None)?;
    facts::rebuild(tx, publication_id)?;
    transport::mark_publications(tx, &[publication_id])
}

pub(super) fn reparse(
    tx: &Transaction<'_>,
    import_id: &str,
    file: &PreparedImport,
) -> Result<ImportRecord> {
    if tx.execute("UPDATE analytics_imports SET normalized_payload=?3,parser_version=?4,input_revision=input_revision+1
        WHERE id=?1 AND file_sha256=?2 AND report_type=?5",
        params![import_id, file.hash, file.payload, PARSER_VERSION, file.report_type])? == 0
    {
        return Err(AppError::invalid("所选文件与该导入记录的原报表不一致"));
    }
    rebuild_import(tx, import_id)
}

pub(super) fn rebuild_import(tx: &Transaction<'_>, import_id: &str) -> Result<ImportRecord> {
    let import = import_record(tx, import_id)?;
    if let Some(publication_id) = &import.publication_id {
        transport::require_history(tx, publication_id)?;
        facts::rebuild(tx, publication_id)?;
        transport::mark_publications(tx, &[publication_id])?;
    } else if import.report_type == "wechat_fans"
        && import.status == "matched"
        && let Some(account_id) = &import.account_id
    {
        transport::require_follower_history(tx, account_id)?;
        followers::rebuild(tx, account_id)?;
        transport::mark_account(tx, account_id)?;
    }
    Ok(import)
}

pub(super) fn encode(value: &(impl Serialize + ?Sized)) -> Result<String> {
    serde_json::to_string(value)
        .map_err(|error| AppError::new("ANALYTICS_DATA", format!("无法保存报表数据：{error}")))
}

pub(super) fn decode<T: serde::de::DeserializeOwned>(payload: &str) -> Result<T> {
    serde_json::from_str(payload)
        .map_err(|error| AppError::new("ANALYTICS_DATA", format!("无法读取报表数据：{error}")))
}
