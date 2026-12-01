import { hashPattern, id, integer, invalid, SyncError } from "./protocol.js";
import { query, type Database, type Identity, type Statement } from "./storage.js";
import { checkIdentity, type Client } from "./sync.js";

export const IMAGE_GC_CAPABILITY = 1;
export const IMAGE_GC_WAIT_MS = 7 * 86400000;
export const IMAGE_GC_RECOVERY_MS = 30 * 86400000;

const authorized = `EXISTS(SELECT 1 FROM sync_identity s JOIN sync_devices d
 ON d.id=? AND d.token_hash=? AND d.revoked_at IS NULL WHERE s.instance_id=? AND s.epoch=? AND s.seed_status='ready')`;
const credentials = (client: Client) => [client.deviceId, client.tokenHash, client.instanceId, client.epoch] as const;
const unused = (alias = "image_gc_copies", liveHashes = "image_gc_live_hashes") => `${alias}.source_sha256 NOT IN(SELECT sha256 FROM ${liveHashes})
 AND ${alias}.created_epoch=(SELECT epoch FROM sync_identity)
 AND NOT EXISTS(SELECT 1 FROM image_gc_active_checkpoint_roots p WHERE p.sha256=${alias}.source_sha256)
 AND EXISTS(SELECT 1 FROM sync_entities a CROSS JOIN sync_entities r
  WHERE a.entity_type='asset' AND CAST(a.payload_json->>'$.sha256' AS TEXT)=${alias}.source_sha256
  AND r.entity_type='image_render' AND r.entity_id=substr(a.payload_json->>'$.sourceKey',14)
  AND a.payload_json->>'$.sourceKey'='image-render:'||r.entity_id
  AND r.payload_json->>'$.outputAssetId'=a.entity_id)`;
const unavailable = `c.state IN ('deleting','retired','restoring','expired','unknown') AND (
 (c.backend='private' AND EXISTS(SELECT 1 FROM image_gc_private_heads h WHERE h.sha256=c.source_sha256 AND h.copy_id=c.id))
 OR (c.backend='s3' AND NOT EXISTS(SELECT 1 FROM image_gc_jobs j WHERE j.copy_id=c.id AND j.restored_copy_id IS NOT NULL)))`;

type GcState = Identity & { active: number; revision: number; plan_revision: number; feed_revision: number;
  recovery_revision: number; checkpoint_revision: number; evaluated_at: number;
  planned_revision: number; planned_plan_revision: number; planned_cursor: number; next_plan_at: number; round_id: string; has_live_hashes: number };
const stateQuery = `SELECT s.*,g.revision,g.plan_revision,g.feed_revision,g.planned_revision,g.planned_plan_revision,
 g.planned_cursor,g.next_plan_at,g.round_id,g.recovery_revision,g.checkpoint_revision,g.evaluated_at,
 (g.live_hashes_json IS NOT NULL AND g.live_hashes_stamp=g.plan_revision||':'||g.evaluated_at) AS has_live_hashes,
 ${authorized} AS active FROM sync_watermarks s CROSS JOIN image_gc_state g`;
const needsPlan = `(g.live_hashes_json IS NULL OR g.live_hashes_stamp IS NOT g.plan_revision||':'||g.evaluated_at OR g.next_plan_at<=?)`;
const needsRound = `(g.planned_revision<>g.revision OR g.planned_cursor<>(SELECT head_cursor FROM sync_watermarks) OR ${needsPlan})`;
const feedTag = (state: GcState) => `"${state.instance_id}:${state.epoch}:${state.revision}:${state.plan_revision}:${state.feed_revision}:${state.head_cursor}:${state.round_id}:${state.recovery_revision}:${state.checkpoint_revision}:${state.evaluated_at}"`;
const dataTag = (state: GcState) => `${state.instance_id}:${state.epoch}:${state.plan_revision}:${state.feed_revision}`;
const expiryTag = (state: GcState) => `${state.instance_id}:${state.epoch}:${state.plan_revision}:${state.recovery_revision}:${state.checkpoint_revision}:${state.evaluated_at}`;

