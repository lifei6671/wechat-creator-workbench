import { hashPattern, id, integer, record, sha256, SyncError } from "./protocol.js";
import { query, type Database, type Statement } from "./storage.js";
import { checkIdentity, type Client } from "./sync.js";
import { coordination } from "./client-planning.js";

type Item = { copyId: string; generation: string; action: "retire" | "expireBackup"; jobId: string | null; retainMs: number };
type Plan = { id: string; revision: number; cursor: number; digest: string; items_json: string; created_by: string; state: string };
const authorized = `EXISTS(SELECT 1 FROM sync_identity s JOIN sync_devices d ON d.id=? AND d.token_hash=?
 AND d.revoked_at IS NULL WHERE s.instance_id=? AND s.epoch=?)`;
const credentials = (c: Client) => [c.deviceId,c.tokenHash,c.instanceId,c.epoch] as const;

function version(input: Record<string, unknown>) { return { head: integer(input.headCursor), revision: integer(input.revision) }; }
async function gated(db: Database, client: Client, input: Record<string, unknown>, statements: Statement[]) {
  const { head,revision }=version(input);
  const rows=await db.batch([
    [`INSERT INTO image_gc_client_gate SELECT 1 FROM image_gc_state g CROSS JOIN sync_watermarks s
      WHERE g.revision=? AND s.head_cursor=? AND s.seed_status='ready' AND ${authorized}`,revision,head,...credentials(client)],
    ...statements,
    ["SELECT id FROM image_gc_client_gate"],
    ["DELETE FROM image_gc_client_gate"],
  ]);
  if(!rows.at(-2)?.length) { await coordination(db,client); throw new SyncError(409,"gc_checkpoint_stale"); }
  return rows.slice(1,-2);
}
const gate="EXISTS(SELECT 1 FROM image_gc_client_gate)";

export async function gcIntents(db: Database, client: Client, input: Record<string, unknown>) {
  if(!Array.isArray(input.changes)||input.changes.length>32) throw new SyncError(400,"invalid_gc_plan");
  const changes=input.changes.map(value=>{
    const c=record(value);if(c.state!=="live"&&c.state!=="waiting")throw new SyncError(400,"invalid_gc_plan");
    return {copyId:id(c.copyId),generation:id(c.generation),state:c.state,dueAt:c.state==='waiting'?integer(c.dueAt):null};
  });
  const [rows]=await gated(db,client,input,[
    [`WITH changes AS MATERIALIZED (SELECT value->>'$.copyId' AS id,value->>'$.generation' AS generation,
        value->>'$.state' AS state,value->>'$.dueAt' AS due_at FROM json_each(?)),
      targets AS MATERIALIZED (SELECT c.id,x.state,x.due_at FROM changes x CROSS JOIN image_gc_copies c ON c.id=x.id
        WHERE c.generation=x.generation AND c.managed=1 AND c.created_epoch=? AND c.state IN ('live','waiting')
          AND c.state<>x.state AND ${gate})
      UPDATE image_gc_copies AS c SET state=(SELECT state FROM targets WHERE id=c.id),due_at=(SELECT due_at FROM targets WHERE id=c.id)
      WHERE c.id IN(SELECT id FROM targets) RETURNING id`,JSON.stringify(changes),client.epoch],
  ]);
  return {changed:rows.length};
}

