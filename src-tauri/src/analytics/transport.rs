use super::{
    facts::{self, Candidate, Decision, Inputs, Key, Source},
    importer::{Metrics, Value as MetricValue},
    repository::{decode, encode},
};
use crate::db::{AppError, Result, id};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub(crate) const ACCOUNT: &str = "analytics_account";
pub(crate) const PUBLICATION: &str = "analytics_publication";
pub(crate) const PUBLICATION_MONTH: &str = "analytics_publication_month";
pub(crate) const ACCOUNT_MONTH: &str = "analytics_account_month";
const TARGET: usize = 128 * 1024;
const ENTITY_LIMIT: usize = 512 * 1024;
const GROUP_LIMIT: usize = 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Packet {
    account_id: String,
    publication_id: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    input_revisions: BTreeMap<String, (i64, i64)>,
    partition: Option<String>,
    identity: Value,
    chunks: Option<Vec<String>>,
    bindings: Vec<(String, i64, bool)>,
    evidence: Vec<Source>,
    facts: Vec<Fact>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Fact {
    key: Key,
    values: BTreeMap<String, (MetricValue, usize)>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    conflicts: BTreeMap<String, Conflict>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Conflict {
    candidates: Vec<(MetricValue, usize)>,
    revision: String,
    status: String,
    version: i64,
}

type CandidateRows = BTreeMap<Key, (Metrics, BTreeMap<String, Source>)>;
type ConflictRows = BTreeMap<Key, BTreeMap<String, (Vec<Candidate>, String, String, i64)>>;
type Projection = BTreeMap<(String, String), Packet>;

fn bad() -> AppError {
    AppError::new("ANALYTICS_SYNC", "运营分析同步包无效或缺少依赖")
}
fn chunk_id(owner: &str, partition: &str) -> String {
    hex::encode(Sha256::digest(format!("{owner}/{partition}").as_bytes()))
}
fn fact_key(row: &rusqlite::Row<'_>) -> rusqlite::Result<Key> {
    Ok(Key {
        kind: row.get(0)?,
        end: row.get(1)?,
        start: row.get(2)?,
        dimension: row.get(3)?,
        bucket: row.get(4)?,
    })
}

fn packed(mut packet: Packet, rows: CandidateRows, mut conflicts: ConflictRows) -> Packet {
    let mut indices = BTreeMap::new();
    let mut index = |source: Source| {
        *indices
            .entry((
                source.file_sha256.clone(),
                source.parser_version,
                source.input_revision,
                source.coverage_end.clone(),
            ))
            .or_insert_with(|| {
                let index = packet.evidence.len();
                packet.evidence.push(source);
                index
            })
    };
    for (key, (values, mut sources)) in rows {
        let values = values
            .into_iter()
            .filter_map(|(field, value)| {
                Some((field.clone(), (value?, index(sources.remove(&field)?))))
            })
            .collect();
        let conflicts = conflicts
            .remove(&key)
            .unwrap_or_default()
            .into_iter()
            .map(|(field, (candidates, revision, status, version))| {
                let candidates = candidates
                    .into_iter()
                    .map(|candidate| (candidate.value, index(candidate.source)))
                    .collect();
                (
                    field,
                    Conflict {
                        candidates,
                        revision,
                        status,
                        version,
                    },
                )
            })
            .collect();
        packet.facts.push(Fact {
            key,
            values,
            conflicts,
        });
    }
    packet
}

fn rows_and_conflicts(
    conn: &Connection,
    id: &str,
    article: bool,
) -> Result<(CandidateRows, ConflictRows)> {
    let (rows_sql, conflict_sql) = if article {
        (
            "SELECT kind,period_end,period_start,dimension,bucket,metrics,provenance FROM analytics_article_facts WHERE publication_id=?1",
            "SELECT kind,period_end,period_start,dimension,bucket,metric,candidates,revision,status,decision_version FROM analytics_conflicts WHERE publication_id=?1",
        )
    } else {
        ("SELECT 'account_daily',stat_date,stat_date,'','',json_object('followers_total',followers_total,
            'new_followers',new_followers,'unfollows',unfollows,'net_followers',net_followers),provenance
            FROM analytics_account_daily WHERE account_id=?1",
         "SELECT 'account_daily',stat_date,stat_date,'','',metric,candidates,revision,status,decision_version FROM analytics_account_conflicts WHERE account_id=?1")
    };
    let mut facts = CandidateRows::new();
    let mut stmt = conn.prepare(rows_sql)?;
    for row in stmt.query_map([id], |row| {
        Ok((
            fact_key(row)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
        ))
    })? {
        let (key, values, sources) = row?;
        facts.insert(key, (decode(&values)?, decode(&sources)?));
    }
    let mut conflicts = ConflictRows::new();
    let mut stmt = conn.prepare(conflict_sql)?;
    for row in stmt.query_map([id], |row| {
        Ok((
            fact_key(row)?,
            row.get::<_, String>(5)?,
            row.get::<_, String>(6)?,
            row.get::<_, String>(7)?,
            row.get::<_, String>(8)?,
            row.get::<_, i64>(9)?,
        ))
    })? {
        let (key, metric, candidates, revision, status, version) = row?;
        conflicts
            .entry(key)
            .or_default()
            .insert(metric, (decode(&candidates)?, revision, status, version));
    }
    Ok((facts, conflicts))
}

fn partition(
    rows: CandidateRows,
    conflicts: ConflictRows,
    by: impl Fn(&Key) -> String,
) -> BTreeMap<String, (CandidateRows, ConflictRows)> {
    let mut groups = BTreeMap::<String, (CandidateRows, ConflictRows)>::new();
    for (key, value) in rows {
        groups.entry(by(&key)).or_default().0.insert(key, value);
    }
    for (key, value) in conflicts {
        groups.entry(by(&key)).or_default().1.insert(key, value);
    }
    groups
}

fn projection(conn: &Connection, owner: &str, id: &str) -> Result<Projection> {
    let article = owner == "publication";
    let (kind, chunk_kind) = if article {
        (PUBLICATION, PUBLICATION_MONTH)
    } else {
        (ACCOUNT, ACCOUNT_MONTH)
    };
    let mut root = Packet::default();
    let identity = if article {
        conn.query_row("SELECT account_id,COALESCE(entry_id,synced_entry_id),published_title,published_url,url_key,external_key,published_on,identity_revision
            FROM analytics_publications WHERE id=?1",[id],|row|Ok((row.get::<_,String>(0)?,json!({
                "entryId":row.get::<_,Option<String>>(1)?,"title":row.get::<_,String>(2)?,"url":row.get::<_,String>(3)?,
                "urlKey":row.get::<_,String>(4)?,"externalKey":row.get::<_,Option<String>>(5)?,
                "publishedOn":row.get::<_,Option<String>>(6)?,"identityRevision":row.get::<_,i64>(7)?
            })))).optional()?
    } else {
        conn.query_row("SELECT name,wechat_account_key,created_at FROM analytics_accounts WHERE id=?1",[id],|row|Ok((id.to_owned(),json!({
            "name":row.get::<_,String>(0)?,"externalKey":row.get::<_,Option<String>>(1)?,"createdAt":row.get::<_,i64>(2)?
        })))).optional()?
    };
    let Some((account_id, identity)) = identity else {
        return Ok(Projection::new());
    };
    root.account_id = account_id;
    root.publication_id = article.then(|| id.to_owned());
    root.identity = identity;
    let (rows, conflicts) = rows_and_conflicts(conn, id, article)?;
    let mut output = Projection::new();
    let scope = if article {
        id.to_owned()
    } else {
        format!("account:{id}")
    };
    root.bindings=conn.prepare("SELECT file_sha256,revision,active FROM analytics_sync_sources WHERE publication_id=?1 ORDER BY file_sha256")?
        .query_map([&scope],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?)))?.collect::<rusqlite::Result<_>>()?;
    if article {
        root.input_revisions = article_input_revisions(conn, id)?.1;
        let split:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM analytics_sync_layouts WHERE publication_id=?1 AND split=1)",[id],|row|row.get(0))?;
        if !split {
            let whole = packed(root.clone(), rows.clone(), conflicts.clone());
            if encode(&whole)?.len() <= TARGET {
                output.insert((kind.into(), id.into()), whole);
                return Ok(output);
            }
        }
        root.chunks = Some(Vec::new());
    }
    for (month, (rows, conflicts)) in partition(rows, conflicts, |key| key.end[..7].into()) {
        let make = |partition: String| Packet {
            account_id: root.account_id.clone(),
            publication_id: root.publication_id.clone(),
            partition: Some(partition),
            ..Packet::default()
        };
        let packet = packed(make(month.clone()), rows.clone(), conflicts.clone());
        let daily = article && (encode(&packet)?.len()>TARGET || conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM analytics_sync_outgoing WHERE publication_id=?1 AND entity_type=?2 AND payload->>'$.partition' LIKE ?3 || '-__')",
            params![id,chunk_kind,month],|row|row.get::<_,bool>(0))?);
        let pieces = if daily {
            partition(rows, conflicts, |key| key.end.clone())
                .into_iter()
                .map(|(date, (rows, conflicts))| {
                    (date.clone(), packed(make(date), rows, conflicts))
                })
                .collect()
        } else {
            vec![(month, packet)]
        };
        for (partition, packet) in pieces {
            let key = chunk_id(id, &partition);
            if let Some(chunks) = &mut root.chunks {
                chunks.push(key.clone());
            }
            output.insert((chunk_kind.into(), key), packet);
        }
    }
    if let Some(chunks) = &mut root.chunks {
        chunks.sort();
    }
    output.insert((kind.into(), id.into()), root);
    Ok(output)
}