export async function gcExpiryRetained(db: Database, client: Client, jobId: string, timestamp: number) {
  const rows = await query(db, [`SELECT x.job_id FROM image_gc_expiry_checks x CROSS JOIN image_gc_state g
    WHERE x.job_id=? AND x.unreferenced=0 AND x.plan_revision=g.plan_revision AND x.recovery_revision=g.recovery_revision
      AND x.checkpoint_revision=g.checkpoint_revision AND x.evaluated_at=g.evaluated_at AND x.valid_until>? AND ${authorized}`,
    jobId, timestamp, ...credentials(client)]);
  return rows.length !== 0;
}

// Evaluate a retained job once per dependency snapshot, expiring the result at
// the next retention deadline. Checkpoint roots remain a fresh indexed check.
export function gcExpiryCheck(client: Client, jobId: string, timestamp: number): Statement {
  return [`WITH unchecked AS MATERIALIZED (
    SELECT g.* FROM image_gc_state g WHERE NOT EXISTS(
      SELECT 1 FROM image_gc_expiry_checks x WHERE x.job_id=? AND x.plan_revision=g.plan_revision
      AND x.recovery_revision=g.recovery_revision AND x.checkpoint_revision=g.checkpoint_revision AND x.evaluated_at=g.evaluated_at AND x.valid_until>?)
    ) INSERT INTO image_gc_expiry_checks(job_id,plan_revision,recovery_revision,checkpoint_revision,evaluated_at,valid_until,unreferenced)
    SELECT j.id,g.plan_revision,g.recovery_revision,g.checkpoint_revision,g.evaluated_at,
      MIN(g.next_plan_at,COALESCE((SELECT MIN(expires_at) FROM image_gc_jobs WHERE expires_at>?),9007199254740991)),
      CASE WHEN g.live_hashes_json IS NOT NULL AND g.live_hashes_stamp=g.plan_revision||':'||g.evaluated_at AND g.next_plan_at>?
        THEN NOT EXISTS(SELECT 1 FROM image_gc_live_hash_index WHERE sha256=c.source_sha256)
        ELSE NOT EXISTS(SELECT 1 FROM image_gc_live_hashes WHERE sha256=c.source_sha256) END
      AND NOT EXISTS(SELECT 1 FROM image_gc_recovery_hashes r WHERE r.sha256=c.source_sha256 AND r.origin_copy_id<>j.copy_id)
      AND NOT EXISTS(SELECT 1 FROM image_gc_active_checkpoint_roots p WHERE p.sha256=c.source_sha256)
    FROM unchecked g CROSS JOIN image_gc_jobs j CROSS JOIN image_gc_copies c ON c.id=j.copy_id
    WHERE j.id=? AND j.backup_verified=1 AND j.expires_at<=?
      AND EXISTS(SELECT 1 FROM sync_identity s JOIN sync_devices d ON d.id=? AND d.token_hash=? AND d.revoked_at IS NULL
        WHERE s.instance_id=? AND s.epoch=?)
    ON CONFLICT(job_id) DO UPDATE SET plan_revision=excluded.plan_revision,recovery_revision=excluded.recovery_revision,
      checkpoint_revision=excluded.checkpoint_revision,evaluated_at=excluded.evaluated_at,valid_until=excluded.valid_until,unreferenced=excluded.unreferenced`,
    jobId, timestamp, timestamp, timestamp, jobId, timestamp, ...credentials(client)];
}

async function requireClient(db: Database, client: Client) {
  const [row] = await query<GcState>(db, [stateQuery, ...credentials(client)]);
  checkIdentity(row, client);
  if (!row.active) throw new SyncError(401, "invalid_device");
  if (row.seed_status !== "ready") throw new SyncError(409, "workspace_not_ready");
  return row;
}

type Copy = {
  id: string; backend: "private" | "s3"; scope: string; object_key: string; generation: string;
  source_sha256: string; content_sha256: string; size_bytes: number; state: string; due_at: number | null;
};
type Round = { id: string; revision: number; cursor: number; candidates_json: string };