export async function gcPropose(db: Database, client: Client, input: Record<string, unknown>) {
  if(!Array.isArray(input.items)||!input.items.length||input.items.length>32)throw new SyncError(400,"invalid_gc_plan");
  const items:Item[]=input.items.map(value=>{
    const i=record(value);if(i.action!=='retire'&&i.action!=='expireBackup')throw new SyncError(400,"invalid_gc_plan");
    return {copyId:id(i.copyId),generation:id(i.generation),action:i.action,jobId:i.action==='expireBackup'?id(i.jobId):null,retainMs:integer(i.retainMs)};
  });
  if(new Set(items.map(i=>i.copyId)).size!==items.length)throw new SyncError(400,"invalid_gc_plan");
  const planId=crypto.randomUUID(),encoded=JSON.stringify(items),digest=await sha256(encoded),{head,revision}=version(input);
  const overlap=`EXISTS(SELECT 1 FROM json_each(?) x CROSS JOIN image_gc_client_items i
    ON i.copy_id=x.value->>'$.copyId' AND i.revision=? AND i.cursor=? JOIN image_gc_client_plans p ON p.id=i.plan_id WHERE p.state='proposed')`;
  const stale=`SELECT id FROM image_gc_client_plans WHERE state='proposed' AND (revision,cursor)<(?,?) AND ${gate} LIMIT 32`;
  const results=await gated(db,client,input,[
    [`DELETE FROM image_gc_client_acks WHERE plan_id IN(${stale})`,revision,head],
    [`DELETE FROM image_gc_client_items WHERE plan_id IN(${stale})`,revision,head],
    [`DELETE FROM image_gc_rounds WHERE id IN(${stale})`,revision,head],
    [`DELETE FROM image_gc_client_plans WHERE id IN(${stale})`,revision,head],
    [`INSERT INTO image_gc_client_plans SELECT ?,?,?,?, ?,?,'proposed',? WHERE ${gate}
      AND NOT EXISTS(SELECT 1 FROM json_each(?) item LEFT JOIN image_gc_copies c ON c.id=item.value->>'$.copyId'
        LEFT JOIN image_gc_jobs j ON j.id=item.value->>'$.jobId'
        WHERE c.id IS NULL OR c.generation<>item.value->>'$.generation' OR c.managed<>1 OR c.created_epoch<>?
          OR (item.value->>'$.action'='expireBackup' AND (j.id IS NULL OR j.copy_id<>c.id OR j.generation<>c.generation)))
      AND NOT ${overlap}`,planId,revision,head,digest,encoded,client.deviceId,Date.now(),encoded,client.epoch,encoded,revision,head],
    [`INSERT INTO image_gc_client_items SELECT p.id,item.value->>'$.copyId',item.value->>'$.generation',item.value->>'$.action',p.revision,p.cursor
      FROM image_gc_client_plans p,json_each(p.items_json) item WHERE p.id=? AND ${gate}`,planId],
    [`INSERT OR IGNORE INTO image_gc_rounds SELECT id,revision,cursor,'[]',created_at FROM image_gc_client_plans
      WHERE revision=? AND cursor=? AND state='proposed' AND ${gate}`,revision,head],
    [`SELECT p.* FROM json_each(?) x CROSS JOIN image_gc_client_items i ON i.copy_id=x.value->>'$.copyId' AND i.revision=? AND i.cursor=?
      JOIN image_gc_client_plans p ON p.id=i.plan_id WHERE p.state='proposed' ORDER BY p.created_at,p.id LIMIT 1`,encoded,revision,head],
  ]);
  const plans=results.at(-1)!;
  if(!plans.length)throw new SyncError(409,"gc_not_eligible");
  return planResult(plans[0] as Plan);
}

export function planResult(plan: Plan) {
  return {id:plan.id,revision:plan.revision,cursor:plan.cursor,digest:plan.digest,state:plan.state,items:JSON.parse(plan.items_json) as Item[]};
}

export async function gcAck(db: Database, client: Client, input: Record<string, unknown>) {
  const planId=id(input.planId),digest=input.digest;
  if(typeof digest!=='string'||!hashPattern.test(digest)||input.complete!==true||input.barrierPersisted!==true
      ||!Array.isArray(input.allowed)||input.allowed.length>32||input.allowed.some(x=>!Number.isInteger(x)||x<0||x>=32)
      ||new Set(input.allowed).size!==input.allowed.length)throw new SyncError(400,"invalid_gc_checkpoint");
  const allowed=JSON.stringify([...input.allowed].sort((a,b)=>Number(a)-Number(b)));
  const [rows,accepted]=await gated(db,client,input,[
    [`INSERT INTO image_gc_client_acks SELECT id,?,?,?,? FROM image_gc_client_plans
      WHERE id=? AND digest=? AND revision=? AND cursor=? AND state='proposed' AND ${gate}
      AND NOT EXISTS(SELECT 1 FROM json_each(?) x WHERE x.value>=json_array_length(items_json))
      ON CONFLICT(plan_id,device_id) DO UPDATE SET digest=excluded.digest,allowed_json=excluded.allowed_json
      WHERE image_gc_client_acks.digest<>excluded.digest OR image_gc_client_acks.allowed_json<>excluded.allowed_json RETURNING device_id`,
      client.deviceId,digest,allowed,Date.now(),planId,digest,integer(input.revision),integer(input.headCursor),allowed],
    ["SELECT 1 FROM image_gc_client_acks WHERE plan_id=? AND device_id=? AND digest=? AND allowed_json=?",planId,client.deviceId,digest,allowed],
  ]);
  if(!accepted.length)throw new SyncError(409,"gc_checkpoint_stale");
  return {accepted:true,changed:rows.length>0};
}

