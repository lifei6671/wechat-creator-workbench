import { hashPattern,id,integer,invalid,SyncError } from "./protocol.js";
import {query,type Database,type Identity} from "./storage.js";
import {checkIdentity,type Client} from "./sync.js";
import {planResult,gcPermit} from "./gc-coordination.js";

export const IMAGE_GC_CAPABILITY=1;
export const IMAGE_GC_WAIT_MS=7*86400000;
export const IMAGE_GC_RECOVERY_MS=30*86400000;
const authorized=`EXISTS(SELECT 1 FROM sync_identity s JOIN sync_devices d ON d.id=? AND d.token_hash=? AND d.revoked_at IS NULL WHERE s.instance_id=? AND s.epoch=? AND s.seed_status='ready')`;
const credentials=(c:Client)=>[c.deviceId,c.tokenHash,c.instanceId,c.epoch] as const;
const unavailable=`c.state IN ('deleting','retired','restoring','expired','unknown') AND ((c.backend='private' AND EXISTS(SELECT 1 FROM image_gc_private_heads h WHERE h.sha256=c.source_sha256 AND h.copy_id=c.id)) OR (c.backend='s3' AND NOT EXISTS(SELECT 1 FROM image_gc_jobs j WHERE j.copy_id=c.id AND j.restored_copy_id IS NOT NULL)))`;
type State=Identity & {revision:number;feed_revision:number;checkpoint_revision:number;active:number};
const stateQuery=`SELECT s.*,g.revision,g.feed_revision,g.checkpoint_revision,${authorized} AS active FROM sync_watermarks s CROSS JOIN image_gc_state g`;
async function requireClient(db:Database,client:Client) {
 const [state]=await query<State>(db,[stateQuery,...credentials(client)]);checkIdentity(state,client);
 if(!state.active)throw new SyncError(401,'invalid_device');if(state.seed_status!=='ready')throw new SyncError(409,'workspace_not_ready');return state;
}
const dataTag=(s:State)=>`${s.instance_id}:${s.epoch}:v2:${s.feed_revision}`;
const feedTag=(s:State)=>`"${dataTag(s)}:${s.revision}:${s.checkpoint_revision}:${s.head_cursor}"`;
export async function gcFeed(db:Database,client:Client,_timestamp=Date.now(),ifNoneMatch?:string,knownData?:string,delta=false,authenticated?:State) {
 // The HTTP route supplies its atomic authentication snapshot. A conditional
 // read can linearize there; changed feeds still revalidate in the data batch.
 let state=authenticated??await requireClient(db,client);
 if(state.seed_status!=='ready')throw new SyncError(409,'workspace_not_ready');
 if(ifNoneMatch===feedTag(state))return null;
 const prefix=`${state.instance_id}:${state.epoch}:v2:`;
 const text=delta&&knownData?.startsWith(prefix)?knownData.slice(prefix.length):'';
 const since=/^(0|[1-9][0-9]*)$/.test(text)&&Number.isSafeInteger(Number(text))&&Number(text)<=state.feed_revision?Number(text):-1;
 const changed="? IS NOT (SELECT s.instance_id||':'||s.epoch||':v2:'||g.feed_revision FROM sync_watermarks s CROSS JOIN image_gc_state g)";
 const copySource=since<0?'image_gc_copies c':`image_gc_feed_changes v JOIN image_gc_copies c ON c.id=v.entity_id AND v.entity_kind='copy' AND v.deleted=0 AND v.revision>?`;
 const jobSource=since<0?'image_gc_jobs j':`image_gc_feed_changes v JOIN image_gc_jobs j ON j.id=v.entity_id AND v.entity_kind='job' AND v.deleted=0 AND v.revision>?`;
 const pinSource=since<0?'image_gc_protections p':`image_gc_protection_changes v CROSS JOIN image_gc_protections p ON p.sha256=v.sha256 AND v.revision>? AND v.deleted=0`;
 const sourceBindings=since<0?[]:[since];
 const [states,copies,jobs,removed,pins,removedPins,plans,acks,devices]=await db.batch([
  [stateQuery,...credentials(client)],
  [`SELECT c.*,p.public_url,p.object_version,EXISTS(SELECT 1 FROM image_gc_private_heads h WHERE h.copy_id=c.id AND h.sha256=c.source_sha256) AS current
    FROM ${copySource} LEFT JOIN image_gc_public_locations p ON p.copy_id=c.id WHERE ${changed} ORDER BY c.id`,...sourceBindings,knownData??null],
  [`SELECT j.id,j.copy_id,j.generation,j.round_id,j.executor,j.state,j.created_at,j.expires_at,j.error,j.restored_copy_id,j.backup_verified,j.removed_at,p.action AS permit
    FROM ${jobSource} LEFT JOIN image_gc_client_permits p ON p.job_id=j.id AND p.generation=j.generation WHERE ${changed} ORDER BY j.created_at,j.id`,...sourceBindings,knownData??null],
  [`SELECT entity_kind,entity_id FROM image_gc_feed_changes WHERE ?>=0 AND entity_kind='copy' AND revision>? AND deleted=1
    UNION ALL SELECT entity_kind,entity_id FROM image_gc_feed_changes WHERE ?>=0 AND entity_kind='job' AND revision>? AND deleted=1`,since,since,since,since],
  [`SELECT p.* FROM ${pinSource} WHERE ${changed}`,...sourceBindings,knownData??null],
  [`SELECT sha256 FROM image_gc_protection_changes WHERE ?>=0 AND revision>? AND deleted=1`,since,since],
  [`SELECT p.* FROM image_gc_state g CROSS JOIN sync_watermarks s CROSS JOIN image_gc_client_plans p INDEXED BY image_gc_client_plan_snapshot
    ON p.revision=g.revision AND p.cursor=s.head_cursor WHERE p.state='proposed' ORDER BY p.created_at,p.id`],
  [`SELECT a.plan_id,a.device_id,a.allowed_json FROM image_gc_state g CROSS JOIN sync_watermarks s
    CROSS JOIN image_gc_client_plans p INDEXED BY image_gc_client_plan_snapshot ON p.revision=g.revision AND p.cursor=s.head_cursor
    JOIN image_gc_client_acks a ON a.plan_id=p.id WHERE p.state='proposed'`],
  ["SELECT id FROM sync_devices WHERE revoked_at IS NULL"],
 ]);
 state=states[0] as State;checkIdentity(state,client);if(!state.active)throw new SyncError(401,'invalid_device');
 const plan=plans[0] as Parameters<typeof planResult>[0]|undefined;
 return {etag:feedTag(state),dataTag:dataTag(state),expiryTag:feedTag(state),dataUnchanged:knownData===dataTag(state),dataDelta:since>=0,
  removedCopies:(removed as {entity_kind:string;entity_id:string}[]).filter(x=>x.entity_kind==='copy').map(x=>x.entity_id),
  removedJobs:(removed as {entity_kind:string;entity_id:string}[]).filter(x=>x.entity_kind==='job').map(x=>x.entity_id),
  protections:pins,removedProtections:(removedPins as {sha256:string}[]).map(x=>x.sha256),
  activeDevices:(devices as {id:string}[]).map(d=>d.id),capability:1,planningVersion:2,roundId:plan?.id??`coord-${state.revision}`,revision:state.revision,cursor:state.head_cursor,
  plans:(plans as Parameters<typeof planResult>[0][]).map(plan=>({...planResult(plan),acks:(acks as {plan_id:string;device_id:string;allowed_json:string}[]).filter(x=>x.plan_id===plan.id).map(x=>({deviceId:x.device_id,allowed:JSON.parse(x.allowed_json) as number[]}))})),
  plan:plan?{...planResult(plan),acks:(acks as {plan_id:string;device_id:string;allowed_json:string}[]).filter(x=>x.plan_id===plan.id).map(x=>({deviceId:x.device_id,allowed:JSON.parse(x.allowed_json) as number[]}))}:null,
  candidates:[],jobs,copies:(copies as Record<string,unknown>[]).map(c=>({id:c.id,backend:c.backend,scope:c.scope,key:c.object_key,generation:c.generation,
    sha256:c.source_sha256,contentSha256:c.content_sha256,bytes:c.size_bytes,managed:Boolean(c.managed),createdEpoch:c.created_epoch,state:c.state,dueAt:c.due_at,
    current:Boolean(c.current),createdAt:c.created_at,publicUrl:c.public_url,version:c.object_version}))};
}
export async function gcCheckpoint(_db:Database,_client:Client,_input:Record<string,unknown>,_timestamp=Date.now()) {throw new SyncError(426,'client_planning_required');}
export async function gcBeginDelete(db:Database,client:Client,copyId:string,_roundId:string,_timestamp=Date.now()) {
 id(copyId);await requireClient(db,client);
 const [job]=await query<{id:string}>(db,[`SELECT j.* FROM image_gc_jobs j JOIN image_gc_copies c ON c.id=j.copy_id
   JOIN image_gc_client_permits p ON p.job_id=j.id AND p.action='retire' AND p.generation=j.generation
   WHERE c.id=? AND c.generation=j.generation AND c.created_epoch=?`,copyId,client.epoch]);
 if(!job)throw new SyncError(409,'gc_not_eligible');await gcPermit(db,client,job.id,'retire');return job;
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

// Import only unavailable derived history when initializing a new workspace. It does not
// manufacture a sync_blobs availability record; normal reference admission still rejects it.
export async function gcImportHistory(db:Database,client:Client,input:Record<string,unknown>) {
  const assetId=id(input.assetId),sourceKey=input.sourceKey,hash=input.sha256,size=integer(input.bytes);
  if(typeof sourceKey!=="string"||(!sourceKey.length||sourceKey.length>4096)||typeof hash!=="string"||!hashPattern.test(hash)) invalid("invalid_gc_import");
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