pub(crate) fn snapshot(conn: &Connection, kind: &str, id: &str) -> Result<Option<Value>> {
    let payload: Option<String> = conn
        .query_row(
            "SELECT payload FROM analytics_sync_outgoing WHERE entity_type=?1 AND entity_id=?2",
            params![kind, id],
            |row| row.get(0),
        )
        .optional()?;
    payload.as_deref().map(decode).transpose()
}

fn dirty(conn: &Connection, kind: &str, id: &str, batch: Option<&str>) -> Result<()> {
    let previous: Option<String> = conn
        .query_row(
            "SELECT batch_id FROM sync_dirty WHERE entity_type=?1 AND entity_id=?2",
            params![kind, id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    if let (Some(old), Some(new)) = (previous.as_deref(), batch)
        && old != new
    {
        conn.execute(
            "UPDATE sync_dirty SET batch_id=?2 WHERE batch_id=?1",
            params![old, new],
        )?;
    }
    conn.execute(
        "INSERT INTO sync_dirty(entity_type,entity_id,generation,batch_id) VALUES(?1,?2,1,?3)
        ON CONFLICT DO UPDATE SET generation=generation+1,batch_id=excluded.batch_id",
        params![kind, id, batch.or(previous.as_deref())],
    )?;
    Ok(())
}

pub(crate) fn stage_pending(conn: &Connection) -> Result<()> {
    let next:Option<(String,String,Option<String>)>=conn.query_row(
        "SELECT owner_type,owner_id,batch_id FROM analytics_sync_pending ORDER BY owner_type,owner_id LIMIT 1",
        [],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?))).optional()?;
    let Some((owner, owner_id, batch)) = next else {
        return Ok(());
    };
    let pending = conn
        .prepare(
            "SELECT owner_type,owner_id FROM analytics_sync_pending
        WHERE (owner_type=?1 AND owner_id=?2) OR (?3 IS NOT NULL AND batch_id=?3)",
        )?
        .query_map(params![owner, owner_id, batch], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (kind, id) in &pending {
        if kind=="publication" && conn.query_row("SELECT EXISTS(
            SELECT 1 FROM analytics_sync_sources s JOIN analytics_sync_sources n
              ON n.account_id=s.account_id AND n.file_sha256=s.file_sha256 AND n.revision=s.revision
            WHERE s.publication_id=?1 AND s.active=1 AND n.active=1 AND s.publication_id<>n.publication_id
              AND s.revision=(SELECT MAX(revision) FROM analytics_sync_sources
                    WHERE account_id=s.account_id AND file_sha256=s.file_sha256))",[id],|row|row.get::<_,bool>(0))? {
            block_projection(conn,&pending,batch.as_deref(),"analytics_binding","同一份报表关联了多篇文章，请在运营分析中确认")?;
            return Ok(());
        }
    }
    let mut previous = BTreeMap::new();
    let mut next = Projection::new();
    for (owner, id) in &pending {
        let sql = if owner == "account" {
            "SELECT entity_type,entity_id,payload FROM analytics_sync_outgoing WHERE account_id=?1 AND publication_id IS NULL"
        } else {
            "SELECT entity_type,entity_id,payload FROM analytics_sync_outgoing WHERE publication_id=?1"
        };
        previous.extend(
            conn.prepare(sql)?
                .query_map([id], |row| {
                    Ok((
                        (row.get::<_, String>(0)?, row.get::<_, String>(1)?),
                        row.get::<_, String>(2)?,
                    ))
                })?
                .collect::<rusqlite::Result<BTreeMap<_, _>>>()?,
        );
        next.extend(projection(conn, owner, id)?);
        conn.execute(
            "DELETE FROM analytics_sync_pending WHERE owner_type=?1 AND owner_id=?2",
            params![owner, id],
        )?;
    }
    let mut changes = BTreeMap::new();
    for (key, packet) in &next {
        let payload = encode(packet)?;
        let stored = previous.remove(key);
        let received: Option<String> = conn
            .query_row(
                "SELECT payload FROM analytics_sync_received WHERE entity_type=?1 AND entity_id=?2",
                params![key.0, key.1],
                |row| row.get(0),
            )
            .optional()?;
        if stored.as_ref() != Some(&payload)
            || received.as_ref().is_some_and(|remote| remote != &payload)
        {
            changes.insert(key.clone(), Some(payload));
        }
    }
    for key in previous.into_keys() {
        changes.insert(key, None);
    }
    let bytes = changes
        .values()
        .map(|value| value.as_ref().map_or(0, String::len) + 512)
        .sum::<usize>();
    if changes.len() > 256
        || bytes > GROUP_LIMIT
        || changes
            .values()
            .flatten()
            .any(|payload| payload.len() > ENTITY_LIMIT)
    {
        block_projection(
            conn,
            &pending,
            batch.as_deref(),
            "analytics_size",
            "运营分析包超出同步大小限制，本地数据已保留",
        )?;
        return Ok(());
    }
    let group = (changes.len() > 1 || pending.len() > 1).then(id);
    for (owner, id) in &pending {
        let kind = if owner == "account" {
            ACCOUNT
        } else {
            PUBLICATION
        };
        let cleared = conn.execute(
            "DELETE FROM sync_issues WHERE entity_type=?1 AND entity_id=?2
            AND code IN ('analytics_size','analytics_binding')",
            params![kind, id],
        )?;
        if cleared > 0 && !changes.contains_key(&(kind.to_string(), id.clone())) {
            conn.execute("DELETE FROM sync_dirty WHERE entity_type=?1 AND entity_id=?2
                AND NOT EXISTS (SELECT 1 FROM analytics_sync_outgoing WHERE entity_type=?1 AND entity_id=?2)",params![kind,id])?;
        }
    }
    for ((kind, id), value) in changes {
        if let Some(value) = &value {
            let packet = &next[&(kind.clone(), id.clone())];
            conn.execute("INSERT INTO analytics_sync_outgoing VALUES(?1,?2,?3,?4,?5) ON CONFLICT DO UPDATE SET payload=excluded.payload",
                params![kind,id,packet.account_id,packet.publication_id,value])?;
            if kind == PUBLICATION && packet.chunks.is_some() {
                conn.execute("INSERT INTO analytics_sync_layouts VALUES(?1,1) ON CONFLICT DO UPDATE SET split=1",[&id])?;
            }
        } else {
            conn.execute(
                "DELETE FROM analytics_sync_outgoing WHERE entity_type=?1 AND entity_id=?2",
                params![kind, id],
            )?;
        }
        let received: Option<String> = conn
            .query_row(
                "SELECT payload FROM analytics_sync_received WHERE entity_type=?1 AND entity_id=?2",
                params![kind, id],
                |row| row.get(0),
            )
            .optional()?;
        if value.is_some() && value == received {
            conn.execute(
                "DELETE FROM sync_dirty WHERE entity_type=?1 AND entity_id=?2",
                params![kind, id],
            )?;
        } else {
            dirty(conn, &kind, &id, group.as_deref())?;
        }
    }
    Ok(())
}

fn block_projection(
    conn: &Connection,
    owners: &[(String, String)],
    batch: Option<&str>,
    code: &str,
    reason: &str,
) -> Result<()> {
    let group = batch
        .map(str::to_owned)
        .or_else(|| (owners.len() > 1).then(id));
    for (owner, id) in owners {
        let kind = if owner == "account" {
            ACCOUNT
        } else {
            PUBLICATION
        };
        dirty(conn, kind, id, group.as_deref())?;
        conn.execute("INSERT INTO sync_issues(entity_type,entity_id,generation,reason,code)
            SELECT entity_type,entity_id,generation,?3,?4 FROM sync_dirty WHERE entity_type=?1 AND entity_id=?2
            ON CONFLICT DO UPDATE SET generation=excluded.generation,reason=excluded.reason,code=excluded.code",
            params![kind,id,reason,code])?;
        conn.execute(
            "DELETE FROM analytics_sync_pending WHERE owner_type=?1 AND owner_id=?2",
            params![owner, id],
        )?;
    }
    Ok(())
}

pub(super) fn mark_publications(conn: &Connection, ids: &[&str]) -> Result<()> {
    let batch = (ids.len() > 1).then(id);
    if let Some(batch) = &batch {
        for id in ids {
            conn.execute("UPDATE analytics_sync_pending SET batch_id=?2 WHERE batch_id=(
                SELECT batch_id FROM analytics_sync_pending WHERE owner_type='publication' AND owner_id=?1
            )",params![id,batch])?;
        }
    }
    for id in ids {
        conn.execute("INSERT INTO analytics_sync_pending VALUES('publication',?1,?2)
            ON CONFLICT DO UPDATE SET batch_id=COALESCE(excluded.batch_id,analytics_sync_pending.batch_id)",params![id,batch])?;
    }
    Ok(())
}

pub(super) fn resolve_source_binding(
    conn: &Connection,
    account: &str,
    hash: &str,
    revision: &str,
    selected: &str,
) -> Result<()> {
    let revision = revision.parse::<i64>().map_err(|_| bad())?;
    let mut stmt = conn.prepare(
        "SELECT publication_id FROM analytics_sync_sources WHERE account_id=?1 AND file_sha256=?2
        AND active=1 AND revision=?3 AND revision=(SELECT MAX(revision) FROM analytics_sync_sources
          WHERE account_id=?1 AND file_sha256=?2) ORDER BY publication_id",
    )?;
    let ids = stmt
        .query_map(params![account, hash, revision], |row| {
            row.get::<_, String>(0)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if ids.len() < 2 || !ids.iter().any(|id| id == selected) {
        return Err(AppError::new(
            "ANALYTICS_CONFLICT_CHANGED",
            "报表归属候选已变化，请刷新后重试",
        ));
    }
    conn.execute(
        "UPDATE analytics_sync_sources SET revision=revision+1,active=(publication_id=?4) WHERE
        account_id=?1 AND file_sha256=?2 AND active=1 AND revision=?3",
        params![account, hash, revision, selected],
    )?;
    for id in &ids {
        conn.execute("DELETE FROM sync_issues WHERE entity_type=?1 AND entity_id=?2 AND code='analytics_binding'",
            params![PUBLICATION,id])?;
        facts::rebuild(conn, id)?;
    }
    mark_publications(conn, &ids.iter().map(String::as_str).collect::<Vec<_>>())
}

pub(super) fn mark_account(conn: &Connection, id: &str) -> Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO analytics_sync_pending VALUES('account',?1,NULL)",
        [id],
    )?;
    Ok(())
}

pub(super) fn bind_source(
    conn: &Connection,
    account: &str,
    hash: &str,
    old: Option<&str>,
    new: Option<&str>,
) -> Result<()> {
    let revision:i64=conn.query_row("SELECT COALESCE(MAX(revision),0)+1 FROM analytics_sync_sources WHERE account_id=?1 AND file_sha256=?2",
        params![account,hash],|row|row.get(0))?;
    for (id, active) in old
        .map(|id| (id, false))
        .into_iter()
        .chain(new.map(|id| (id, true)))
    {
        conn.execute(
            "INSERT INTO analytics_sync_sources VALUES(?1,?2,?3,?4,?5) ON CONFLICT DO UPDATE
            SET revision=excluded.revision,active=excluded.active",
            params![account, hash, id, revision, active],
        )?;
    }
    Ok(())
}

fn remote_packets(conn: &Connection, kind: &str, id: &str) -> Result<Option<Vec<Packet>>> {
    if kind == PUBLICATION {
        let root: Option<String> = conn
            .query_row(
                "SELECT payload FROM analytics_sync_received WHERE entity_type=?1 AND entity_id=?2",
                params![kind, id],
                |row| row.get(0),
            )
            .optional()?;
        let Some(root) = root else {
            return Ok(Some(Vec::new()));
        };
        let packet: Packet = decode(&root)?;
        let Some(chunks) = &packet.chunks else {
            return Ok(Some(vec![packet]));
        };
        let mut packets = Vec::new();
        let mut stmt=conn.prepare("SELECT payload FROM analytics_sync_received WHERE entity_type=?1 AND entity_id=?2 AND publication_id=?3")?;
        for chunk in chunks {
            let value: Option<String> = stmt
                .query_row(params![PUBLICATION_MONTH, chunk, id], |row| row.get(0))
                .optional()?;
            let Some(value) = value else {
                return Ok(None);
            };
            packets.push(decode(&value)?);
        }
        return Ok(Some(packets));
    }
    let mut stmt=conn.prepare("SELECT payload FROM analytics_sync_received WHERE entity_type=?1 AND account_id=?2 ORDER BY entity_id")?;
    let mut packets = Vec::new();
    for row in stmt.query_map(params![ACCOUNT_MONTH, id], |row| row.get::<_, String>(0))? {
        packets.push(decode(&row?)?);
    }
    Ok(Some(packets))
}

fn unpack(packets: Vec<Packet>, inputs: &mut Inputs) -> Result<()> {
    for packet in packets {
        for fact in packet.facts {
            let fields = inputs.entry(fact.key).or_default();
            for (field, (value, index)) in fact.values {
                fields.entry(field).or_default().push(Candidate {
                    source: packet.evidence.get(index).ok_or_else(bad)?.clone(),
                    value,
                });
            }
            for (field, conflict) in fact.conflicts {
                for (value, index) in conflict.candidates {
                    fields.entry(field.clone()).or_default().push(Candidate {
                        source: packet.evidence.get(index).ok_or_else(bad)?.clone(),
                        value,
                    });
                }
            }
        }
    }
    Ok(())
}

type InputRevisions = BTreeMap<String, (i64, i64)>;

fn article_input_revisions(
    conn: &Connection,
    id: &str,
) -> Result<(InputRevisions, InputRevisions)> {
    let local=conn.prepare("SELECT file_sha256,parser_version,input_revision FROM analytics_imports WHERE publication_id=?1 AND status='matched'")?
        .query_map([id],|row|Ok((row.get::<_,String>(0)?,(row.get::<_,i64>(1)?,row.get::<_,i64>(2)?))))?
        .collect::<rusqlite::Result<InputRevisions>>()?;
    let received: Option<String> = conn
        .query_row(
            "SELECT payload FROM analytics_sync_received WHERE entity_type=?1 AND entity_id=?2",
            params![PUBLICATION, id],
            |row| row.get(0),
        )
        .optional()?;
    let mut latest = received
        .as_deref()
        .map(decode::<Packet>)
        .transpose()?
        .map_or_else(BTreeMap::new, |packet| packet.input_revisions);
    for (hash, revision) in &local {
        let version = latest.entry(hash.clone()).or_default();
        *version = (*version).max(*revision);
    }
    Ok((local, latest))
}

pub(super) fn remote_article_inputs(
    conn: &Connection,
    id: &str,
    inputs: &mut Inputs,
) -> Result<()> {
    if let Some(packets) = remote_packets(conn, PUBLICATION, id)? {
        let (local, mut latest) = article_input_revisions(conn, id)?;
        for source in packets.iter().flat_map(|packet| &packet.evidence) {
            let version = latest.entry(source.file_sha256.clone()).or_default();
            *version = (*version).max((source.parser_version, source.input_revision));
        }
        for fields in inputs.values_mut() {
            for candidates in fields.values_mut() {
                candidates.retain(|item| {
                    latest.get(&item.source.file_sha256)
                        == Some(&(item.source.parser_version, item.source.input_revision))
                });
            }
        }
        let mut incoming = Inputs::new();
        unpack(packets, &mut incoming)?;
        for (key, fields) in incoming {
            let active = inputs.entry(key).or_default();
            for (field, mut candidates) in fields {
                candidates.retain(|item| {
                    let revision = (item.source.parser_version, item.source.input_revision);
                    local
                        .get(&item.source.file_sha256)
                        .is_none_or(|version| *version < revision)
                        && latest.get(&item.source.file_sha256) == Some(&revision)
                });
                active.entry(field).or_default().extend(candidates);
            }
        }
    }
    let rejected = rejected_sources(conn, id)?;
    inputs.retain(|_, fields| {
        fields.retain(|_, candidates| {
            candidates.retain(|item| !rejected.contains(&item.source.file_sha256));
            !candidates.is_empty()
        });
        !fields.is_empty()
    });
    Ok(())
}

pub(super) fn rejected_sources(conn: &Connection, id: &str) -> Result<BTreeSet<String>> {
    Ok(conn.prepare("SELECT s.file_sha256 FROM analytics_sync_sources s WHERE s.publication_id=?1 AND
        (s.active=0 OR EXISTS(SELECT 1 FROM analytics_sync_sources n WHERE n.account_id=s.account_id AND n.file_sha256=s.file_sha256
          AND n.publication_id<>s.publication_id AND (n.revision>s.revision OR (n.revision=s.revision AND n.active=1))))")?
        .query_map([id],|row|row.get::<_,String>(0))?.collect::<rusqlite::Result<_>>()?)
}

pub(super) fn remote_account_inputs(conn: &Connection, id: &str) -> Result<Inputs> {
    let mut inputs = Inputs::new();
    if let Some(packets) = remote_packets(conn, ACCOUNT, id)? {
        unpack(packets, &mut inputs)?;
    }
    Ok(inputs)
}

pub(super) fn remote_decisions(
    conn: &Connection,
    id: &str,
    article: bool,
) -> Result<BTreeMap<(Key, String), Decision>> {
    let mut decisions = BTreeMap::new();
    if let Some(packets) = remote_packets(conn, if article { PUBLICATION } else { ACCOUNT }, id)? {
        for packet in packets {
            for fact in packet.facts {
                for (field, (_, index)) in &fact.values {
                    let selected = packet
                        .evidence
                        .get(*index)
                        .ok_or_else(bad)?
                        .file_sha256
                        .clone();
                    decisions.insert(
                        (fact.key.clone(), field.clone()),
                        Decision {
                            revision: String::new(),
                            selected,
                            status: "baseline".into(),
                            resolved_at: None,
                            version: 0,
                        },
                    );
                }
                for (field, conflict) in fact.conflicts {
                    let (_, index) = fact.values.get(&field).ok_or_else(bad)?;
                    let selected = packet
                        .evidence
                        .get(*index)
                        .ok_or_else(bad)?
                        .file_sha256
                        .clone();
                    decisions.insert(
                        (fact.key.clone(), field),
                        Decision {
                            revision: conflict.revision,
                            selected,
                            status: conflict.status,
                            resolved_at: None,
                            version: conflict.version,
                        },
                    );
                }
            }
        }
    }
    Ok(decisions)
}

pub(super) fn require_history(conn: &Connection, id: &str) -> Result<()> {
    let packets = remote_packets(conn, PUBLICATION, id)?
        .ok_or_else(|| AppError::new("ANALYTICS_HISTORY", "同步报表尚未接收完整，请稍后重试"))?;
    let rejected = rejected_sources(conn, id)?;
    let mut stmt=conn.prepare("SELECT EXISTS(SELECT 1 FROM analytics_imports WHERE publication_id=?1 AND file_sha256=?2 AND status='matched')")?;
    let mut sources = conn
        .prepare(
            "SELECT file_sha256 FROM analytics_sync_sources WHERE publication_id=?1 AND active=1",
        )?
        .query_map([id], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<BTreeSet<_>>>()?;
    sources.extend(
        packets
            .into_iter()
            .flat_map(|packet| packet.evidence)
            .map(|source| source.file_sha256),
    );
    for hash in sources {
        if !rejected.contains(&hash)
            && !stmt.query_row(params![id, hash], |row| row.get::<_, bool>(0))?
        {
            return Err(AppError::new(
                "ANALYTICS_HISTORY",
                "当前设备缺少部分原报表，请在导入原报表的设备执行重算，或补导原报表",
            ));
        }
    }
    Ok(())
}

pub(super) fn require_follower_history(conn: &Connection, account: &str) -> Result<()> {
    if conn.query_row("SELECT EXISTS(SELECT 1 FROM analytics_sync_sources s WHERE s.account_id=?1
        AND s.publication_id='account:'||?1 AND s.active=1 AND s.file_sha256 NOT LIKE 'manual:%' AND NOT EXISTS(
            SELECT 1 FROM analytics_imports i WHERE i.account_id=s.account_id AND i.file_sha256=s.file_sha256
                AND i.report_type='wechat_fans' AND i.status='matched'))",[account],|row|row.get::<_,bool>(0))? {
        return Err(AppError::new("ANALYTICS_HISTORY","当前设备缺少部分粉丝原报表，请在导入原报表的设备执行重算，或补导原报表"));
    }
    Ok(())
}

fn scoped_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn validate(kind: &str, id: &str, packet: &Packet) -> Result<()> {
    let publication = packet.publication_id.as_deref();
    let root = matches!(kind, ACCOUNT | PUBLICATION);
    let owner = publication.unwrap_or(&packet.account_id);
    if !scoped_id(&packet.account_id)
        || !scoped_id(owner)
        || (matches!(kind, PUBLICATION | PUBLICATION_MONTH) != publication.is_some())
        || (root && (owner != id || packet.partition.is_some() || !packet.identity.is_object()))
        || (!root
            && packet
                .partition
                .as_ref()
                .is_none_or(|partition| chunk_id(owner, partition) != id))
        || (!root
            && (!packet.identity.is_null()
                || packet.chunks.is_some()
                || !packet.bindings.is_empty()))
        || (kind == ACCOUNT && (!packet.facts.is_empty() || packet.chunks.is_some()))
    {
        return Err(bad());
    }
    if let Some(chunks) = &packet.chunks
        && (kind != PUBLICATION
            || !packet.facts.is_empty()
            || chunks.len() > 255
            || chunks.iter().any(|key| !scoped_id(key))
            || chunks.windows(2).any(|pair| pair[0] >= pair[1]))
    {
        return Err(bad());
    }
    for entry in &packet.facts {
        if entry.key.start.parse::<chrono::NaiveDate>().is_err()
            || entry.key.end.parse::<chrono::NaiveDate>().is_err()
            || entry.key.start > entry.key.end
            || entry.key.end.len() != 10
            || entry.key.start.len() != 10
            || (kind == ACCOUNT_MONTH && entry.key.kind != "account_daily")
            || (kind != ACCOUNT_MONTH
                && !matches!(
                    entry.key.kind.as_str(),
                    "daily" | "summary" | "conversion" | "audience"
                ))
            || packet
                .partition
                .as_ref()
                .is_some_and(|part| !entry.key.end.starts_with(part))
            || entry
                .values
                .values()
                .any(|(_, i)| *i >= packet.evidence.len())
            || entry.conflicts.values().any(|metric| {
                metric
                    .candidates
                    .iter()
                    .any(|(_, i)| *i >= packet.evidence.len())
            })
        {
            return Err(bad());
        }
    }
    Ok(())
}

fn apply_account(conn: &Connection, id: &str, packet: &Packet) -> Result<()> {
    let name = packet.identity["name"]
        .as_str()
        .filter(|name| !name.trim().is_empty() && name.chars().count() <= 100)
        .ok_or_else(bad)?;
    let key = packet.identity["externalKey"].as_str();
    let timestamp = packet.identity["createdAt"].as_i64().ok_or_else(bad)?;
    if let Some(key) = key {
        let conflicting: Option<String> = conn
            .query_row(
                "SELECT id FROM analytics_accounts WHERE wechat_account_key=?1 AND id<>?2",
                params![key, id],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(local) = conflicting {
            let remote: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_revisions WHERE entity_type=?1 AND entity_id=?2)",
                params![ACCOUNT, local],
                |row| row.get(0),
            )?;
            let occupied: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM analytics_accounts WHERE id=?1)",
                [id],
                |row| row.get(0),
            )?;
            if occupied || remote {
                return Err(AppError::new(
                    "ANALYTICS_IDENTITY",
                    "同一微信账号已有两个已同步档案，需要确认账号归属",
                ));
            }
            conn.execute_batch("PRAGMA defer_foreign_keys=ON")?;
            conn.execute(
                "UPDATE analytics_accounts SET id=?2 WHERE id=?1",
                params![local, id],
            )?;
            for table in [
                "analytics_publications",
                "analytics_imports",
                "analytics_account_daily",
                "analytics_account_conflicts",
                "analytics_manual_followers",
                "analytics_sync_sources",
                "analytics_sync_received",
            ] {
                conn.execute(
                    &format!("UPDATE {table} SET account_id=?2 WHERE account_id=?1"),
                    params![local, id],
                )?;
            }
            conn.execute(
                "UPDATE analytics_sync_sources SET publication_id='account:'||?2
                WHERE account_id=?2 AND publication_id='account:'||?1",
                params![local, id],
            )?;
            conn.execute(
                "DELETE FROM analytics_sync_pending WHERE owner_type='account' AND owner_id=?1",
                [&local],
            )?;
            conn.execute("DELETE FROM sync_dirty WHERE (entity_type,entity_id) IN (SELECT entity_type,entity_id
                FROM analytics_sync_outgoing WHERE account_id=?1)",[&local])?;
            conn.execute("DELETE FROM analytics_sync_outgoing WHERE account_id=?1 AND publication_id IS NULL",[&local])?;
            conn.execute(
                "DELETE FROM sync_dirty WHERE entity_type=?1 AND entity_id=?2",
                params![ACCOUNT, local],
            )?;
            conn.execute("INSERT OR IGNORE INTO analytics_sync_pending SELECT 'publication',id,NULL FROM analytics_publications WHERE account_id=?1",[id])?;
        }
    }
    conn.execute("INSERT INTO analytics_accounts(id,name,wechat_account_key,created_at) VALUES(?1,?2,?3,?4)
       ON CONFLICT DO UPDATE SET name=excluded.name,wechat_account_key=COALESCE(excluded.wechat_account_key,wechat_account_key)
       WHERE name<>excluded.name OR (excluded.wechat_account_key IS NOT NULL AND wechat_account_key IS NOT excluded.wechat_account_key)",
       params![id,name,key,timestamp])?;
    mark_account(conn, id)
}