export async function gcAdmit(db: Database, client: Client, input: Record<string, unknown>) {
  const planId=id(input.planId);
  const [plan]=await query<Plan>(db,["SELECT * FROM image_gc_client_plans WHERE id=?",planId]);
  if(!plan)throw new SyncError(404,"gc_plan_not_found");
  if(plan.revision!==integer(input.revision)||plan.cursor!==integer(input.headCursor)||plan.state!=='proposed') {
    throw new SyncError(409,"gc_checkpoint_stale");
  }
  const items=(JSON.parse(plan.items_json) as Item[]).map((item,index)=>({...item,index,newJob:crypto.randomUUID()}));
  const now=Date.now(),encoded=JSON.stringify(items);
  const allowed=`NOT EXISTS(SELECT 1 FROM sync_devices d WHERE d.revoked_at IS NULL AND NOT EXISTS(
    SELECT 1 FROM image_gc_client_acks a,json_each(a.allowed_json) allow WHERE a.plan_id=? AND a.device_id=d.id
      AND a.digest=? AND allow.value=CAST(item.key AS INTEGER)))`;
  const [,,,,permits]=await gated(db,client,input,[
    [`INSERT INTO image_gc_jobs(id,copy_id,generation,round_id,executor,state,created_at)
      SELECT item.value->>'$.newJob',c.id,c.generation,?,?,'claimed',? FROM json_each(?) item
      JOIN image_gc_copies c ON c.id=item.value->>'$.copyId' AND c.generation=item.value->>'$.generation'
      WHERE item.value->>'$.action'='retire' AND c.managed=1 AND c.created_epoch=?
      AND c.state IN ('waiting','deleting','unknown') AND c.due_at<=? AND ${gate} AND ${allowed}
      ON CONFLICT(copy_id,generation) DO NOTHING`,planId,plan.created_by,now,encoded,client.epoch,now,planId,plan.digest],
    [`INSERT INTO image_gc_client_permits(job_id,plan_id,action,generation,retain_ms,created_at)
      SELECT j.id,?,item.value->>'$.action',j.generation,item.value->>'$.retainMs',? FROM json_each(?) item
      JOIN image_gc_copies c ON c.id=item.value->>'$.copyId' AND c.generation=item.value->>'$.generation'
      JOIN image_gc_jobs j ON j.copy_id=c.id AND j.generation=c.generation
      WHERE ${gate} AND ${allowed} AND c.created_epoch=? AND c.managed=1
      AND ((item.value->>'$.action'='retire' AND c.state IN ('waiting','deleting','unknown') AND c.due_at<=?
        AND j.state IN ('claimed','backing_up','deleting','failed','unknown'))
        OR (item.value->>'$.action'='expireBackup' AND item.value->>'$.jobId'=j.id AND j.backup_verified=1
          AND j.expires_at<=? AND (j.state IN ('retired','restored','expiring') OR (j.state='unknown' AND j.error='gc_expire_uncertain'))))
      ON CONFLICT(job_id) DO UPDATE SET plan_id=excluded.plan_id,action=excluded.action,generation=excluded.generation,
      retain_ms=excluded.retain_ms,created_at=excluded.created_at`,planId,now,encoded,planId,plan.digest,client.epoch,now,now],
    [`UPDATE image_gc_jobs SET executor=? WHERE id IN(SELECT job_id FROM image_gc_client_permits WHERE plan_id=?)
      AND executor<>? AND ${gate}`,plan.created_by,planId,plan.created_by],
    [`UPDATE image_gc_copies SET state='deleting' WHERE state='waiting' AND ${gate}
      AND id IN(SELECT j.copy_id FROM image_gc_client_permits p JOIN image_gc_jobs j ON j.id=p.job_id WHERE p.plan_id=? AND p.action='retire')`,planId],
    ["SELECT p.*,j.copy_id FROM image_gc_client_permits p JOIN image_gc_jobs j ON j.id=p.job_id WHERE p.plan_id=?",planId],
    [`UPDATE image_gc_client_plans SET state='admitted' WHERE id=? AND ${gate}
      AND EXISTS(SELECT 1 FROM image_gc_client_permits WHERE plan_id=?)`,planId,planId],
  ]);
  return {admitted:permits.length,permits};
}

export async function gcPermit(db: Database, client: Client, jobId: string, action: Item["action"]) {
  const [permit]=await query<{retain_ms:number}>(db,[`SELECT p.retain_ms FROM image_gc_client_permits p
    JOIN image_gc_jobs j ON j.id=p.job_id JOIN image_gc_copies c ON c.id=j.copy_id
    WHERE p.job_id=? AND p.action=? AND p.generation=j.generation AND j.generation=c.generation
      AND c.created_epoch=? AND ${authorized}`,jobId,action,client.epoch,...credentials(client)]);
  if(!permit)throw new SyncError(409,"gc_not_eligible");
  return permit;
}