// Planning and its revision stamp commit atomically; another device can reuse the result.
export async function gcFeed(db: Database, client: Client, timestamp = Date.now(), ifNoneMatch?: string, knownData?: string, delta = false) {
  let state = await requireClient(db, client);
  if (!state.has_live_hashes || state.planned_revision !== state.revision || state.planned_plan_revision !== state.plan_revision
      || state.planned_cursor !== state.head_cursor || state.next_plan_at <= timestamp) {
    const roundId = crypto.randomUUID();
    await db.batch([
      [`UPDATE image_gc_state AS g SET evaluated_at=? WHERE ${needsPlan} AND ${authorized}`, timestamp, timestamp, ...credentials(client)],
      [`UPDATE image_gc_state AS g SET live_hashes_json=(SELECT json_group_array(sha256) FROM image_gc_live_hashes)
        WHERE ${needsPlan} AND ${authorized}`, timestamp, ...credentials(client)],
      [`WITH planning AS MATERIALIZED (
         SELECT 1 FROM image_gc_state g WHERE ${needsPlan} AND ${authorized}
       ), candidates AS MATERIALIZED (
         SELECT id,state,source_sha256,created_epoch FROM image_gc_copies WHERE state='waiting'
         UNION ALL
         SELECT id,state,source_sha256,created_epoch FROM image_gc_copies WHERE state='live' AND managed=1
       ), decisions AS MATERIALIZED (
         SELECT c.id,c.state,(${unused("c", "image_gc_live_hash_index")}) AS unreferenced
         FROM planning CROSS JOIN candidates c
       )
       UPDATE image_gc_copies SET state=CASE WHEN state='waiting' THEN 'live' ELSE 'waiting' END,
       due_at=CASE WHEN state='waiting' THEN NULL ELSE ? END WHERE id IN (
         SELECT id FROM decisions WHERE (state='waiting' AND NOT unreferenced) OR (state='live' AND unreferenced))`,
        timestamp, ...credentials(client), timestamp + IMAGE_GC_WAIT_MS],
      [`INSERT INTO image_gc_rounds(id,revision,cursor,candidates_json,created_at)
       SELECT ?,revision,head_cursor,COALESCE((SELECT json_group_array(json_object('id',id,'generation',generation,'sha256',source_sha256) ORDER BY id)
         FROM image_gc_copies WHERE state='waiting' AND managed=1),'[]'),?
       FROM image_gc_state g CROSS JOIN sync_watermarks s WHERE ${needsRound} AND ${authorized}
       AND NOT EXISTS(SELECT 1 FROM image_gc_rounds r WHERE r.id=g.round_id AND r.revision=g.revision AND r.cursor=s.head_cursor
         AND r.candidates_json=COALESCE((SELECT json_group_array(json_object('id',id,'generation',generation,'sha256',source_sha256) ORDER BY id)
           FROM image_gc_copies WHERE state='waiting' AND managed=1),'[]'))`, roundId, timestamp, timestamp, ...credentials(client)],
      [`UPDATE image_gc_state AS g SET planned_revision=revision,planned_plan_revision=plan_revision,
       live_hashes_stamp=plan_revision||':'||evaluated_at,
       planned_cursor=(SELECT head_cursor FROM sync_watermarks),
       round_id=COALESCE((SELECT id FROM image_gc_rounds WHERE id=?),round_id),
       next_plan_at=CASE WHEN ${needsPlan} THEN COALESCE((SELECT MIN(CAST(created_at AS INTEGER)+2592000000)
         FROM image_gc_render_assets WHERE CAST(created_at AS INTEGER)+2592000000>?),9007199254740991) ELSE next_plan_at END
       WHERE ${needsRound} AND ${authorized}`, roundId, timestamp, timestamp, timestamp, ...credentials(client)],
    ]);
    state = await requireClient(db, client);
  }
  if (ifNoneMatch === feedTag(state)) return null;
  const prefix = `${state.instance_id}:${state.epoch}:`;
  const knownRevision = delta && knownData?.startsWith(prefix) ? knownData.slice(prefix.length).split(":") : [];
  const since = knownRevision.length === 2 && knownRevision.every(value => /^(0|[1-9][0-9]*)$/.test(value))
    && Number.isSafeInteger(Number(knownRevision[1])) && Number(knownRevision[1]) <= state.feed_revision ? Number(knownRevision[1]) : -1;
  const copySource = since < 0 ? "image_gc_copies c" : `image_gc_feed_changes v CROSS JOIN image_gc_copies c ON c.id=v.entity_id
    AND v.entity_kind='copy' AND v.deleted=0 AND v.revision>?`;
  const jobSource = since < 0 ? "image_gc_jobs j" : `image_gc_feed_changes v CROSS JOIN image_gc_jobs j ON j.id=v.entity_id
    AND v.entity_kind='job' AND v.deleted=0 AND v.revision>?`;
  const metadataSource = knownData === undefined ? "" : "image_gc_state g CROSS JOIN sync_watermarks s CROSS JOIN ";
  const dataCondition = knownData === undefined ? "" : "WHERE ? IS NOT s.instance_id||':'||s.epoch||':'||g.plan_revision||':'||g.feed_revision";
  const dataBindings = knownData === undefined ? [] : since < 0 ? [knownData] : [since, knownData];
  // Gate the large reads inside the same snapshot as the response metadata.
  const [states, rounds, copies, jobs, removed] = await db.batch([
    [stateQuery, ...credentials(client)],
    ["SELECT r.* FROM image_gc_state g JOIN image_gc_rounds r ON r.id=g.round_id"],
    [`SELECT c.*,p.public_url,p.object_version,EXISTS(SELECT 1 FROM image_gc_private_heads h WHERE h.sha256=c.source_sha256 AND h.copy_id=c.id) AS current
      FROM ${metadataSource}${copySource} LEFT JOIN image_gc_public_locations p ON p.copy_id=c.id
      ${dataCondition}
      ORDER BY c.id`, ...dataBindings],
    [`SELECT j.id,j.copy_id,j.state,j.expires_at,j.error,j.restored_copy_id,j.backup_verified,j.removed_at,
      x.unreferenced,x.valid_until,x.plan_revision AS checked_plan,x.recovery_revision AS checked_recovery,
      x.checkpoint_revision AS checked_checkpoint,x.evaluated_at AS checked_at
      FROM ${metadataSource}${jobSource} LEFT JOIN image_gc_expiry_checks x ON x.job_id=j.id
      ${dataCondition}
      ORDER BY j.created_at,j.id`, ...dataBindings],
    [`SELECT entity_kind,entity_id FROM image_gc_feed_changes WHERE ?>=0 AND entity_kind='copy' AND revision>? AND deleted=1
      UNION ALL SELECT entity_kind,entity_id FROM image_gc_feed_changes WHERE ?>=0 AND entity_kind='job' AND revision>? AND deleted=1`, since, since, since, since],
  ]);
  state = states[0] as GcState;
  checkIdentity(state, client);
  if (!state.active) throw new SyncError(401, "invalid_device");
  if (state.seed_status !== "ready") throw new SyncError(409, "workspace_not_ready");
  const round = rounds[0] as Round | undefined;
  if (!round) throw new SyncError(409, "gc_state_changed");
  return { etag: feedTag(state), dataTag: dataTag(state), expiryTag: expiryTag(state), dataUnchanged: knownData === dataTag(state), dataDelta: since >= 0,
    removedCopies: (removed as { entity_kind: string; entity_id: string }[]).filter(row => row.entity_kind === "copy").map(row => row.entity_id),
    removedJobs: (removed as { entity_kind: string; entity_id: string }[]).filter(row => row.entity_kind === "job").map(row => row.entity_id),
    capability: IMAGE_GC_CAPABILITY, roundId: round.id, revision: round.revision, cursor: round.cursor,
    candidates: JSON.parse(round.candidates_json) as { id: string; generation: string; sha256: string }[],
    jobs: (jobs as { restored_copy_id: string | null; unreferenced: number | null; valid_until: number | null; checked_plan: number | null;
      checked_recovery: number | null; checked_checkpoint: number | null; checked_at: number | null }[]).map(
      ({ unreferenced, valid_until, checked_plan, checked_recovery, checked_checkpoint, checked_at, ...job }) => ({ ...job,
        expiryCheck: unreferenced === 0 && job.restored_copy_id === null ? { retryAt: valid_until,
          stamp: `${state.instance_id}:${state.epoch}:${checked_plan}:${checked_recovery}:${checked_checkpoint}:${checked_at}` } : null })),
    copies: (copies as Copy[]).map(copy => ({ id: copy.id, backend: copy.backend, scope: copy.scope, key: copy.object_key,
      generation: copy.generation, sha256: copy.source_sha256, contentSha256: copy.content_sha256, bytes: copy.size_bytes,
      state: copy.state, dueAt: copy.due_at, current: Boolean((copy as Copy & {current:number}).current), createdAt: (copy as Copy & {created_at:number}).created_at, publicUrl: (copy as Copy & { public_url: string | null }).public_url, version: (copy as Copy & { object_version: string | null }).object_version })) };
}