fn apply_publication(conn: &Connection, id: &str, packet: &Packet) -> Result<()> {
    let title = packet.identity["title"]
        .as_str()
        .filter(|title| !title.trim().is_empty())
        .ok_or_else(bad)?;
    let url = packet.identity["url"].as_str().ok_or_else(bad)?;
    let date = packet.identity["publishedOn"].as_str();
    if date.is_some_and(|date| date.parse::<chrono::NaiveDate>().is_err()) {
        return Err(bad());
    }
    let url_key = crate::content::publication::article_url(url).ok_or_else(bad)?;
    if packet.identity["urlKey"].as_str() != Some(&url_key) {
        return Err(bad());
    }
    let revision = packet.identity["identityRevision"]
        .as_i64()
        .filter(|version| *version > 0)
        .ok_or_else(bad)?;
    let external_key = url_key
        .starts_with("https://mp.weixin.qq.com/s?")
        .then_some(&url_key);
    if let Some(key) = external_key {
        let conflicting:Option<String>=conn.query_row("SELECT id FROM analytics_publications WHERE account_id=?1 AND external_key=?2 AND id<>?3",
            params![packet.account_id,key,id],|row|row.get(0)).optional()?;
        if let Some(local) = conflicting {
            let remote: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM sync_revisions WHERE entity_type=?1 AND entity_id=?2)",
                params![PUBLICATION, local],
                |row| row.get(0),
            )?;
            let occupied: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM analytics_publications WHERE id=?1)",
                [id],
                |row| row.get(0),
            )?;
            if occupied || remote {
                return Err(AppError::new(
                    "ANALYTICS_IDENTITY",
                    "同一微信文章已有两条已同步发布记录，需要确认发布关联",
                ));
            }
            conn.execute_batch("PRAGMA defer_foreign_keys=ON")?;
            conn.execute(
                "UPDATE analytics_publications SET id=?2 WHERE id=?1",
                params![local, id],
            )?;
            for table in [
                "analytics_imports",
                "analytics_article_facts",
                "analytics_conflicts",
                "analytics_sync_sources",
            ] {
                conn.execute(
                    &format!("UPDATE {table} SET publication_id=?2 WHERE publication_id=?1"),
                    params![local, id],
                )?;
            }
            conn.execute(
                "DELETE FROM analytics_sync_pending WHERE owner_type='publication' AND owner_id=?1",
                [&local],
            )?;
            conn.execute("DELETE FROM sync_dirty WHERE (entity_type,entity_id) IN (SELECT entity_type,entity_id
                FROM analytics_sync_outgoing WHERE publication_id=?1)",[&local])?;
            conn.execute(
                "DELETE FROM analytics_sync_outgoing WHERE publication_id=?1",
                [&local],
            )?;
            conn.execute(
                "DELETE FROM sync_dirty WHERE entity_type=?1 AND entity_id=?2",
                params![PUBLICATION, local],
            )?;
        }
    }
    let current:Option<(i64,Option<String>,String,String)>=conn.query_row(
        "SELECT identity_revision,published_on,url_key,account_id FROM analytics_publications WHERE id=?1",
        [id],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?))).optional()?;
    if let Some((version, old_date, old_key, old_account)) = &current
        && (*version == revision && (old_date.as_deref() != date || old_key != &url_key)
            || old_account != &packet.account_id)
    {
        return Err(AppError::new(
            "ANALYTICS_IDENTITY",
            "多台设备修改了同一条发布记录的身份或日期",
        ));
    }
    conn.execute("INSERT INTO analytics_publications(id,account_id,entry_id,published_title,published_url,url_key,external_key,published_on,identity_revision,synced_entry_id)
        VALUES(?1,?2,(SELECT id FROM entries WHERE id=?3 AND purged_at IS NULL),?4,?5,?6,?7,?8,?9,?3)
        ON CONFLICT DO UPDATE SET entry_id=excluded.entry_id,published_title=excluded.published_title,
        published_url=excluded.published_url,url_key=excluded.url_key,external_key=excluded.external_key,
        published_on=excluded.published_on,identity_revision=excluded.identity_revision,synced_entry_id=excluded.synced_entry_id
        WHERE excluded.identity_revision>=identity_revision",params![id,packet.account_id,packet.identity["entryId"].as_str(),
            title,url,url_key,external_key,date,revision])?;
    if packet.chunks.is_some() {
        conn.execute(
            "INSERT INTO analytics_sync_layouts VALUES(?1,1) ON CONFLICT DO UPDATE SET split=1",
            [id],
        )?;
    }
    Ok(())
}

