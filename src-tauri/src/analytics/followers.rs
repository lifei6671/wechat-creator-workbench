use super::{
    facts::{self, Candidate, Decision, Source},
    importer::{self, Period, Value},
    repository::{self, decode, encode},
};
use crate::db::{AppError, Result, now};
use chrono::NaiveDate;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use scraper::{Html, Selector};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const TOTAL: &str = "followers_total";
const GROWTH: &str = "follower_growth";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Report {
    pub title: String,
    pub template: String,
    pub daily: Rows,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Rows {
    pub period: Period,
    pub data: Vec<Day>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Day {
    pub date: NaiveDate,
    pub followers_total: Option<i64>,
    pub new_followers: Option<i64>,
    pub unfollows: Option<i64>,
    pub net_followers: Option<i64>,
}

fn invalid(message: impl Into<String>) -> AppError {
    AppError::new("ANALYTICS_REPORT", message)
}

fn date(value: &str) -> Result<NaiveDate> {
    value
        .parse()
        .map_err(|_| invalid(format!("粉丝日报日期无效：{value}")))
}

fn count(value: &str, signed: bool) -> Result<Option<i64>> {
    if matches!(value, "" | "-" | "—" | "--") {
        return Ok(None);
    }
    let number = value
        .parse::<i64>()
        .map_err(|_| invalid(format!("粉丝日报人数无效：{value}")))?;
    if !(if signed { -9_007_199_254_740_991 } else { 0 }..=9_007_199_254_740_991).contains(&number)
    {
        return Err(invalid(format!("粉丝日报人数无效：{value}")));
    }
    Ok(Some(number))
}

const HEADERS: [&str; 5] = [
    "时间",
    "新关注人数",
    "取消关注人数",
    "净增关注人数",
    "累积关注人数",
];

pub(super) fn parse(bytes: &[u8]) -> Result<Report> {
    importer::check_size(bytes)?;
    let html = std::str::from_utf8(bytes).map_err(|_| invalid("粉丝日报不是 UTF-8 编码"))?;
    let document = Html::parse_document(html);
    let table = Selector::parse("table").expect("HTML selector");
    let row = Selector::parse("tr").expect("HTML selector");
    let cell = Selector::parse("th,td").expect("HTML selector");
    let mut result = None;
    for table in document.select(&table) {
        let mut period = None;
        let mut columns = None;
        let mut data = BTreeMap::new();
        for row in table.select(&row) {
            let values: Vec<_> = row
                .select(&cell)
                .map(|cell| cell.text().collect::<String>().trim().to_owned())
                .collect();
            if values.is_empty() {
                continue;
            }
            if let [title] = values.as_slice()
                && let Some(dates) = title
                    .strip_prefix("用户增长（")
                    .and_then(|value| value.strip_suffix('）'))
            {
                let (start, end) = dates
                    .split_once('至')
                    .ok_or_else(|| invalid("粉丝日报缺少统计日期范围"))?;
                let (start, end) = (date(start.trim())?, date(end.trim())?);
                if start > end || (end - start).num_days() > 365 {
                    return Err(invalid("粉丝日报日期范围无效"));
                }
                period = Some(Period { start, end });
            } else if period.is_some() && columns.is_none() {
                let found = HEADERS.map(|name| values.iter().position(|field| field == name));
                if let [
                    Some(date),
                    Some(new),
                    Some(unfollows),
                    Some(net),
                    Some(total),
                ] = found
                {
                    columns = Some([date, new, unfollows, net, total]);
                }
            } else if let Some([day, new, unfollows, net, total]) = columns {
                let value = |column| {
                    values
                        .get(column)
                        .map(String::as_str)
                        .ok_or_else(|| invalid("粉丝日报数据行缺列"))
                };
                let day = date(value(day)?)?;
                let new_followers = count(value(new)?, false)?;
                let unfollows = count(value(unfollows)?, false)?;
                let net_followers = count(value(net)?, true)?;
                let followers_total = count(value(total)?, false)?;
                if let (Some(new), Some(lost), Some(net)) =
                    (new_followers, unfollows, net_followers)
                    && new - lost != net
                {
                    return Err(invalid(format!("{day} 的净增关注与新增、取消关注数不一致")));
                }
                if !period.is_some_and(|period| day >= period.start && day <= period.end)
                    || data
                        .insert(
                            day,
                            Day {
                                date: day,
                                new_followers,
                                unfollows,
                                net_followers,
                                followers_total,
                            },
                        )
                        .is_some()
                {
                    return Err(invalid(format!("粉丝日报日期重复或超出报表范围：{day}")));
                }
            }
        }
        if let Some(period) = period {
            if result.is_some() {
                return Err(invalid("文件包含多份粉丝日报"));
            }
            if data.is_empty() {
                return Err(invalid("找不到粉丝日报明细"));
            }
            result = Some(Report {
                title: "用户增长".into(),
                template: "wechat_fans_html_v1".into(),
                daily: Rows {
                    period,
                    data: data.into_values().collect(),
                },
            });
        }
    }
    result.ok_or_else(|| invalid("找不到微信公众号的用户增长报表"))
}

fn collect(
    tx: &Connection,
    account_id: &str,
) -> Result<BTreeMap<NaiveDate, BTreeMap<&'static str, Vec<Candidate>>>> {
    let mut data = BTreeMap::<_, BTreeMap<_, Vec<_>>>::new();
    let mut stmt = tx.prepare("SELECT file_sha256,parser_version,normalized_payload FROM analytics_imports
        WHERE account_id=?1 AND report_type='wechat_fans' AND status='matched' ORDER BY imported_at,id")?;
    let rows = stmt.query_map([account_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    for row in rows {
        let (file_sha256, parser_version, payload) = row?;
        let report: Report = decode(&payload)?;
        let source = Source {
            file_sha256,
            parser_version,
            input_revision: 0,
            coverage_end: Some(report.daily.period.end.to_string()),
        };
        for day in report.daily.data {
            let fields = data.entry(day.date).or_default();
            if let Some(total) = day.followers_total {
                fields.entry(TOTAL).or_default().push(Candidate {
                    source: source.clone(),
                    value: Value::Integer(total),
                });
            }
            for (key, value) in [
                ("new_followers", day.new_followers),
                ("unfollows", day.unfollows),
                ("net_followers", day.net_followers),
            ] {
                if let Some(value) = value {
                    fields.entry(key).or_default().push(Candidate {
                        source: source.clone(),
                        value: Value::Integer(value),
                    });
                }
            }
        }
    }
    let mut stmt =
        tx.prepare("SELECT stat_date,total FROM analytics_manual_followers WHERE account_id=?1")?;
    let manual = stmt.query_map([account_id], |row| {
        Ok((row.get::<_, NaiveDate>(0)?, row.get::<_, i64>(1)?))
    })?;
    for row in manual {
        let (date, total) = row?;
        data.entry(date)
            .or_default()
            .entry(TOTAL)
            .or_default()
            .push(Candidate {
                source: Source {
                    file_sha256: format!("manual:{date}:{total}"),
                    parser_version: 0,
                    input_revision: 0,
                    coverage_end: None,
                },
                value: Value::Integer(total),
            });
    }
    for (key, fields) in super::transport::remote_account_inputs(tx, account_id)? {
        let date = date(&key.end)?;
        let field_data = data.entry(date).or_default();
        for (field, candidates) in fields {
            if let Some(field) = [TOTAL, "new_followers", "unfollows", "net_followers"]
                .into_iter()
                .find(|known| *known == field)
            {
                field_data.entry(field).or_default().extend(candidates);
            }
        }
    }
    let rejected = super::transport::rejected_sources(tx, &format!("account:{account_id}"))?;
    for fields in data.values_mut() {
        for candidates in fields.values_mut() {
            candidates.retain(|item| !rejected.contains(&item.source.file_sha256));
        }
    }
    data.retain(|_, fields| fields.values().any(|candidates| !candidates.is_empty()));
    Ok(data)
}

pub(super) fn rebuild(tx: &Connection, account_id: &str) -> Result<()> {
    let data = collect(tx, account_id)?;
    let remote = super::transport::remote_decisions(tx, account_id, false)?;
    let mut existing = tx
        .prepare("SELECT stat_date FROM analytics_account_daily WHERE account_id=?1")?
        .query_map([account_id], |row| row.get::<_, NaiveDate>(0))?
        .collect::<rusqlite::Result<BTreeSet<_>>>()?;
    for (day, inputs) in data {
        existing.remove(&day);
        write_day(tx, account_id, day, inputs, &remote)?;
    }
    for date in existing {
        tx.execute(
            "DELETE FROM analytics_account_daily WHERE account_id=?1 AND stat_date=?2",
            params![account_id, date],
        )?;
    }
    Ok(())
}

fn write_day(
    tx: &Connection,
    account_id: &str,
    day: NaiveDate,
    inputs: BTreeMap<&str, Vec<Candidate>>,
    remote: &BTreeMap<(facts::Key, String), Decision>,
) -> Result<()> {
    let before = tx.query_row(
        "SELECT provenance,followers_total,new_followers,unfollows,net_followers FROM analytics_account_daily WHERE account_id=?1 AND stat_date=?2",
        params![account_id, day], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<i64>>(1)?,
            row.get::<_, Option<i64>>(2)?, row.get::<_, Option<i64>>(3)?, row.get::<_, Option<i64>>(4)?)),
    ).optional()?;
    let (old_sources, total, new, unfollows, net) =
        before.unwrap_or_else(|| ("{}".into(), None, None, None, None));
    let old_sources: BTreeMap<String, Source> = decode(&old_sources)?;
    let mut sources = BTreeMap::new();
    let mut flags = Vec::new();
    let mut selected = BTreeMap::new();
    let mut conflicts = Vec::new();
    let key = facts::Key {
        kind: "account_daily".into(),
        start: day.to_string(),
        end: day.to_string(),
        dimension: String::new(),
        bucket: String::new(),
    };
    for (metric, inputs) in inputs {
        let previous_value = match metric {
            TOTAL => total.map(Value::Integer),
            "new_followers" => new.map(Value::Integer),
            "unfollows" => unfollows.map(Value::Integer),
            "net_followers" => net.map(Value::Integer),
            _ => None,
        };
        let previous_source = old_sources.get(metric);
        let candidates = facts::candidates_for_metric(inputs, previous_source);
        let Some(first) = candidates.first() else {
            continue;
        };
        let winner = if candidates.len() > 1 {
            let revision = facts::revision(&candidates)?;
            let manual: Option<Decision> = tx.query_row(
                "SELECT revision,selected_candidate,status,resolved_at,decision_version FROM analytics_account_conflicts
                 WHERE account_id=?1 AND stat_date=?2 AND metric=?3",
                params![account_id, day, metric], |row| Ok(Decision {
                    revision: row.get(0)?, selected: row.get(1)?, status: row.get(2)?, resolved_at: row.get(3)?,version:row.get(4)?,
                }),
            ).optional()?;
            let (winner, status, version, resolved_at) = facts::reconcile_choice(
                &candidates,
                previous_source,
                previous_value.as_ref(),
                manual.as_ref(),
                remote.get(&(key.clone(), metric.into())),
                &revision,
            );
            if status == "pending" {
                flags.push(metric);
            }
            conflicts.push((
                metric,
                revision,
                encode(&candidates)?,
                winner.source.file_sha256.clone(),
                status,
                resolved_at,
                version,
            ));
            winner
        } else {
            first
        };
        sources.insert(metric, winner.source.clone());
        selected.insert(metric, winner.value.clone());
    }
    let integer = |key| match selected.get(key) {
        Some(Value::Integer(v)) => Some(*v),
        _ => None,
    };
    let (new, lost, net) = (
        integer("new_followers"),
        integer("unfollows"),
        integer("net_followers"),
    );
    if let (Some(new), Some(lost), Some(net)) = (new, lost, net)
        && new - lost != net
    {
        flags.push(GROWTH);
    }
    let source = if sources
        .get(TOTAL)
        .is_some_and(|item| item.parser_version == 0)
    {
        "manual"
    } else {
        "wechat_fans"
    };
    tx.execute("INSERT INTO analytics_account_daily
        (account_id,stat_date,followers_total,new_followers,unfollows,net_followers,source,provenance,pending_metrics)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
        ON CONFLICT DO UPDATE SET followers_total=excluded.followers_total,new_followers=excluded.new_followers,
        unfollows=excluded.unfollows,net_followers=excluded.net_followers,source=excluded.source,
        provenance=excluded.provenance,pending_metrics=excluded.pending_metrics
        WHERE followers_total IS NOT excluded.followers_total OR new_followers IS NOT excluded.new_followers
           OR unfollows IS NOT excluded.unfollows OR net_followers IS NOT excluded.net_followers
           OR source<>excluded.source OR provenance<>excluded.provenance OR pending_metrics<>excluded.pending_metrics",
        params![account_id,day,integer(TOTAL),new,lost,net,source,encode(&sources)?,encode(&flags)?])?;
    let mut retained = Vec::new();
    for (metric, revision, candidates, winner, status, resolved_at, version) in conflicts {
        retained.push(metric);
        tx.execute("INSERT INTO analytics_account_conflicts
            (account_id,stat_date,metric,revision,candidates,selected_candidate,status,resolved_at,decision_version)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
            ON CONFLICT DO UPDATE SET revision=excluded.revision,candidates=excluded.candidates,
                selected_candidate=excluded.selected_candidate,status=excluded.status,resolved_at=excluded.resolved_at,
                decision_version=excluded.decision_version
            WHERE revision<>excluded.revision OR selected_candidate<>excluded.selected_candidate OR status<>excluded.status
                OR decision_version<>excluded.decision_version",
            params![account_id,day,metric,revision,candidates,winner,status,resolved_at,version])?;
    }
    tx.execute(
        "DELETE FROM analytics_account_conflicts WHERE account_id=?1 AND stat_date=?2
        AND metric NOT IN(SELECT value FROM json_each(?3))",
        params![account_id, day, encode(&retained)?],
    )?;
    Ok(())
}

pub(super) fn record_total(
    tx: &Transaction<'_>,
    account_id: &str,
    date: NaiveDate,
    total: i64,
    expected: Option<i64>,
) -> Result<()> {
    if !(0..=9_007_199_254_740_991).contains(&total)
        || repository::beijing_date(now()).is_some_and(|today| date > today)
    {
        return Err(AppError::invalid("粉丝总数或统计日期无效"));
    }
    let prior = tx
        .query_row(
            "SELECT total FROM analytics_manual_followers WHERE account_id=?1 AND stat_date=?2",
            params![account_id, date],
            |row| row.get::<_, i64>(0),
        )
        .optional()?;
    if prior != expected {
        return Err(AppError::new(
            "ANALYTICS_ACCOUNT_DATE_CHANGED",
            "该日的手动数据已更新，请刷新后重试",
        ));
    }
    if prior == Some(total) {
        return Ok(());
    }
    tx.execute("INSERT INTO analytics_manual_followers(account_id,stat_date,total) VALUES (?1,?2,?3)
        ON CONFLICT(account_id,stat_date) DO UPDATE SET total=excluded.total WHERE total<>excluded.total",
        params![account_id, date, total])?;
    let scope = format!("account:{account_id}");
    if let Some(prior) = prior.filter(|prior| *prior != total) {
        super::transport::bind_source(
            tx,
            account_id,
            &format!("manual:{date}:{prior}"),
            Some(&scope),
            None,
        )?;
    }
    super::transport::bind_source(
        tx,
        account_id,
        &format!("manual:{date}:{total}"),
        None,
        Some(&scope),
    )?;
    rebuild(tx, account_id)?;
    super::transport::mark_account(tx, account_id)
}