export async function gcCheckpoint(db: Database, client: Client, input: Record<string, unknown>, timestamp = Date.now()) {
  const round = id(input.roundId), revision = integer(input.revision), cursor = integer(input.cursor);
  if (input.capability !== IMAGE_GC_CAPABILITY || input.complete !== true || input.barrierPersisted !== true
      || !Array.isArray(input.roots) || input.roots.some(hash => typeof hash !== "string" || !hashPattern.test(hash))
      || new Set(input.roots).size !== input.roots.length) invalid("invalid_gc_checkpoint");
  const roots = JSON.stringify([...input.roots as string[]].sort());
  const [unchanged] = await query<{ device_id: string }>(db, [
    `SELECT p.device_id FROM image_gc_checkpoints p JOIN image_gc_rounds r ON r.id=p.round_id
     CROSS JOIN image_gc_state g CROSS JOIN sync_watermarks s WHERE p.device_id=? AND p.round_id=?
     AND p.revision=? AND p.cursor=? AND p.capability=1 AND p.roots_json=?
     AND r.revision=g.revision AND r.cursor=s.head_cursor AND ${authorized}`,
    client.deviceId, round, revision, cursor, roots, ...credentials(client),
  ]);
  if (unchanged) return { accepted: true };
  const [rows] = await db.batch([
    [`INSERT INTO image_gc_checkpoints(device_id,round_id,revision,cursor,capability,roots_json,created_at)
     SELECT ?,?,?,?,?,?,? FROM image_gc_rounds r CROSS JOIN image_gc_state g CROSS JOIN sync_watermarks s
     WHERE r.id=? AND r.revision=? AND g.revision=? AND r.cursor=? AND s.head_cursor=? AND ${authorized}
     ON CONFLICT(device_id) DO UPDATE SET round_id=excluded.round_id,revision=excluded.revision,cursor=excluded.cursor,
       capability=excluded.capability,roots_json=excluded.roots_json,created_at=excluded.created_at RETURNING device_id`,
      client.deviceId, round, revision, cursor, IMAGE_GC_CAPABILITY, roots, timestamp, round, revision, revision, cursor, cursor, ...credentials(client)],
  ]);
  await requireClient(db, client);
  if (!rows.length) throw new SyncError(409, "gc_checkpoint_stale");
  return { accepted: true };
}