pub(crate) type Materialize = BTreeSet<(String, bool)>;

pub(crate) fn receive(
    conn: &Connection,
    kind: &str,
    id: &str,
    payload: &Value,
    deleted: bool,
    affected: &mut Materialize,
) -> Result<()> {
    let prior:Option<(String,Option<String>)>=conn.query_row(
        "SELECT account_id,publication_id FROM analytics_sync_received WHERE entity_type=?1 AND entity_id=?2",
        params![kind,id],|row|Ok((row.get(0)?,row.get(1)?))).optional()?;
    if deleted {
        conn.execute(
            "DELETE FROM analytics_sync_quarantine WHERE entity_type=?1 AND entity_id=?2",
            params![kind, id],
        )?;
        conn.execute("DELETE FROM sync_issues WHERE entity_type=?1 AND entity_id=?2 AND code='analytics_identity'",params![kind,id])?;
        conn.execute(
            "DELETE FROM analytics_sync_received WHERE entity_type=?1 AND entity_id=?2",
            params![kind, id],
        )?;
        if kind == PUBLICATION {
            conn.execute("UPDATE analytics_imports SET status='revoked',publication_id=NULL WHERE publication_id=?1",[id])?;
            conn.execute("DELETE FROM analytics_publications WHERE id=?1", [id])?;
            conn.execute(
                "DELETE FROM analytics_sync_received WHERE publication_id=?1",
                [id],
            )?;
            conn.execute(
                "DELETE FROM analytics_sync_outgoing WHERE publication_id=?1",
                [id],
            )?;
            conn.execute(
                "DELETE FROM sync_dirty WHERE entity_type=?1 AND entity_id=?2",
                params![kind, id],
            )?;
        } else if kind == ACCOUNT {
            return Err(bad());
        } else if let Some((account, publication)) = prior {
            let article = publication.is_some();
            affected.insert((publication.unwrap_or(account), article));
        }
        return Ok(());
    }
    let packet: Packet = serde_json::from_value(payload.clone()).map_err(|_| bad())?;
    validate(kind, id, &packet)?;
    let dependency = if kind == PUBLICATION_MONTH {
        packet.publication_id.as_ref().map(|id| (PUBLICATION, id))
    } else if kind != ACCOUNT {
        Some((ACCOUNT, &packet.account_id))
    } else {
        None
    };
    if let Some((dependency_kind, dependency_id)) = dependency {
        let reason:Option<String>=conn.query_row("SELECT reason FROM analytics_sync_quarantine WHERE entity_type=?1 AND entity_id=?2",
            params![dependency_kind,dependency_id],|row|row.get(0)).optional()?;
        if let Some(reason) = reason {
            return quarantine(conn, kind, id, payload, &reason);
        }
    }
    if matches!(kind, ACCOUNT | PUBLICATION) {
        conn.execute_batch("SAVEPOINT analytics_identity")?;
        let update = if kind == ACCOUNT {
            apply_account(conn, id, &packet)
        } else {
            apply_publication(conn, id, &packet)
        };
        if let Err(error) = update {
            conn.execute_batch("ROLLBACK TO analytics_identity; RELEASE analytics_identity")?;
            if error.code() != "ANALYTICS_IDENTITY" {
                return Err(error);
            }
            return quarantine(conn, kind, id, payload, &error.to_string());
        }
        conn.execute_batch("RELEASE analytics_identity")?;
    }
    conn.execute(
        "DELETE FROM analytics_sync_quarantine WHERE entity_type=?1 AND entity_id=?2",
        params![kind, id],
    )?;
    conn.execute("DELETE FROM sync_issues WHERE entity_type=?1 AND entity_id=?2 AND code='analytics_identity'",params![kind,id])?;
    store_remote(conn, kind, id, &packet)?;
    if kind == PUBLICATION || kind == ACCOUNT {
        let scope = packet
            .publication_id
            .clone()
            .unwrap_or_else(|| format!("account:{}", packet.account_id));
        for (hash, revision, active) in &packet.bindings {
            if hash.is_empty() || hash.len() > 128 || *revision <= 0 {
                return Err(bad());
            }
            conn.execute("INSERT INTO analytics_sync_sources VALUES(?1,?2,?3,?4,?5) ON CONFLICT DO UPDATE
                SET revision=excluded.revision,active=excluded.active WHERE excluded.revision>revision
                   OR (excluded.revision=revision AND excluded.active<active)",
                params![packet.account_id,hash,scope,revision,active])?;
            if kind == PUBLICATION {
                let others=conn.prepare("SELECT publication_id FROM analytics_sync_sources WHERE account_id=?1 AND file_sha256=?2
                    AND publication_id<>?3 AND revision<=?4 AND active=1")?
                    .query_map(params![packet.account_id,hash,scope,revision],|row|row.get::<_,String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                for other in others {
                    affected.insert((other, true));
                }
            }
        }
    }
    if let Some(publication) = packet.publication_id {
        affected.insert((publication, true));
    } else {
        affected.insert((packet.account_id, false));
    }
    Ok(())
}

fn quarantine(
    conn: &Connection,
    kind: &str,
    id: &str,
    payload: &Value,
    reason: &str,
) -> Result<()> {
    conn.execute(
        "INSERT INTO analytics_sync_quarantine VALUES(?1,?2,?3,?4) ON CONFLICT DO UPDATE
        SET payload=excluded.payload,reason=excluded.reason",
        params![kind, id, encode(payload)?, reason],
    )?;
    if matches!(kind, ACCOUNT | PUBLICATION) {
        conn.execute("INSERT INTO sync_issues(entity_type,entity_id,generation,reason,code)
            VALUES(?1,?2,COALESCE((SELECT generation FROM sync_dirty WHERE entity_type=?1 AND entity_id=?2),-1),?3,'analytics_identity')
            ON CONFLICT DO UPDATE SET generation=excluded.generation,reason=excluded.reason,code=excluded.code",
            params![kind,id,reason])?;
        conn.execute(
            "DELETE FROM analytics_sync_pending WHERE owner_type=?1 AND owner_id=?2",
            params![
                if kind == ACCOUNT {
                    "account"
                } else {
                    "publication"
                },
                id
            ],
        )?;
    }
    Ok(())
}

pub(crate) fn acknowledged(
    conn: &Connection,
    kind: &str,
    id: &str,
    payload: Option<&Value>,
    deleted: bool,
) -> Result<()> {
    if deleted {
        conn.execute(
            "DELETE FROM analytics_sync_received WHERE entity_type=?1 AND entity_id=?2",
            params![kind, id],
        )?;
    } else if let Some(payload) = payload {
        let packet: Packet = serde_json::from_value(payload.clone()).map_err(|_| bad())?;
        store_remote(conn, kind, id, &packet)?;
    }
    Ok(())
}

fn store_remote(conn: &Connection, kind: &str, id: &str, packet: &Packet) -> Result<()> {
    conn.execute("INSERT INTO analytics_sync_received VALUES(?1,?2,?3,?4,?5) ON CONFLICT DO UPDATE
        SET account_id=excluded.account_id,publication_id=excluded.publication_id,payload=excluded.payload",
        params![kind,id,packet.account_id,packet.publication_id,encode(&packet)?])?;
    Ok(())
}

pub(crate) fn materialize(conn: &Connection, affected: &mut Materialize) -> Result<()> {
    for (id, article) in std::mem::take(affected) {
        if article {
            if remote_packets(conn, PUBLICATION, &id)?.is_some()
                && conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM analytics_publications WHERE id=?1)",
                    [&id],
                    |row| row.get::<_, bool>(0),
                )?
            {
                facts::rebuild(conn, &id)?;
                mark_publications(conn, &[&id])?;
            }
        } else {
            super::followers::rebuild(conn, &id)?;
            mark_account(conn, &id)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analytics::{importer, query, repository};
    use crate::db::Workspace;

    fn article_fixture(
        db: &Workspace,
        periods: &[(importer::Section, &str)],
    ) -> (String, repository::PreparedImport) {
        let mut report = decode::<importer::Report>(
            &json!({
                "title":"文章", "template":"fixture",
                "summary":{"period":null,"data":{"read_users":10}},
                "conversion":{"period":null,"data":{"delivered_users":20}},
                "daily":{"period":{"start":"2026-10-01","end":"2026-10-02"},"data":[
                    {"date":"2026-10-01","source":"全部","metrics":{"read_users":4}},
                    {"date":"2026-10-02","source":"全部","metrics":{"read_users":6}}
                ]},
                "audiences":{
                    "gender":{"period":null,"data":{"男":{"ratio":0.6},"女":{"ratio":0.4}}},
                    "age":{"period":null,"data":{"26-35岁":{"ratio":0.5}}},
                    "region":{"period":null,"data":{"广东省":{"ratio":0.3}}}
                }
            })
            .to_string(),
        )
        .unwrap();
        for (section, end) in periods {
            let period = Some(importer::Period {
                start: "2026-10-01".parse().unwrap(),
                end: end.parse().unwrap(),
            });
            match section {
                importer::Section::Summary => report.summary.period = period,
                importer::Section::Conversion => {
                    report.conversion.as_mut().unwrap().period = period
                }
                _ => report.audiences.get_mut(section).unwrap().period = period,
            }
        }
        let file = repository::PreparedImport::try_from(importer::ImportFile {
            sha256: importer::digest(encode(&report).unwrap().as_bytes()),
            report,
        })
        .unwrap();
        let import = db.write_analytics(|tx| {
            tx.execute_batch("INSERT INTO analytics_accounts(id,name,created_at) VALUES('acct','公众号',0);
                INSERT INTO analytics_publications(id,account_id,published_title,published_url,url_key,published_on)
                VALUES('pub','acct','文章','https://mp.weixin.qq.com/s/test','https://mp.weixin.qq.com/s/test','2026-10-01');")?;
            let staged = repository::stage_file(tx, Some("acct"), "报表.xls", &file)?;
            let import = repository::bind(tx, &staged.id, "acct", None, &repository::Binding::Publication {
                id: "pub".into(), identity_revision: repository::publication(tx, "pub")?.identity_revision,
            })?;
            mark_account(tx, "acct")?;
            Ok(import)
        }).unwrap();
        (import.id, file)
    }

    fn exchange(source: &Workspace, target: &Workspace) {
        let packets = transfers(source);
        target
            .write_analytics(|tx| {
                let mut affected = Materialize::new();
                for ((kind, id), packet) in &packets {
                    receive(tx, kind, id, packet, false, &mut affected)?;
                }
                materialize(tx, &mut affected)
            })
            .unwrap();
    }

    #[test]
    fn synchronized_article_reconstructs_blocks_with_independent_periods() {
        let dir = tempfile::tempdir().unwrap();
        let source = Workspace::open(&dir.path().join("source.db")).unwrap();
        let target = Workspace::open(&dir.path().join("target.db")).unwrap();
        article_fixture(
            &source,
            &[
                (importer::Section::Summary, "2026-10-02"),
                (importer::Section::Conversion, "2026-10-30"),
                (importer::Section::Gender, "2026-10-03"),
                (importer::Section::Age, "2026-10-04"),
                (importer::Section::Region, "2026-10-05"),
            ],
        );
        exchange(&source, &target);
        target
            .read(|conn| {
                assert_eq!(
                    conn.query_row("SELECT count(*) FROM analytics_imports", [], |row| row
                        .get::<_, i64>(0))?,
                    0
                );
                let compact = query::article_detail(conn, "pub", None, false)?;
                let compact_report = compact.report.unwrap();
                assert!(compact_report.audiences.is_empty());
                assert_eq!(
                    compact_report
                        .conversion
                        .unwrap()
                        .period
                        .unwrap()
                        .end
                        .to_string(),
                    "2026-10-30"
                );
                let report = query::article_detail(conn, "pub", None, true)?
                    .report
                    .unwrap();
                assert_eq!(report.summary.period.unwrap().end.to_string(), "2026-10-02");
                let conversion = report.conversion.as_ref().unwrap();
                assert_eq!(conversion.period.unwrap().end.to_string(), "2026-10-30");
                assert_eq!(
                    conversion.data["delivered_users"],
                    Some(MetricValue::Integer(20))
                );
                assert_eq!(report.audiences.len(), 3);
                for (section, end, bucket, ratio) in [
                    (importer::Section::Gender, "2026-10-03", "男", 0.6),
                    (importer::Section::Age, "2026-10-04", "26-35岁", 0.5),
                    (importer::Section::Region, "2026-10-05", "广东省", 0.3),
                ] {
                    let block = &report.audiences[&section];
                    assert_eq!(block.period.unwrap().end.to_string(), end);
                    assert_eq!(
                        block.data[bucket]["ratio"],
                        Some(MetricValue::Decimal(ratio))
                    );
                }
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn confirming_and_reparsing_preserve_unchanged_facts_on_another_device() {
        let dir = tempfile::tempdir().unwrap();
        let source = Workspace::open(&dir.path().join("source.db")).unwrap();
        let target = Workspace::open(&dir.path().join("target.db")).unwrap();
        let (import, file) = article_fixture(&source, &[]);
        let period = importer::Period {
            start: "2026-10-01".parse().unwrap(),
            end: "2026-10-02".parse().unwrap(),
        };
        exchange(&source, &target);
        for (index, section) in [
            importer::Section::Summary,
            importer::Section::Conversion,
            importer::Section::Gender,
            importer::Section::Age,
            importer::Section::Region,
        ]
        .into_iter()
        .enumerate()
        {
            source
                .write_analytics(|tx| {
                    repository::confirm_period(tx, &import, section, Some(period), None)
                })
                .unwrap();
            exchange(&source, &target);
            let detail = target
                .read(|conn| query::article_detail(conn, "pub", None, true))
                .unwrap();
            assert_eq!(
                detail.daily.len(),
                2,
                "daily trends after confirming {section:?}"
            );
            assert_eq!(
                detail.report.unwrap().summary.data["read_users"],
                Some(MetricValue::Integer(10))
            );
            source
                .read(|conn| {
                    let mut stmt = conn.prepare(
                        "SELECT provenance FROM analytics_article_facts WHERE publication_id='pub'",
                    )?;
                    for row in stmt.query_map([], |row| row.get::<_, String>(0))? {
                        for provenance in decode::<BTreeMap<String, Source>>(&row?)?.values() {
                            assert_eq!(
                                provenance.input_revision,
                                index as i64 + 1,
                                "provenance after {section:?}"
                            );
                        }
                    }
                    Ok(())
                })
                .unwrap();
        }
        let before = target
            .read(|conn| query::article_detail(conn, "pub", None, true))
            .unwrap();
        source
            .write_analytics(|tx| repository::reparse(tx, &import, &file))
            .unwrap();
        exchange(&source, &target);
        let after = target
            .read(|conn| query::article_detail(conn, "pub", None, true))
            .unwrap();
        assert_eq!(
            serde_json::to_value(before).unwrap(),
            serde_json::to_value(after).unwrap()
        );
        source
            .write_analytics(|tx| {
                let before: i64 = tx.query_row("SELECT total_changes()", [], |row| row.get(0))?;
                facts::rebuild(tx, "pub")?;
                let after: i64 = tx.query_row("SELECT total_changes()", [], |row| row.get(0))?;
                assert_eq!(before, after, "unchanged rebuild must not rewrite facts");
                Ok(())
            })
            .unwrap();
    }

    fn transfers(db: &Workspace) -> Vec<((String, String), Value)> {
        db.write_analytics(|tx| {
            while tx.query_row("SELECT EXISTS(SELECT 1 FROM analytics_sync_pending)",[],|row|row.get::<_,bool>(0))? {
                stage_pending(tx)?;
            }
            let mut stmt=tx.prepare("SELECT entity_type,entity_id,payload FROM analytics_sync_outgoing
                ORDER BY CASE entity_type WHEN 'analytics_account' THEN 0 WHEN 'analytics_publication' THEN 1 ELSE 2 END,entity_id")?;
            let mut result=Vec::new();
            for row in stmt.query_map([],|row|Ok(((row.get(0)?,row.get(1)?),row.get::<_,String>(2)?)))? {
                let (key,payload)=row?;
                result.push((key,decode(&payload)?));
            }
            Ok(result)
        }).unwrap()
    }

    #[test]
    fn third_peer_can_resolve_source_binding_without_raw_files() {
        let dir = tempfile::tempdir().unwrap();
        let db = Workspace::open(&dir.path().join("third.db")).unwrap();
        let key = Key {
            kind: "daily".into(),
            end: "2026-10-02".into(),
            start: "2026-10-02".into(),
            dimension: String::new(),
            bucket: String::new(),
        };
        let packet = |id, title| {
            encode(&Packet {
            account_id:"acct".into(),publication_id:Some(id),
            identity:json!({"title":title,"url":format!("https://mp.weixin.qq.com/s/{title}"),
                "urlKey":format!("https://mp.weixin.qq.com/s/{title}"),"publishedOn":"2026-10-01","identityRevision":1}),
            evidence:vec![Source {file_sha256:"report-hash".into(),parser_version:1,input_revision:0,coverage_end:Some("2026-10-02".into())}],
            bindings:vec![("report-hash".into(),1,true)],
            facts:vec![Fact {key:key.clone(),values:BTreeMap::from([("read_users".into(),(super::super::importer::Value::Integer(9),0))]),
                conflicts:BTreeMap::new()}],
            ..Packet::default()
        }).unwrap()
        };
        db.write_analytics(|tx| {
            let mut affected = Materialize::new();
            let account = Packet {
                account_id: "acct".into(),
                identity: json!({"name":"公众号","createdAt":0}),
                ..Packet::default()
            };
            receive(
                tx,
                ACCOUNT,
                "acct",
                &serde_json::to_value(account).unwrap(),
                false,
                &mut affected,
            )?;
            for (id, title) in [("pub-a", "article-a"), ("pub-b", "article-b")] {
                receive(
                    tx,
                    PUBLICATION,
                    id,
                    &decode(&packet(id.into(), title))?,
                    false,
                    &mut affected,
                )?;
            }
            materialize(tx, &mut affected)
        })
        .unwrap();
        assert_eq!(
            transfers(&db)
                .iter()
                .filter(|((kind, _), _)| kind == PUBLICATION)
                .count(),
            0
        );
        db.write_analytics(|tx| {
            assert_eq!(facts::list(tx, "acct", 0)?.len(), 1);
            let count =
                tx.query_row("SELECT COUNT(*) FROM analytics_article_facts", [], |row| {
                    row.get::<_, i64>(0)
                })?;
            assert_eq!(count, 0);
            resolve_source_binding(tx, "acct", "report-hash", "1", "pub-b")
        })
        .unwrap();
        let output = transfers(&db);
        let winner = output
            .iter()
            .find(|((kind, id), _)| kind == PUBLICATION && id == "pub-b")
            .unwrap();
        assert_eq!(winner.1["facts"][0]["values"]["read_users"][0], 9);
        let loser = output
            .iter()
            .find(|((kind, id), _)| kind == PUBLICATION && id == "pub-a")
            .unwrap();
        assert_eq!(loser.1["bindings"][0], json!(["report-hash", 2, false]));
        assert!(loser.1["facts"].as_array().unwrap().is_empty());
    }

    #[test]
    fn conflicting_account_is_quarantined_without_rejecting_the_sync_group() {
        let dir = tempfile::tempdir().unwrap();
        let db = Workspace::open(&dir.path().join("quarantine.db")).unwrap();
        db.write_analytics(|tx| {
            let mut affected=Materialize::new();
            tx.execute_batch("INSERT INTO analytics_accounts(id,name,wechat_account_key,created_at) VALUES('one','原档案','wx',0);
                INSERT INTO sync_revisions(entity_type,entity_id,revision,deleted) VALUES('analytics_account','one',1,0)")?;
            let account=Packet {account_id:"two".into(),identity:json!({"name":"重复档案","externalKey":"wx","createdAt":0}),..Packet::default()};
            receive(tx,ACCOUNT,"two",&serde_json::to_value(account).unwrap(),false,&mut affected)?;
            let quarantine=tx.query_row("SELECT COUNT(*) FROM analytics_sync_quarantine",[],|row|row.get::<_,i64>(0))?;
            assert_eq!(quarantine,1);
            assert!(affected.is_empty());
            Ok(())
        }).unwrap();
    }

    #[test]
    fn month_layout_waits_for_all_parts_and_replay_keeps_one_fact() {
        let dir = tempfile::tempdir().unwrap();
        let a = Workspace::open(&dir.path().join("a.db")).unwrap();
        let b = Workspace::open(&dir.path().join("b.db")).unwrap();
        a.write_analytics(|tx| {
            tx.execute_batch(r#"
                INSERT INTO analytics_accounts(id,name,created_at) VALUES('acct','公众号',0);
                INSERT INTO analytics_publications
                    (id,account_id,published_title,published_url,url_key,published_on)
                VALUES('pub','acct','文章','https://mp.weixin.qq.com/s/test','https://mp.weixin.qq.com/s/test','2026-10-01');
                WITH RECURSIVE days(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM days WHERE n<54),
                 channels(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM channels WHERE n<17)
                INSERT INTO analytics_article_facts
                SELECT 'pub','daily',date('2026-10-01',printf('+%d days',days.n)),
                  date('2026-10-01',printf('+%d days',days.n)),'channel'||channels.n,'',
                  '{"read_users":1283,"read_count":1621,"share_users":92,"share_count":100}',
                  json_object('read_users',json_object('fileSha256','aaa','parserVersion',1,'coverageEnd','2026-11-24'),
                     'read_count',json_object('fileSha256','aaa','parserVersion',1,'coverageEnd','2026-11-24'),
                     'share_users',json_object('fileSha256','aaa','parserVersion',1,'coverageEnd','2026-11-24'),
                     'share_count',json_object('fileSha256','aaa','parserVersion',1,'coverageEnd','2026-11-24')),
                  '[]' FROM days CROSS JOIN channels;
            "#)?;
            Ok(())
        }).unwrap();
        let packets = transfers(&a);
        assert!(packets.len() > 3);
        let root = packets
            .iter()
            .find(|((kind, _), _)| kind == PUBLICATION)
            .unwrap();
        assert!(root.1["chunks"].as_array().unwrap().len() > 1);
        assert!(
            packets
                .iter()
                .all(|(_, packet)| encode(packet).unwrap().len() <= TARGET)
        );
        let send = |packets: &[((String, String), Value)]| {
            b.write_analytics(|tx| {
                let mut affected = Materialize::new();
                for ((kind, id), packet) in packets {
                    receive(tx, kind, id, packet, false, &mut affected)?;
                }
                materialize(tx, &mut affected)
            })
            .unwrap()
        };
        let count = || {
            b.read(|conn| {
                Ok(
                    conn.query_row("SELECT COUNT(*) FROM analytics_article_facts", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                )
            })
            .unwrap()
        };
        send(&packets[..packets.len() - 1]);
        assert_eq!(count(), 0);
        send(&packets[packets.len() - 1..]);
        assert_eq!(count(), 990);
        send(&packets);
        assert_eq!(count(), 990);
        let imports = b
            .read(|conn| {
                Ok(
                    conn.query_row("SELECT COUNT(*) FROM analytics_imports", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                )
            })
            .unwrap();
        assert_eq!(imports, 0);
    }
}
