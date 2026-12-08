use super::{
    importer::{Metrics, Report, Section, Value},
    repository::{self, ImportRecord, Publication, decode},
};
use crate::db::{AppError, Result, now};
use chrono::{Days, NaiveDate};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Point {
    pub date: String,
    pub source: String,
    pub metrics: Metrics,
    pub pending: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ArticleDetail {
    pub publication: Publication,
    pub imports: Vec<ImportRecord>,
    pub report: Option<Report>,
    pub daily: Vec<Point>,
    pub benchmark: Option<Benchmark>,
    pub pending_metrics: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Benchmark {
    pub samples: usize,
    pub current: Option<i64>,
    pub median: Option<f64>,
}

pub(super) fn article_detail(
    conn: &Connection,
    publication_id: &str,
    import_id: Option<&str>,
    full: bool,
) -> Result<ArticleDetail> {
    let publication = repository::publication(conn, publication_id)?;
    let imports = repository::publication_imports(conn, publication_id)?;
    let selected = match import_id {
        Some(id) => Some(
            imports
                .iter()
                .find(|item| item.id == id)
                .ok_or_else(|| AppError::invalid("报表不属于当前发布记录"))?,
        ),
        None => imports.first(),
    };
    let mut report = selected
        .map(|item| repository::report(conn, &item.id))
        .transpose()?;
    if report.is_none() && import_id.is_none() {
        report = synchronized_summary(conn, &publication, full)?;
    }
    let mut pending_metrics = Vec::new();
    if let Some(report) = &mut report {
        report.daily.data.clear();
        if import_id.is_none() {
            for (kind, block) in [
                ("summary", Some(&mut report.summary)),
                ("conversion", report.conversion.as_mut()),
            ] {
                if let Some(block) = block
                    && let Some(period) = block.period
                    && let Some((metrics, pending)) =
                        effective_block(conn, publication_id, kind, period, "", "")?
                {
                    block.data = metrics;
                    pending_metrics.extend(pending);
                }
            }
            if full {
                for (section, block) in &mut report.audiences {
                    let Some(period) = block.period else { continue };
                    let dimension = match section {
                        Section::Gender => "gender",
                        Section::Age => "age",
                        Section::Region => "region",
                        _ => continue,
                    };
                    let mut stmt = conn.prepare("SELECT bucket,metrics,pending_metrics FROM analytics_article_facts
                        WHERE publication_id=?1 AND kind='audience' AND period_start=?2 AND period_end=?3 AND dimension=?4")?;
                    let rows = stmt.query_map(
                        params![publication_id, period.start, period.end, dimension],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, String>(2)?,
                            ))
                        },
                    )?;
                    for row in rows {
                        let (bucket, metrics, pending) = row?;
                        block.data.insert(bucket, decode(&metrics)?);
                        if !decode::<Vec<String>>(&pending)?.is_empty() {
                            pending_metrics.push(dimension.into());
                        }
                    }
                }
            }
        }
        if !full {
            report.audiences.clear();
        }
    }
    let mut stmt = conn.prepare(
        "SELECT period_end,dimension,metrics,pending_metrics FROM analytics_article_facts
         WHERE publication_id=?1 AND kind='daily' AND (?2 OR period_end >= date((
           SELECT MAX(period_end) FROM analytics_article_facts WHERE publication_id=?1 AND kind='daily'
         ), '-89 days')) ORDER BY period_end,dimension",
    )?;
    let rows = stmt.query_map(params![publication_id, full], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    let mut daily = Vec::new();
    for row in rows {
        let (date, source, metrics, pending) = row?;
        daily.push(Point {
            date,
            source,
            metrics: decode(&metrics)?,
            pending: decode(&pending)?,
        });
    }
    let benchmark = if report.is_some() {
        benchmark(conn, &publication)?
    } else {
        None
    };
    pending_metrics.sort();
    pending_metrics.dedup();
    Ok(ArticleDetail {
        publication,
        imports,
        report,
        daily,
        benchmark,
        pending_metrics,
    })
}

fn effective_block(
    conn: &Connection,
    publication: &str,
    kind: &str,
    period: super::importer::Period,
    dimension: &str,
    bucket: &str,
) -> Result<Option<(Metrics, Vec<String>)>> {
    let row = conn.query_row("SELECT metrics,pending_metrics FROM analytics_article_facts
        WHERE publication_id=?1 AND kind=?2 AND period_start=?3 AND period_end=?4 AND dimension=?5 AND bucket=?6",
        params![publication,kind,period.start,period.end,dimension,bucket],
        |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?))).optional()?;
    row.map(|(metrics, pending)| Ok((decode(&metrics)?, decode(&pending)?)))
        .transpose()
}