export async function gcProtect(db: Database, client: Client, hashes: string[], owner: string, timestamp = Date.now()) {
  if (!hashes.length || hashes.some(hash => !hashPattern.test(hash)) || new Set(hashes).size !== hashes.length) invalid("invalid_gc_protection");
  id(owner);
  const encoded = JSON.stringify(hashes);
  const [rows] = await db.batch([
    [`INSERT OR IGNORE INTO image_gc_protections(sha256,reason,owner,created_at)
     SELECT value,'external',?,? FROM json_each(?) WHERE ${authorized}
     AND NOT EXISTS(SELECT 1 FROM image_gc_copies c WHERE c.source_sha256 IN(SELECT value FROM json_each(?))
       AND ${unavailable}) RETURNING sha256`,
      owner, timestamp, encoded, ...credentials(client), encoded],
  ]);
  await requireClient(db, client);
  const [blocked] = await query<{ blocked: number }>(db, [`SELECT EXISTS(SELECT 1 FROM image_gc_copies c WHERE source_sha256 IN(SELECT value FROM json_each(?)) AND ${unavailable}) AS blocked`, encoded]);
  if (blocked.blocked) throw new SyncError(409, "gc_restore_required");
  return { protected: hashes.length, added: rows.length };
}

export async function gcBeginDelete(db: Database, client: Client, copyId: string, roundId: string, timestamp = Date.now()) {
  id(copyId); id(roundId);
  const jobId = crypto.randomUUID();
  const [jobs] = await db.batch([
    [`INSERT INTO image_gc_jobs(id,copy_id,generation,round_id,executor,state,created_at)
     SELECT ?,c.id,c.generation,?,?,'claimed',? FROM image_gc_copies c CROSS JOIN image_gc_state g CROSS JOIN sync_watermarks s
     JOIN image_gc_rounds r ON r.id=? AND r.revision=g.revision AND r.cursor=s.head_cursor
     WHERE c.id=? AND c.state='waiting' AND c.managed=1 AND c.due_at<=? AND ${unused("c")}
     AND EXISTS(SELECT 1 FROM json_each(r.candidates_json) candidate WHERE candidate.value->>'$.id'=c.id AND candidate.value->>'$.generation'=c.generation)
     AND NOT EXISTS(SELECT 1 FROM sync_devices d WHERE d.revoked_at IS NULL AND NOT EXISTS(
       SELECT 1 FROM image_gc_checkpoints p WHERE p.device_id=d.id AND p.round_id=r.id AND p.revision=g.revision
         AND p.cursor=s.head_cursor AND p.capability=1)) AND ${authorized}
     ON CONFLICT(copy_id,generation) DO NOTHING RETURNING *`,
      jobId, roundId, client.deviceId, timestamp, roundId, copyId, timestamp, ...credentials(client)],
    ["UPDATE image_gc_copies SET state='deleting' WHERE id=? AND EXISTS(SELECT 1 FROM image_gc_jobs WHERE id=?)", copyId, jobId],
  ]);
  await requireClient(db, client);
  if (!jobs.length) throw new SyncError(409, "gc_not_eligible");
  return jobs[0];
}


