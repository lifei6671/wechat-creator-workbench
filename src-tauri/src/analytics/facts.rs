use super::{
    importer::{Metrics, Section, Value},
    repository::{decode, encode, parse_report},
};
use crate::db::{AppError, Result, now};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Key {
    pub kind: String,
    pub end: String,
    pub start: String,
    pub dimension: String,
    pub bucket: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Source {
    pub file_sha256: String,
    pub parser_version: i64,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub input_revision: i64,
    pub coverage_end: Option<String>,
}

fn is_zero(value: &i64) -> bool {
    *value == 0
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Candidate {
    pub source: Source,
    pub value: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Conflict {
    publication_id: String,
    key: Key,
    metric: String,
    revision: String,
    candidates: Vec<Candidate>,
    selected_candidate: String,
    status: String,
    sources: BTreeMap<String, ConflictSource>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConflictSource {
    name: String,
    imported_at: i64,
}

pub(super) type Inputs = BTreeMap<Key, BTreeMap<String, Vec<Candidate>>>;

const FACT_KEY: &str = "publication_id=?1 AND kind=?2 AND period_end=?3 AND period_start=?4 AND dimension=?5 AND bucket=?6";

fn source_key(source: &str) -> &str {
    if source == "全部" { "" } else { source }
}

fn add_metrics(inputs: &mut Inputs, key: Key, metrics: Metrics, source: &Source) {
    let fields = inputs.entry(key).or_default();
    for (field, value) in metrics {
        if let Some(value) = value {
            fields.entry(field).or_default().push(Candidate {
                source: source.clone(),
                value,
            });
        }
    }
}

fn load_inputs(conn: &Connection, publication_id: &str) -> Result<Inputs> {
    let mut stmt = conn.prepare(
        "SELECT file_sha256,parser_version,normalized_payload,confirmed_periods,input_revision FROM analytics_imports
         WHERE publication_id=?1 AND status='matched' ORDER BY imported_at,id",
    )?;
    let rows = stmt.query_map([publication_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, i64>(4)?,
        ))
    })?;
    let mut inputs = Inputs::new();
    for row in rows {
        let (file_sha256, parser_version, payload, periods, input_revision) = row?;
        let report = parse_report(&payload, periods.as_deref())?;
        let mut source = Source {
            file_sha256,
            parser_version,
            input_revision,
            coverage_end: report.daily.period.map(|period| period.end.to_string()),
        };
        for daily in report.daily.data {
            let day = daily.date.to_string();
            add_metrics(
                &mut inputs,
                Key {
                    kind: "daily".into(),
                    start: day.clone(),
                    end: day,
                    dimension: source_key(&daily.source).into(),
                    bucket: String::new(),
                },
                daily.metrics,
                &source,
            );
        }
        source.coverage_end = None;
        for (kind, block) in [
            ("summary", Some(report.summary)),
            ("conversion", report.conversion),
        ] {
            if let Some(block) = block
                && let Some(period) = block.period
            {
                add_metrics(
                    &mut inputs,
                    Key {
                        kind: kind.into(),
                        start: period.start.to_string(),
                        end: period.end.to_string(),
                        dimension: String::new(),
                        bucket: String::new(),
                    },
                    block.data,
                    &source,
                );
            }
        }
        for (section, block) in report.audiences {
            if let Some(period) = block.period {
                let dimension = match section {
                    Section::Gender => "gender",
                    Section::Age => "age",
                    Section::Region => "region",
                    _ => return Err(AppError::invalid("报表画像区块无效")),
                };
                for (bucket, metrics) in block.data {
                    add_metrics(
                        &mut inputs,
                        Key {
                            kind: "audience".into(),
                            start: period.start.to_string(),
                            end: period.end.to_string(),
                            dimension: dimension.into(),
                            bucket,
                        },
                        metrics,
                        &source,
                    );
                }
            }
        }
    }
    super::transport::remote_article_inputs(conn, publication_id, &mut inputs)?;
    Ok(inputs)
}

fn key_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Key> {
    Ok(Key {
        kind: row.get(0)?,
        end: row.get(1)?,
        start: row.get(2)?,
        dimension: row.get(3)?,
        bucket: row.get(4)?,
    })
}

#[derive(Default)]
struct Fact {
    metrics: Metrics,
    provenance: BTreeMap<String, Source>,
    pending: BTreeSet<String>,
}

pub(super) struct Decision {
    pub revision: String,
    pub selected: String,
    pub status: String,
    pub resolved_at: Option<i64>,
    pub version: i64,
}

type Existing = (Metrics, BTreeMap<String, Source>);

fn existing_facts(conn: &Connection, publication_id: &str) -> Result<BTreeMap<Key, Existing>> {
    let mut stmt = conn.prepare(
        "SELECT kind,period_end,period_start,dimension,bucket,metrics,provenance
                                  FROM analytics_article_facts WHERE publication_id=?1",
    )?;
    let rows = stmt.query_map([publication_id], |row| {
        Ok((
            key_row(row)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
        ))
    })?;
    let mut facts = BTreeMap::new();
    for row in rows {
        let (key, metrics, sources) = row?;
        facts.insert(key, (decode(&metrics)?, decode(&sources)?));
    }
    Ok(facts)
}

fn decisions(conn: &Connection, publication_id: &str) -> Result<BTreeMap<(Key, String), Decision>> {
    let mut stmt = conn.prepare("SELECT kind,period_end,period_start,dimension,bucket,metric,
            revision,selected_candidate,status,resolved_at,decision_version FROM analytics_conflicts WHERE publication_id=?1")?;
    Ok(stmt
        .query_map([publication_id], |row| {
            Ok((
                (key_row(row)?, row.get(5)?),
                Decision {
                    revision: row.get(6)?,
                    selected: row.get(7)?,
                    status: row.get(8)?,
                    resolved_at: row.get(9)?,
                    version: row.get(10)?,
                },
            ))
        })?
        .collect::<rusqlite::Result<_>>()?)
}

pub(super) fn revision(candidates: &[Candidate]) -> Result<String> {
    Ok(hex::encode(Sha256::digest(encode(candidates)?)))
}

pub(super) fn candidates_for_metric(
    inputs: Vec<Candidate>,
    previous_source: Option<&Source>,
) -> Vec<Candidate> {
    let mut distinct: Vec<Candidate> = Vec::new();
    for incoming in inputs {
        if let Some(old) = distinct.iter_mut().find(|old| old.value == incoming.value) {
            if incoming.source.coverage_end > old.source.coverage_end
                || (incoming.source.coverage_end == old.source.coverage_end
                    && previous_source
                        .is_some_and(|source| source.file_sha256 == incoming.source.file_sha256))
            {
                *old = incoming;
            }
        } else {
            distinct.push(incoming);
        }
    }
    distinct.sort_by(|a, b| a.source.file_sha256.cmp(&b.source.file_sha256));
    distinct
}

pub(super) fn choose<'a>(
    candidates: &'a [Candidate],
    previous_source: Option<&Source>,
    previous_value: Option<&Value>,
    manual: Option<&Decision>,
) -> (&'a Candidate, &'static str) {
    let mut eligible: Vec<_> = candidates.iter().collect();
    let latest = candidates
        .iter()
        .filter_map(|item| item.source.coverage_end.as_deref())
        .max();
    if let Some(latest) = latest {
        eligible.retain(|item| {
            item.source
                .coverage_end
                .as_deref()
                .is_none_or(|day| day == latest)
        });
    }
    if let Some(decision) = manual
        && let Some(pick) = candidates
            .iter()
            .find(|item| item.source.file_sha256 == decision.selected)
    {
        return (pick, "resolved_manual");
    }
    let selected = eligible
        .iter()
        .copied()
        .find(|item| {
            previous_source.is_some_and(|source| item.source.file_sha256 == source.file_sha256)
                && previous_value == Some(&item.value)
        })
        .or_else(|| {
            eligible
                .iter()
                .copied()
                .find(|item| previous_value == Some(&item.value))
        })
        .unwrap_or(eligible[0]);
    (
        selected,
        if eligible.len() > 1 {
            "pending"
        } else {
            "resolved_policy"
        },
    )
}

pub(super) fn reconcile_choice<'a>(
    candidates: &'a [Candidate],
    previous_source: Option<&Source>,
    previous_value: Option<&Value>,
    local: Option<&Decision>,
    remote: Option<&Decision>,
    revision: &str,
) -> (&'a Candidate, &'static str, i64, Option<i64>) {
    let version = local
        .into_iter()
        .chain(remote)
        .map(|decision| decision.version)
        .max()
        .unwrap_or_default();
    let qualified = |decision: &&Decision| {
        decision.status == "resolved_manual"
            && decision.revision == revision
            && decision.version == version
    };
    let local_choice = local.filter(qualified);
    let remote_choice = remote.filter(qualified);
    let divergent = local_choice
        .zip(remote_choice)
        .is_some_and(|(local, remote)| local.selected != remote.selected);
    let unresolved = divergent
        || local.into_iter().chain(remote).any(|choice| {
            choice.revision == revision
                && choice.version == version
                && version > 0
                && choice.status == "pending"
        });
    let manual = if unresolved {
        None
    } else {
        local_choice.or(remote_choice)
    };
    let pending = unresolved
        || manual.is_none()
            && local.into_iter().chain(remote).any(|decision| {
                decision.status == "resolved_manual"
                    && decision.revision != revision
                    && candidates
                        .iter()
                        .any(|item| item.source.file_sha256 == decision.selected)
            });
    let prior = remote.and_then(|decision| {
        candidates
            .iter()
            .find(|candidate| candidate.source.file_sha256 == decision.selected)
    });
    let (candidate, status) = if unresolved {
        (&candidates[0], "pending")
    } else if pending {
        (
            prior
                .or_else(|| {
                    candidates.iter().find(|candidate| {
                        previous_source.is_some_and(|source| {
                            candidate.source.file_sha256 == source.file_sha256
                        })
                    })
                })
                .unwrap_or(&candidates[0]),
            "pending",
        )
    } else {
        choose(
            candidates,
            prior.map(|candidate| &candidate.source).or(previous_source),
            prior.map(|candidate| &candidate.value).or(previous_value),
            manual,
        )
    };
    (
        candidate,
        status,
        version + i64::from(divergent),
        manual.and_then(|decision| decision.resolved_at),
    )
}

pub(super) fn rebuild(tx: &Connection, publication_id: &str) -> Result<()> {
    let inputs = load_inputs(tx, publication_id)?;
    let mut current = existing_facts(tx, publication_id)?;
    let mut decisions = decisions(tx, publication_id)?;
    let remote_decisions = super::transport::remote_decisions(tx, publication_id, true)?;
    let mut write_fact = tx.prepare_cached("INSERT INTO analytics_article_facts
        (publication_id,kind,period_end,period_start,dimension,bucket,metrics,provenance,pending_metrics)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
        ON CONFLICT DO UPDATE SET metrics=excluded.metrics,provenance=excluded.provenance,pending_metrics=excluded.pending_metrics
        WHERE metrics<>excluded.metrics OR provenance<>excluded.provenance OR pending_metrics<>excluded.pending_metrics")?;
    let mut write_conflict = tx.prepare_cached("INSERT INTO analytics_conflicts
        (publication_id,kind,period_end,period_start,dimension,bucket,metric,revision,candidates,selected_candidate,status,resolved_at,decision_version)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
        ON CONFLICT DO UPDATE SET revision=excluded.revision,candidates=excluded.candidates,selected_candidate=excluded.selected_candidate,
          status=excluded.status,resolved_at=excluded.resolved_at,decision_version=excluded.decision_version
        WHERE revision<>excluded.revision OR selected_candidate<>excluded.selected_candidate OR status<>excluded.status
          OR decision_version<>excluded.decision_version")?;
    for (key, metrics) in inputs {
        let previous = current.remove(&key);
        let mut fact = Fact::default();
        let mut conflicts = Vec::new();
        for (metric, inputs) in metrics {
            let previous_value = previous
                .as_ref()
                .and_then(|(values, _)| values.get(&metric))
                .and_then(Option::as_ref);
            let previous_source = previous
                .as_ref()
                .and_then(|(_, sources)| sources.get(&metric));
            let unchanged_source = previous_source.filter(|source| {
                inputs.iter().any(|input| {
                    input.source.file_sha256 == source.file_sha256
                        && input.source.parser_version == source.parser_version
                        && input.source.input_revision == source.input_revision
                        && previous_value == Some(&input.value)
                })
            });
            let candidates = candidates_for_metric(inputs, previous_source);
            let Some(only_or_first) = candidates.first() else {
                continue;
            };
            if candidates.len() == 1 {
                fact.metrics
                    .insert(metric.clone(), Some(only_or_first.value.clone()));
                let source = unchanged_source.unwrap_or(&only_or_first.source);
                fact.provenance.insert(metric, source.clone());
                continue;
            }
            let revision = revision(&candidates)?;
            let identity = (key.clone(), metric.clone());
            let decision = decisions.remove(&identity);
            let (selected, status, version, resolved_at) = reconcile_choice(
                &candidates,
                previous_source,
                previous_value,
                decision.as_ref(),
                remote_decisions.get(&identity),
                &revision,
            );
            fact.metrics
                .insert(metric.clone(), Some(selected.value.clone()));
            fact.provenance
                .insert(metric.clone(), selected.source.clone());
            if status == "pending" {
                fact.pending.insert(metric.clone());
            }
            conflicts.push((
                metric,
                revision,
                encode(&candidates)?,
                selected.source.file_sha256.clone(),
                status,
                resolved_at,
                version,
            ));
        }
        let Key {
            kind,
            end,
            start,
            dimension,
            bucket,
        } = key;
        write_fact.execute(params![
            publication_id,
            kind,
            end,
            start,
            dimension,
            bucket,
            encode(&fact.metrics)?,
            encode(&fact.provenance)?,
            encode(&fact.pending)?
        ])?;
        for (metric, revision, candidates, selected, status, resolved_at, version) in conflicts {
            write_conflict.execute(params![
                publication_id,
                kind,
                end,
                start,
                dimension,
                bucket,
                metric,
                revision,
                candidates,
                selected,
                status,
                resolved_at,
                version
            ])?;
        }
    }
    let mut remove_conflict = tx.prepare_cached(&format!(
        "DELETE FROM analytics_conflicts WHERE {FACT_KEY} AND metric=?7"
    ))?;
    for ((key, metric), _) in decisions {
        remove_conflict.execute(params![
            publication_id,
            key.kind,
            key.end,
            key.start,
            key.dimension,
            key.bucket,
            metric
        ])?;
    }
    let mut remove_fact = tx.prepare_cached(&format!(
        "DELETE FROM analytics_article_facts WHERE {FACT_KEY}"
    ))?;
    for (key, _) in current {
        remove_fact.execute(params![
            publication_id,
            key.kind,
            key.end,
            key.start,
            key.dimension,
            key.bucket
        ])?;
    }
    Ok(())
}

pub(super) fn list(conn: &Connection, account_id: &str, offset: u32) -> Result<Vec<Conflict>> {
    let mut stmt = conn.prepare("WITH latest AS (
        SELECT file_sha256,MAX(revision) AS revision FROM analytics_sync_sources WHERE account_id=?1 GROUP BY file_sha256
    ) SELECT * FROM (
        SELECT c.kind,c.period_end,c.period_start,c.dimension,c.bucket,c.publication_id,
            c.metric,c.revision,c.candidates,c.selected_candidate,c.status
        FROM analytics_conflicts c JOIN analytics_publications p ON p.id=c.publication_id
        WHERE p.account_id=?1
        UNION ALL
        SELECT 'account_daily',stat_date,stat_date,'','',account_id,
            metric,revision,candidates,selected_candidate,status
        FROM analytics_account_conflicts WHERE account_id=?1
        UNION ALL
        SELECT 'source_binding','','',s.file_sha256,'',s.account_id,'source_binding',CAST(s.revision AS TEXT),
            json_group_array(json_object('source',json_object('fileSha256',p.id,'parserVersion',0,'coverageEnd',NULL),
                'value',p.published_title) ORDER BY p.id),MIN(p.id),'pending'
        FROM latest l JOIN analytics_sync_sources s USING(file_sha256,revision)
        JOIN analytics_publications p ON p.id=s.publication_id
        WHERE s.account_id=?1 AND s.active=1 GROUP BY s.account_id,s.file_sha256,s.revision HAVING COUNT(*)>1
        ) ORDER BY (status='pending') DESC,period_end DESC,publication_id,kind,period_start,dimension,bucket,metric LIMIT 50 OFFSET ?2")?;
    let rows = stmt.query_map(params![account_id, offset], |row| {
        Ok((
            key_row(row)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, String>(7)?,
            row.get::<_, String>(8)?,
            row.get::<_, String>(9)?,
            row.get::<_, String>(10)?,
        ))
    })?;
    let mut conflicts = Vec::new();
    for row in rows {
        let (key, publication_id, metric, revision, candidates, selected_candidate, status) = row?;
        conflicts.push(Conflict {
            key,
            publication_id,
            metric,
            revision,
            candidates: decode(&candidates)?,
            selected_candidate,
            status,
            sources: BTreeMap::new(),
        });
    }
    if conflicts.is_empty() {
        return Ok(conflicts);
    }
    let hashes = conflicts.iter().flat_map(|conflict| conflict.candidates.iter().map(|candidate| &candidate.source.file_sha256))
        .collect::<std::collections::BTreeSet<_>>();
    let mut sources = BTreeMap::new();
    let mut source_query = conn.prepare("SELECT file_sha256,source_name,imported_at FROM analytics_imports
        WHERE account_id=?1 AND report_type IN ('wechat_article','wechat_fans')
        AND file_sha256 IN (SELECT value FROM json_each(?2)) ORDER BY imported_at DESC,id")?;
    for source in source_query.query_map(params![account_id, encode(&hashes)?], |row| {
        Ok((row.get::<_, String>(0)?, ConflictSource { name: row.get(1)?, imported_at: row.get(2)? }))
    })? {
        let (hash, source) = source?;
        sources.entry(hash).or_insert(source);
    }
    for conflict in &mut conflicts {
        conflict.sources = conflict.candidates.iter().filter_map(|candidate| {
            let hash = &candidate.source.file_sha256;
            sources.get(hash).map(|source| (hash.clone(), source.clone()))
        }).collect();
    }
    Ok(conflicts)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Resolution {
    pub publication_id: String,
    pub key: Key,
    pub metric: String,
    pub revision: String,
    pub selected_candidate: String,
    pub expected_candidate: String,
    pub expected_status: String,
}

pub(super) fn resolve(tx: &Transaction<'_>, resolution: &Resolution) -> Result<()> {
    let Resolution {
        publication_id,
        key,
        metric,
        revision,
        selected_candidate,
        expected_candidate,
        expected_status,
    } = resolution;
    let stale = || AppError::new("ANALYTICS_CONFLICT_CHANGED", "冲突候选已变化，请刷新后重试");
    if key.kind == "source_binding" {
        return super::transport::resolve_source_binding(
            tx,
            publication_id,
            &key.dimension,
            revision,
            selected_candidate,
        );
    }
    if key.kind == "account_daily" {
        let updated = tx.execute(
            "UPDATE analytics_account_conflicts SET selected_candidate=?8,status='resolved_manual',resolved_at=?9,decision_version=decision_version+1
            WHERE account_id=?1 AND stat_date=?2 AND metric=?3 AND revision=?4 AND selected_candidate=?5
              AND status=?6 AND stat_date=?7 AND EXISTS(SELECT 1 FROM json_each(candidates)
                WHERE value ->> '$.source.fileSha256'=?8)",
            params![publication_id,key.end,metric,revision,expected_candidate,expected_status,key.start,selected_candidate,now()],
        )?;
        if updated == 0 {
            return Err(stale());
        }
        super::followers::rebuild(tx, publication_id)?;
        return super::transport::mark_account(tx, publication_id);
    }
    let candidates: String = tx.query_row(
        &format!("SELECT candidates FROM analytics_conflicts WHERE {FACT_KEY} AND metric=?7 AND revision=?8
            AND selected_candidate=?9 AND status=?10"),
        params![publication_id,key.kind,key.end,key.start,key.dimension,key.bucket,metric,revision,expected_candidate,expected_status],
        |row| row.get(0),
    ).optional()?.ok_or_else(stale)?;
    let candidates: Vec<Candidate> = decode(&candidates)?;
    if !candidates
        .iter()
        .any(|item| &item.source.file_sha256 == selected_candidate)
    {
        return Err(stale());
    }
    tx.execute(
        &format!("UPDATE analytics_conflicts SET selected_candidate=?8,status='resolved_manual',resolved_at=?9,
            decision_version=decision_version+1 WHERE {FACT_KEY} AND metric=?7"),
        params![publication_id,key.kind,key.end,key.start,key.dimension,key.bucket,metric,selected_candidate,now()],
    )?;
    rebuild(tx, publication_id)?;
    super::transport::mark_publications(tx, &[publication_id])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn divergent_manual_decisions_stay_pending_until_a_new_confirmation() {
        let candidate = |hash: &str, value| Candidate {
            source: Source {
                file_sha256: hash.into(),
                parser_version: 1,
                input_revision: 0,
                coverage_end: None,
            },
            value: Value::Integer(value),
        };
        let candidates = [candidate("a", 12), candidate("b", 20)];
        let revision = revision(&candidates).unwrap();
        let decision = |selected: &str, status: &str, version| Decision {
            revision: revision.clone(),
            selected: selected.into(),
            status: status.into(),
            resolved_at: None,
            version,
        };
        let a = decision("a", "resolved_manual", 1);
        let b = decision("b", "resolved_manual", 1);
        let (selected, status, version, _) =
            reconcile_choice(&candidates, None, None, Some(&a), Some(&b), &revision);
        assert_eq!((status, version), ("pending", 2));
        let pending = decision(&selected.source.file_sha256, status, version);
        for prior in [&a, &b] {
            let (_, status, version, _) = reconcile_choice(
                &candidates,
                None,
                None,
                Some(prior),
                Some(&pending),
                &revision,
            );
            assert_eq!((status, version), ("pending", 2));
        }
        let chosen = decision("b", "resolved_manual", 3);
        let (selected, status, version, _) = reconcile_choice(
            &candidates,
            None,
            None,
            Some(&pending),
            Some(&chosen),
            &revision,
        );
        assert_eq!(
            (&*selected.source.file_sha256, status, version),
            ("b", "resolved_manual", 3)
        );
    }
}