fn synchronized_summary(
    conn: &Connection,
    publication: &Publication,
    full: bool,
) -> Result<Option<Report>> {
    let period: Option<(NaiveDate, NaiveDate)> = conn
        .query_row(
            "SELECT period_start,period_end FROM analytics_article_facts
        WHERE publication_id=?1 AND kind='summary' ORDER BY period_end DESC,period_start LIMIT 1",
            [&publication.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((start, end)) = period else {
        return Ok(None);
    };
    let period = super::importer::Period { start, end };
    let summary = effective_block(conn, &publication.id, "summary", period, "", "")?
        .map(|(data, _)| super::importer::Block {
            period: Some(period),
            data,
        })
        .ok_or_else(|| AppError::invalid("缺少报表数据概况"))?;
    let conversion = conn
        .query_row(
            "SELECT period_start,period_end,metrics FROM analytics_article_facts
            WHERE publication_id=?1 AND kind='conversion' ORDER BY period_end DESC,period_start LIMIT 1",
            [&publication.id],
            |row| Ok((super::importer::Period { start: row.get(0)?, end: row.get(1)? }, row.get::<_, String>(2)?)),
        )
        .optional()?
        .map(|(period, payload)| decode(&payload).map(|data| super::importer::Block { period: Some(period), data }))
        .transpose()?;
    let bounds:(Option<NaiveDate>,Option<NaiveDate>)=conn.query_row(
        "SELECT MIN(period_end),MAX(period_end) FROM analytics_article_facts WHERE publication_id=?1 AND kind='daily' AND dimension=''",
        [&publication.id],|row|Ok((row.get(0)?,row.get(1)?)))?;
    let mut audiences = BTreeMap::new();
    if full {
        let mut stmt = conn.prepare(
            "SELECT period_start,period_end FROM analytics_article_facts
            WHERE publication_id=?1 AND kind='audience' AND dimension=?2
            ORDER BY period_end DESC,period_start LIMIT 1",
        )?;
        for (section, dimension) in [
            (Section::Gender, "gender"),
            (Section::Age, "age"),
            (Section::Region, "region"),
        ] {
            let period = stmt
                .query_row(params![publication.id, dimension], |row| {
                    Ok(super::importer::Period {
                        start: row.get(0)?,
                        end: row.get(1)?,
                    })
                })
                .optional()?;
            if let Some(period) = period {
                audiences.insert(
                    section,
                    super::importer::Block {
                        period: Some(period),
                        data: BTreeMap::new(),
                    },
                );
            }
        }
    }
    Ok(Some(Report {
        title: publication.published_title.clone(),
        template: "synced".into(),
        summary,
        conversion,
        daily: super::importer::Block {
            period: bounds
                .0
                .zip(bounds.1)
                .map(|(start, end)| super::importer::Period { start, end }),
            data: Vec::new(),
        },
        audiences,
    }))
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Filters {
    pub account_id: String,
    pub published_from: Option<NaiveDate>,
    pub published_to: Option<NaiveDate>,
    pub category_id: Option<String>,
    pub tag_id: Option<String>,
    pub window: u8,
}

impl Filters {
    fn validate(&self) -> Result<()> {
        if !matches!(self.window, 1 | 3 | 7 | 14 | 29) {
            return Err(AppError::invalid("观察窗口无效"));
        }
        if self
            .published_from
            .zip(self.published_to)
            .is_some_and(|(from, to)| from > to)
        {
            return Err(AppError::invalid("发布日期范围无效"));
        }
        Ok(())
    }
}

const COHORT: &str = "
    SELECT a.id,a.entry_id,a.published_title,a.published_on,e.category_id,
        COALESCE(e.title,a.published_title) AS title,
        date(a.published_on,printf('+%d days',?6)) AS window_end
    FROM analytics_publications a LEFT JOIN entries e ON a.entry_id=e.id
    WHERE a.account_id=?1
      AND (?2 IS NULL OR a.published_on>=?2) AND (?3 IS NULL OR a.published_on<=?3)
      AND (?4 IS NULL OR e.category_id=?4)
      AND (?5 IS NULL OR EXISTS(SELECT 1 FROM entry_tags et WHERE et.entry_id=e.id AND et.tag_id=?5))";

const OBSERVATIONS: &str = "
    SELECT c.*, r.publication_id IS NOT NULL OR EXISTS(
        SELECT 1 FROM analytics_imports i WHERE i.publication_id=c.id AND i.status='matched'
    ) AS imported,
    CASE WHEN c.window_end < date('now','+8 hours') AND NOT EXISTS(SELECT 1 FROM json_each(r.pending_metrics) WHERE value='read_users')
         THEN r.metrics ->> '$.read_users' END AS read_users,
    CASE WHEN c.window_end < date('now','+8 hours') AND NOT EXISTS(SELECT 1 FROM json_each(r.pending_metrics) WHERE value='share_users')
         THEN r.metrics ->> '$.share_users' END AS share_users,
    CASE WHEN c.window_end < date('now','+8 hours') AND NOT EXISTS(SELECT 1 FROM json_each(r.pending_metrics) WHERE value='favorite_users')
         THEN r.metrics ->> '$.favorite_users' END AS favorite_users,
    CASE WHEN c.window_end < date('now','+8 hours') AND NOT EXISTS(SELECT 1 FROM json_each(r.pending_metrics) WHERE value='follow_users')
         THEN r.metrics ->> '$.follow_users' END AS follow_users,
    CASE WHEN c.window_end < date('now','+8 hours') AND NOT EXISTS(SELECT 1 FROM json_each(v.pending_metrics) WHERE value='message_read_users')
          AND NOT EXISTS(SELECT 1 FROM json_each(v.pending_metrics) WHERE value='delivered_users')
         THEN 1.0*(v.metrics ->> '$.message_read_users')/NULLIF(v.metrics ->> '$.delivered_users',0) END AS message_read_rate,
    v.metrics ->> '$.message_read_users' AS message_read_users,
    v.metrics ->> '$.delivered_users' AS delivered_users,
    CASE WHEN c.window_end < date('now','+8 hours') AND NOT EXISTS(SELECT 1 FROM json_each(r.pending_metrics) WHERE value='read_count')
         THEN COALESCE(r.metrics ->> '$.read_count',
         (SELECT CASE WHEN COUNT(*)=?6+1 THEN SUM(f.comparable_read_count) END
          FROM analytics_daily_reading f WHERE f.publication_id=c.id
            AND f.dimension='' AND f.period_end BETWEEN c.published_on AND c.window_end
            AND f.comparable_read_count IS NOT NULL)) END AS read_count
    FROM cohort c
    LEFT JOIN analytics_article_facts r INDEXED BY sqlite_autoindex_analytics_article_facts_1
        ON r.publication_id=c.id AND r.kind='summary' AND r.period_end=c.window_end
        AND r.period_start=c.published_on AND r.dimension='' AND r.bucket=''
    LEFT JOIN analytics_article_facts v INDEXED BY sqlite_autoindex_analytics_article_facts_1
        ON v.publication_id=c.id AND v.kind='conversion' AND v.period_end=c.window_end
        AND v.period_start=c.published_on AND v.dimension='' AND v.bucket=''";

fn observation_sql(select: &str) -> String {
    format!("WITH cohort AS ({COHORT}), observations AS ({OBSERVATIONS}) {select}")
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Sort {
    Published,
    ReadUsers,
    ReadCount,
    ShareUsers,
    FavoriteUsers,
    FollowUsers,
    MessageReadRate,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Article {
    pub id: String,
    pub entry_id: Option<String>,
    pub title: String,
    pub published_on: Option<String>,
    pub window_end: Option<String>,
    pub imported: bool,
    pub read_users: Option<i64>,
    pub read_count: Option<i64>,
    pub share_users: Option<i64>,
    pub favorite_users: Option<i64>,
    pub follow_users: Option<i64>,
    pub message_read_rate: Option<f64>,
}

fn article_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Article> {
    Ok(Article {
        id: row.get(0)?,
        entry_id: row.get(1)?,
        title: row.get(2)?,
        published_on: row.get(3)?,
        window_end: row.get(4)?,
        imported: row.get(5)?,
        read_users: row.get(6)?,
        read_count: row.get(7)?,
        share_users: row.get(8)?,
        favorite_users: row.get(9)?,
        follow_users: row.get(10)?,
        message_read_rate: row.get(11)?,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublishedArticle {
    entry_id: String,
    title: String,
    published_on: Option<NaiveDate>,
    publication_id: Option<String>,
    has_report: bool,
    imported_windows: Vec<u64>,
    preview: crate::content::EntryPreview,
}

pub(super) struct PublishedArticleRow {
    entry_id: String,
    title: String,
    published_on: Option<NaiveDate>,
    publication_id: Option<String>,
    has_report: bool,
    imported_windows: Vec<u64>,
    summary: String,
    cover: Option<String>,
    markdown: String,
    tags: Vec<String>,
}

impl PublishedArticleRow {
    pub(super) fn into_article(self) -> PublishedArticle {
        PublishedArticle {
            entry_id: self.entry_id,
            title: self.title,
            published_on: self.published_on,
            publication_id: self.publication_id,
            has_report: self.has_report,
            imported_windows: self.imported_windows,
            preview: crate::content::entry_preview(
                &self.summary,
                self.cover,
                &self.markdown,
                self.tags,
            ),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub(crate) struct ImportFilter {
    pub window: u32,
    pub imported: bool,
}

pub(super) fn published_articles_sql() -> String {
    let imported = |window: &str| {
        format!("p.published_on=date(e.published_at/1000,'unixepoch','+8 hours') AND (
           EXISTS(SELECT 1 FROM analytics_article_facts f WHERE f.publication_id=p.id AND f.kind='summary'
             AND f.period_start=p.published_on AND f.period_end=date(p.published_on,'+'||{window}||' days')
             AND f.dimension='' AND f.bucket=''
             AND EXISTS(SELECT 1 FROM json_each(f.metrics) WHERE type IN ('integer','real')))
           OR (SELECT COUNT(*) FROM analytics_article_facts d WHERE d.publication_id=p.id AND d.kind='daily' AND d.dimension='' AND d.bucket=''
             AND d.period_end BETWEEN p.published_on AND date(p.published_on,'+'||{window}||' days')
             AND json_type(d.metrics,'$.read_users') IN ('integer','real'))={window}+1)")
    };
    // Keep report projection behind the bounded page instead of SQLite's sorting candidates.
    format!("WITH page AS MATERIALIZED (SELECT e.id AS entry_id,p.id AS publication_id
        FROM analytics_accounts a JOIN wechat_author_entries authors ON authors.author=a.name
        JOIN entries e ON e.id=authors.entry_id
        LEFT JOIN analytics_publications p ON p.id=(SELECT item.id FROM analytics_publications item
            WHERE item.account_id=a.id AND item.entry_id=e.id
            ORDER BY COALESCE(item.published_on=date(e.published_at/1000,'unixepoch','+8 hours'),0) DESC,
                item.published_on DESC,item.id LIMIT 1)
        WHERE a.id=?1 AND (p.id IS NOT NULL OR NOT EXISTS(
            SELECT 1 FROM analytics_accounts other WHERE other.name=a.name AND other.id<>a.id))
          AND (?3 IS NULL OR (e.published_at IS NOT NULL AND ({filtered})=?4))
        ORDER BY e.published_at DESC,e.id LIMIT 50 OFFSET ?2)
        SELECT e.id,e.title,e.published_at,p.id,
        EXISTS(SELECT 1 FROM analytics_imports i WHERE i.publication_id=p.id AND i.status='matched')
          OR EXISTS(SELECT 1 FROM analytics_article_facts f WHERE f.publication_id=p.id),
        e.summary,e.cover_asset_id,e.content_md,
        (SELECT json_group_array(days) FROM (SELECT 1 AS days UNION ALL SELECT 7 UNION ALL SELECT 29) windows
         WHERE {markers})
        FROM page JOIN entries e ON e.id=page.entry_id
        LEFT JOIN analytics_publications p ON p.id=page.publication_id
        ORDER BY e.published_at DESC,e.id", markers=imported("days"), filtered=imported("?3"))
}

pub(super) fn published_articles(
    conn: &Connection,
    account_id: &str,
    offset: u32,
    filter: Option<ImportFilter>,
) -> Result<Vec<PublishedArticleRow>> {
    if filter.is_some_and(|filter| !matches!(filter.window, 1 | 7 | 29)) {
        return Err(AppError::invalid("采集周期无效"));
    }
    let mut tag_names = conn.prepare(crate::content::ENTRY_TAG_NAMES)?;
    let mut stmt = conn.prepare(&published_articles_sql())?;
    Ok(stmt
        .query_map(
            params![
                account_id,
                offset,
                filter.map(|value| value.window),
                filter.map(|value| value.imported)
            ],
            |row| {
                let summary: String = row.get(5)?;
                let cover: Option<String> = row.get(6)?;
                let markdown = if summary.trim().is_empty() || cover.is_none() {
                    row.get(7)?
                } else {
                    String::new()
                };
                let tags = tag_names
                    .query_map([row.get::<_, String>(0)?], |row| row.get(0))?
                    .collect::<rusqlite::Result<_>>()?;
                Ok(PublishedArticleRow {
                    entry_id: row.get(0)?,
                    title: row.get(1)?,
                    published_on: row
                        .get::<_, Option<i64>>(2)?
                        .and_then(repository::beijing_date),
                    publication_id: row.get(3)?,
                    has_report: row.get(4)?,
                    imported_windows: decode(&row.get::<_, String>(8)?).map_err(|error| {
                        rusqlite::Error::FromSqlConversionFailure(
                            8,
                            rusqlite::types::Type::Text,
                            Box::new(error),
                        )
                    })?,
                    summary,
                    cover,
                    markdown,
                    tags,
                })
            },
        )?
        .collect::<rusqlite::Result<_>>()?)
}

const ARTICLE_COLUMNS: &str =
    "id,entry_id,title,published_on,window_end,imported,read_users,read_count,
    share_users,favorite_users,follow_users,message_read_rate";

pub(super) fn articles(
    conn: &Connection,
    filter: &Filters,
    sort: Sort,
    offset: u32,
) -> Result<Vec<Article>> {
    filter.validate()?;
    let order = match sort {
        Sort::Published => "published_on",
        Sort::ReadUsers => "read_users",
        Sort::ReadCount => "read_count",
        Sort::ShareUsers => "share_users",
        Sort::FavoriteUsers => "favorite_users",
        Sort::FollowUsers => "follow_users",
        Sort::MessageReadRate => "message_read_rate",
    };
    let mut stmt = conn.prepare(&observation_sql(
        &format!("SELECT {ARTICLE_COLUMNS} FROM observations ORDER BY {order} DESC,published_on DESC,id LIMIT 50 OFFSET ?7"),
    ))?;
    Ok(stmt
        .query_map(
            params![
                filter.account_id,
                filter.published_from,
                filter.published_to,
                filter.category_id,
                filter.tag_id,
                filter.window,
                offset
            ],
            article_row,
        )?
        .collect::<rusqlite::Result<_>>()?)
}

pub(super) fn compare(conn: &Connection, filter: &Filters, ids: &[String]) -> Result<Vec<Article>> {
    filter.validate()?;
    if !(2..=10).contains(&ids.len()) {
        return Err(AppError::invalid("请选择 2–10 篇文章"));
    }
    let sql = observation_sql(&format!(
        "SELECT {ARTICLE_COLUMNS} FROM observations
        WHERE id IN(SELECT value FROM json_each(?7)) ORDER BY published_on DESC,id"
    ));
    let mut stmt = conn.prepare(&sql)?;
    Ok(stmt
        .query_map(
            params![
                filter.account_id,
                filter.published_from,
                filter.published_to,
                filter.category_id,
                filter.tag_id,
                filter.window,
                repository::encode(&ids)?
            ],
            article_row,
        )?
        .collect::<rusqlite::Result<_>>()?)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Coverage {
    publications: i64,
    imported: i64,
    mature: i64,
    unknown_date: i64,
    comparable_read_users: i64,
    comparable_read_count: i64,
    read_users_median: Option<f64>,
    message_read_rate: Option<f64>,
    follows_per_thousand: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TrendPoint {
    pub date: String,
    pub source: String,
    pub read_users_sum: Option<i64>,
    pub read_count_sum: Option<i64>,
    pub publications: i64,
    pub disputed: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Overview {
    coverage: Coverage,
    trends: Vec<TrendPoint>,
    publish_counts: Vec<(String, i64)>,
    sources: Vec<String>,
}

pub(super) fn overview(
    conn: &Connection,
    filter: &Filters,
    from: NaiveDate,
    to: NaiveDate,
    source: &str,
) -> Result<Overview> {
    filter.validate()?;
    if from > to || (to - from).num_days() > 365 {
        return Err(AppError::invalid("自然日趋势可查询连续 366 天"));
    }
    let today = repository::beijing_date(now());
    let mut stmt = conn.prepare(&observation_sql(
        "SELECT COUNT(*),COUNT(*) FILTER(WHERE imported),COUNT(*) FILTER(WHERE window_end < ?7),
         COUNT(*) FILTER(WHERE published_on IS NULL),
         COUNT(read_users) FILTER(WHERE window_end < ?7),COUNT(read_count) FILTER(WHERE window_end < ?7),
         1.0*SUM(message_read_users) FILTER(WHERE message_read_rate IS NOT NULL)
            /NULLIF(SUM(delivered_users) FILTER(WHERE message_read_rate IS NOT NULL),0),
         1000.0*SUM(follow_users) FILTER(WHERE read_users>0 AND follow_users IS NOT NULL)
            /NULLIF(SUM(read_users) FILTER(WHERE read_users>0 AND follow_users IS NOT NULL),0)
         FROM observations",
    ))?;
    let mut coverage = stmt.query_row(
        params![
            filter.account_id,
            filter.published_from,
            filter.published_to,
            filter.category_id,
            filter.tag_id,
            filter.window,
            today
        ],
        |row| {
            Ok(Coverage {
                publications: row.get(0)?,
                imported: row.get(1)?,
                mature: row.get(2)?,
                unknown_date: row.get(3)?,
                comparable_read_users: row.get(4)?,
                comparable_read_count: row.get(5)?,
                read_users_median: None,
                message_read_rate: row.get(6)?,
                follows_per_thousand: row.get(7)?,
            })
        },
    )?;
    if coverage.comparable_read_users > 0 {
        coverage.read_users_median = conn.query_row(&observation_sql(
            "SELECT AVG(read_users) FROM (SELECT read_users FROM observations WHERE window_end < ?7 AND read_users IS NOT NULL
               ORDER BY read_users LIMIT 2-?8%2 OFFSET (?8-1)/2)"),
            params![filter.account_id, filter.published_from, filter.published_to,
                filter.category_id, filter.tag_id, filter.window, today, coverage.comparable_read_users],
            |row| row.get(0),
        )?;
    }
    // The natural-day series is independent of the publication date and observation window.
    let mut stmt = conn.prepare(
        "SELECT f.period_end,?6,SUM(f.comparable_read_users),SUM(f.comparable_read_count),
         COUNT(*),SUM(f.has_dispute) FROM analytics_publications p
         CROSS JOIN analytics_daily_reading f ON f.publication_id=p.id
         WHERE p.account_id=?1 AND f.period_end BETWEEN ?2 AND ?3 AND f.dimension=?6
           AND (?4 IS NULL OR EXISTS(SELECT 1 FROM entries e WHERE e.id=p.entry_id AND e.category_id=?4))
           AND (?5 IS NULL OR EXISTS(SELECT 1 FROM entry_tags et WHERE et.entry_id=p.entry_id AND et.tag_id=?5))
         GROUP BY f.period_end ORDER BY f.period_end",
    )?;
    let trends = stmt
        .query_map(
            params![
                filter.account_id,
                from,
                to,
                filter.category_id,
                filter.tag_id,
                source
            ],
            |row| {
                Ok(TrendPoint {
                    date: row.get(0)?,
                    source: row.get(1)?,
                    read_users_sum: row.get(2)?,
                    read_count_sum: row.get(3)?,
                    publications: row.get(4)?,
                    disputed: row.get(5)?,
                })
            },
        )?
        .collect::<rusqlite::Result<_>>()?;
    let mut publish = conn.prepare("SELECT p.published_on,COUNT(*) FROM analytics_publications p
        LEFT JOIN entries e ON e.id=p.entry_id WHERE p.account_id=?1 AND p.published_on BETWEEN ?2 AND ?3
          AND (?4 IS NULL OR e.category_id=?4)
          AND (?5 IS NULL OR EXISTS(SELECT 1 FROM entry_tags et WHERE et.entry_id=e.id AND et.tag_id=?5))
        GROUP BY p.published_on ORDER BY p.published_on")?;
    let publish_counts = publish
        .query_map(
            params![
                filter.account_id,
                from,
                to,
                filter.category_id,
                filter.tag_id
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?
        .collect::<rusqlite::Result<_>>()?;
    let mut channels=conn.prepare("WITH RECURSIVE dimensions(name) AS (
        SELECT MIN(dimension) FROM analytics_daily_reading INDEXED BY analytics_daily_dimensions
        UNION ALL
        SELECT (SELECT MIN(dimension) FROM analytics_daily_reading INDEXED BY analytics_daily_dimensions
                WHERE dimension>dimensions.name) FROM dimensions WHERE name IS NOT NULL
        ) SELECT d.name FROM dimensions d WHERE d.name IS NOT NULL AND EXISTS(
          SELECT 1 FROM analytics_publications p LEFT JOIN entries e ON e.id=p.entry_id
          WHERE p.account_id=?1 AND (?4 IS NULL OR e.category_id=?4)
             AND (?5 IS NULL OR EXISTS(SELECT 1 FROM entry_tags et WHERE et.entry_id=e.id AND et.tag_id=?5))
             AND EXISTS(SELECT 1 FROM analytics_daily_reading f
                 WHERE f.dimension=d.name AND f.publication_id=p.id AND f.period_end BETWEEN ?2 AND ?3)
        ) ORDER BY d.name")?;
    let sources = channels
        .query_map(
            params![
                filter.account_id,
                from,
                to,
                filter.category_id,
                filter.tag_id
            ],
            |row| row.get(0),
        )?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Overview {
        coverage,
        trends,
        publish_counts,
        sources,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Topic {
    pub category_id: Option<String>,
    pub name: String,
    pub samples: usize,
    pub median_read_users: Option<f64>,
}

fn median(values: &mut [i64]) -> Option<f64> {
    if values.is_empty() {
        return None;
    }
    values.sort_unstable();
    Some((values[(values.len() - 1) / 2] as f64 + values[values.len() / 2] as f64) / 2.0)
}

fn benchmark(conn: &Connection, publication: &Publication) -> Result<Option<Benchmark>> {
    let (Some(entry_id), Some(date)) = (&publication.entry_id, &publication.published_on) else {
        return Ok(None);
    };
    let category: Option<String> = conn.query_row(
        "SELECT category_id FROM entries WHERE id=?1",
        [entry_id],
        |row| row.get(0),
    )?;
    let select = observation_sql(
        "SELECT id,read_users FROM observations
        WHERE id=?7 OR (category_id IS ?4 AND published_on<?8 AND read_users IS NOT NULL)",
    );
    let mut stmt = conn.prepare(&select)?;
    let rows = stmt.query_map(
        params![
            publication.account_id,
            Option::<String>::None,
            date,
            category,
            Option::<String>::None,
            7,
            publication.id,
            date
        ],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?)),
    )?;
    let mut current = None;
    let mut history = Vec::new();
    for row in rows {
        let (id, value) = row?;
        if id == publication.id {
            current = value;
        } else if let Some(value) = value {
            history.push(value);
        }
    }
    Ok(Some(Benchmark {
        samples: history.len(),
        current,
        median: if history.len() >= 5 {
            median(&mut history)
        } else {
            None
        },
    }))
}

pub(super) fn topics(conn: &Connection, filter: &Filters) -> Result<Vec<Topic>> {
    filter.validate()?;
    let mut stmt = conn.prepare(&observation_sql(
        "SELECT o.category_id,COALESCE(c.name,'未分类'),o.read_users FROM observations o
        LEFT JOIN categories c ON c.id=o.category_id WHERE o.window_end < ?7 AND o.read_users IS NOT NULL",
    ))?;
    let rows = stmt.query_map(
        params![
            filter.account_id,
            filter.published_from,
            filter.published_to,
            filter.category_id,
            filter.tag_id,
            filter.window,
            repository::beijing_date(now())
        ],
        |row| {
            Ok((
                (row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?),
                row.get::<_, i64>(2)?,
            ))
        },
    )?;
    let mut groups: BTreeMap<_, Vec<_>> = BTreeMap::new();
    for row in rows {
        let (category, value) = row?;
        groups.entry(category).or_default().push(value);
    }
    Ok(groups
        .into_iter()
        .map(|((category_id, name), mut values)| Topic {
            category_id,
            name,
            samples: values.len(),
            median_read_users: median(&mut values),
        })
        .collect())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CollectionTask {
    window: u64,
    target_day: String,
    status: &'static str,
    trend_covered: bool,
    snapshot_covered: bool,
}

pub(super) fn collection_tasks(
    conn: &Connection,
    publication_id: &str,
    mode: &str,
) -> Result<Vec<CollectionTask>> {
    let windows: &[u64] = match mode {
        "standard" => &[1, 7, 29],
        "light" => &[7, 29],
        "detailed" => &[1, 3, 7, 14, 29],
        _ => return Err(AppError::invalid("采集模式无效")),
    };
    let publication = repository::publication(conn, publication_id)?;
    let Some(start) = publication
        .published_on
        .as_deref()
        .map(|value| {
            value
                .parse::<NaiveDate>()
                .map_err(|_| AppError::invalid("发布日期无效"))
        })
        .transpose()?
    else {
        return Ok(Vec::new());
    };
    let today = repository::beijing_date(now()).ok_or_else(|| AppError::invalid("系统日期无效"))?;
    let mut tasks = Vec::new();
    for &window in windows {
        let end = start
            .checked_add_days(Days::new(window))
            .ok_or_else(|| AppError::invalid("发布日期无效"))?;
        let (days, conflicted): (i64, i64) = conn.query_row(
            "SELECT COUNT(*) FILTER(WHERE (metrics->>'$.read_users') IS NOT NULL AND NOT EXISTS(
                SELECT 1 FROM json_each(pending_metrics) WHERE value='read_users')),
             COUNT(*) FILTER(WHERE EXISTS(SELECT 1 FROM json_each(pending_metrics) WHERE value='read_users'))
             FROM analytics_article_facts WHERE publication_id=?1 AND kind='daily' AND dimension='' AND period_end BETWEEN ?2 AND ?3",
            params![publication_id, start, end], |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let snapshot: Option<(String, String)> = conn.query_row(
            "SELECT metrics,pending_metrics FROM analytics_article_facts WHERE publication_id=?1
            AND kind='summary' AND period_start=?2 AND period_end=?3 AND dimension='' AND bucket=''",
            params![publication_id, start, end], |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?;
        let (snapshot_covered, snapshot_conflict) = if let Some((metrics, pending)) = snapshot {
            let metrics = decode::<Metrics>(&metrics)?;
            let pending = decode::<Vec<String>>(&pending)?;
            let required = [
                "read_users",
                "favorite_users",
                "follow_users",
                "completion_rate",
            ];
            let conflict = required
                .iter()
                .any(|field| pending.iter().any(|pending| field == pending));
            (
                required.iter().all(|field| {
                    matches!(
                        metrics.get(*field),
                        Some(Some(Value::Integer(_) | Value::Decimal(_)))
                    )
                }) && !conflict,
                conflict,
            )
        } else {
            (false, false)
        };
        let trend_covered = days == window as i64 + 1;
        let status = if end >= today {
            "scheduled"
        } else if conflicted > 0 || snapshot_conflict {
            "pending_confirmation"
        } else if trend_covered && snapshot_covered {
            "complete"
        } else if end.succ_opt().is_some_and(|next| next < today) {
            "overdue"
        } else {
            "due"
        };
        tasks.push(CollectionTask {
            window,
            target_day: end.to_string(),
            status,
            trend_covered,
            snapshot_covered,
        });
    }
    Ok(tasks)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AccountDay {
    date: String,
    followers_total: Option<i64>,
    new_followers: Option<i64>,
    unfollows: Option<i64>,
    net_followers: Option<i64>,
    source: String,
    manual_total: Option<i64>,
    pending: Vec<String>,
}

pub(super) fn recent_account_trends(
    conn: &Connection,
    account_id: &str,
) -> Result<Vec<AccountDay>> {
    let last: Option<NaiveDate> = conn.query_row(
        "SELECT stat_date FROM analytics_account_daily WHERE account_id=?1 ORDER BY stat_date DESC LIMIT 1",
        [account_id], |row| row.get(0),
    ).optional()?;
    let Some(last) = last else {
        return Ok(Vec::new());
    };
    let first = last
        .checked_sub_days(Days::new(30))
        .unwrap_or(NaiveDate::MIN);
    account_trends(conn, account_id, first, last)
}

pub(super) fn account_trends(
    conn: &Connection,
    account_id: &str,
    from: NaiveDate,
    to: NaiveDate,
) -> Result<Vec<AccountDay>> {
    if from > to || (to - from).num_days() > 365 {
        return Err(AppError::invalid("自然日趋势可查询连续 366 天"));
    }
    let mut stmt = conn.prepare("SELECT d.stat_date,d.followers_total,d.new_followers,d.unfollows,d.net_followers,d.source,m.total,d.pending_metrics
        FROM analytics_account_daily d LEFT JOIN analytics_manual_followers m ON m.account_id=d.account_id AND m.stat_date=d.stat_date
        WHERE d.account_id=?1 AND d.stat_date BETWEEN ?2 AND ?3 ORDER BY d.stat_date")?;
    let rows = stmt.query_map(params![account_id, from, to], |row| {
        Ok((
            AccountDay {
                date: row.get(0)?,
                followers_total: row.get(1)?,
                new_followers: row.get(2)?,
                unfollows: row.get(3)?,
                net_followers: row.get(4)?,
                source: row.get(5)?,
                manual_total: row.get(6)?,
                pending: Vec::new(),
            },
            row.get::<_, String>(7)?,
        ))
    })?;
    let mut days = Vec::new();
    for row in rows {
        let (mut day, pending) = row?;
        day.pending = decode(&pending)?;
        days.push(day);
    }
    Ok(days)
}