// Import only unavailable derived history when initializing a new workspace. It does not
// manufacture a sync_blobs availability record; normal reference admission still rejects it.
export async function gcImportHistory(db:Database,client:Client,input:Record<string,unknown>) {
  const assetId=id(input.assetId),sourceKey=input.sourceKey,hash=input.sha256,size=integer(input.bytes);
  if(typeof sourceKey!=="string"||!sourceKey.startsWith("image-render:")||typeof hash!=="string"||!hashPattern.test(hash)) invalid("invalid_gc_import");
  id(sourceKey.slice(13));
  const [state]=await query<Identity & {active:number}>(db,[`SELECT s.*,EXISTS(SELECT 1 FROM sync_devices WHERE id=? AND token_hash=? AND revoked_at IS NULL) AS active FROM sync_watermarks s`,client.deviceId,client.tokenHash]);
  checkIdentity(state,client);if(!state.active)throw new SyncError(401,"invalid_device");
  const copy=crypto.randomUUID(),generation=crypto.randomUUID();
  const [rows]=await db.batch([[`INSERT INTO image_gc_imports SELECT ?,?,?,? FROM sync_identity s WHERE s.instance_id=? AND s.epoch=? AND s.seed_status='seeding' AND s.seed_device=?
    AND EXISTS(SELECT 1 FROM sync_devices WHERE id=? AND token_hash=? AND revoked_at IS NULL)
    ON CONFLICT(asset_id) DO UPDATE SET sha256=excluded.sha256,source_key=excluded.source_key,size_bytes=excluded.size_bytes RETURNING asset_id`,
    assetId,hash,sourceKey,size,client.instanceId,client.epoch,client.deviceId,client.deviceId,client.tokenHash],
    [`INSERT INTO image_gc_copies(id,backend,scope,object_key,generation,source_sha256,content_sha256,size_bytes,managed,state,created_at,created_epoch)
     SELECT ?,'private',?,?,?,?,?,?,0,'expired',?,? WHERE EXISTS(SELECT 1 FROM image_gc_imports WHERE asset_id=? AND sha256=?) AND NOT EXISTS(SELECT 1 FROM image_gc_private_heads WHERE sha256=?)`,
      copy,`private:${state.instance_id}:${state.workspace_id}:${state.epoch}`,`wcbgc_unavailable_${copy}`,generation,hash,hash,size,Date.now(),state.epoch,assetId,hash,hash],
    ["INSERT OR IGNORE INTO image_gc_private_heads SELECT ?,? WHERE EXISTS(SELECT 1 FROM image_gc_copies WHERE id=?)",hash,copy,copy]]);
  if(!rows.length) throw new SyncError(409,"gc_import_not_seeding");return {imported:true};
}
