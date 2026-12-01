import {test} from "node:test";
import assert from "node:assert/strict";
import {randomBytes,createHash} from "node:crypto";
import {openSqlite} from "../dist/adapters/sqlite.js";
import {claim,connect,authenticate} from "../dist/auth.js";
import {identity} from "../dist/storage.js";
import {seed} from "../dist/sync.js";
import {coordination} from "../dist/client-planning.js";
import {gcPropose,gcAck,gcAdmit,gcPermit,gcIntents} from "../dist/gc-coordination.js";
import {gcFeed} from "../dist/image-gc.js";
import {putManagedPrivate,gcRunPrivateJob} from "../dist/image-gc-store.js";

async function fixture(t) {
 const db=openSqlite(':memory:');t.after(()=>db.close());const secret=randomBytes(32).toString('hex'),tokens=[secret,randomBytes(32).toString('hex')];
 const a=await claim(db,secret,secret,tokens[0],'A'),s=await identity(db),b=await connect(db,secret,secret,tokens[1],'B',s.instance_id,s.epoch);
 const clients=[];for(const [i,device] of [a,b].entries()){const auth=await authenticate(db,`Bearer ${tokens[i]}`);clients.push({instanceId:s.instance_id,epoch:s.epoch,deviceId:device.deviceId,tokenHash:auth.tokenHash});}
 await seed(db,clients[0],'begin');await seed(db,clients[0],'finish');
 const objects=new Map();const store={async put(key,size,source){objects.set(key,source instanceof Uint8Array?source:new Uint8Array(await new Response(source).arrayBuffer()));},async get(key){const b=objects.get(key);return b?new Response(b).body:null;},async head(key){const b=objects.get(key);return b?{size:b.length}:null;},async remove(key){objects.delete(key);}};
 const bytes=new Uint8Array([1,2,3,4]),hash=createHash('sha256').update(bytes).digest('hex');await putManagedPrivate(db,store,clients[0],hash,bytes.length,new Response(bytes).body);
 const [[copy]]=await db.batch([["SELECT * FROM image_gc_copies"]]);await db.batch([["UPDATE image_gc_copies SET state='waiting',due_at=1 WHERE id=?",copy.id]]);
 return {db,clients,copy,store,objects};
}
async function proposal(db,client,copy) {const s=await coordination(db,client);const frame={headCursor:s.head_cursor,revision:s.revision};const plan=await gcPropose(db,client,{...frame,items:[{copyId:copy.id,generation:copy.generation,action:'retire',retainMs:30*86400000}]});return {plan,frame};}
const ack=(db,client,plan,frame,allowed=[0])=>gcAck(db,client,{...frame,planId:plan.id,digest:plan.digest,complete:true,barrierPersisted:true,allowed});
test('client plan needs every active device and grants a generation-bound storage permit',async t=>{
 const {db,clients,copy,store,objects}=await fixture(t),{plan,frame}=await proposal(db,clients[0],copy);
 await ack(db,clients[0],plan,frame);assert.equal((await gcAdmit(db,clients[0],{...frame,planId:plan.id})).admitted,0);
 await ack(db,clients[1],plan,frame);const result=await gcAdmit(db,clients[0],{...frame,planId:plan.id});assert.equal(result.admitted,1);
 const job=result.permits[0].job_id;await gcPermit(db,clients[1],job,'retire');
 await gcRunPrivateJob(db,store,clients[0],job);assert.ok(!objects.has(copy.object_key));
 const [[retired]]=await db.batch([["SELECT state,backup_verified FROM image_gc_jobs WHERE id=?",job]]);assert.deepEqual(retired,{state:'retired',backup_verified:1});
});
test('new content or membership invalidates unadmitted plans without changing stored objects',async t=>{
 const {db,clients,copy,objects}=await fixture(t),{plan,frame}=await proposal(db,clients[0],copy);
 await ack(db,clients[0],plan,frame);await ack(db,clients[1],plan,frame);
 await db.batch([["UPDATE sync_devices SET name='changed' WHERE id=?",clients[1].deviceId]]);
 await assert.rejects(gcAdmit(db,clients[0],{...frame,planId:plan.id}),{code:'gc_checkpoint_stale'});assert.ok(objects.has(copy.object_key));
});
test('GC metadata no longer loads business graphs and stable feeds do not write',async t=>{
 const {db,clients}=await fixture(t);const [views]=await db.batch([["SELECT name FROM sqlite_schema WHERE type='view'"]]);
 assert.ok(!views.some(x=>/live_hashes|recovery_hashes|sync_validation/.test(x.name)));
 const first=await gcFeed(db,clients[0]);const statements=[];const counted={async batch(s){statements.push(...s.map(x=>x[0]));return db.batch(s);}};
 assert.equal(await gcFeed(counted,clients[0],Date.now(),first.etag,first.dataTag,true),null);
 assert.ok(statements.every(x=>x.startsWith('SELECT')));assert.ok(statements.every(x=>!x.includes('sync_entities')));
});
test('unknown or mismatched plans are not acknowledged and identical ACKs are idempotent',async t=>{
 const {db,clients,copy}=await fixture(t),{plan,frame}=await proposal(db,clients[0],copy);
 await assert.rejects(ack(db,clients[0],{...plan,id:'missing-plan'},frame),{code:'gc_checkpoint_stale'});
 await assert.rejects(ack(db,clients[0],{...plan,digest:'f'.repeat(64)},frame),{code:'gc_checkpoint_stale'});
 assert.equal((await ack(db,clients[0],plan,frame)).changed,true);assert.equal((await ack(db,clients[0],plan,frame)).changed,false);
});
test('incremental metadata and bounded intents use indexed input-driven plans',async t=>{
 const {db,clients,copy}=await fixture(t);const first=await gcFeed(db,clients[0]);
 await db.batch([["INSERT INTO sync_entities VALUES('entry','body',1,'{}',NULL,1)"]]);
 const captured=[];const counted={async batch(s){captured.push(...s);return db.batch(s);}};
 await gcFeed(counted,clients[0],Date.now(),first.etag,first.dataTag,true);
 const state=await coordination(db,clients[0]);await gcIntents(counted,clients[0],{headCursor:state.head_cursor,revision:state.revision,changes:[{copyId:copy.id,generation:copy.generation,state:'live'}]});
 for(const [sql,...args] of captured.filter(([sql])=>sql.includes('SELECT entity_kind,entity_id')||sql.includes('SELECT p.* FROM image_gc_protection_changes')||sql.startsWith('WITH changes'))) {
   const [plan]=await db.batch([['EXPLAIN QUERY PLAN '+sql,...args]]);const details=plan.map(x=>x.detail).join('\n');
   assert.ok(!/SCAN image_gc_feed_changes|SCAN p\b|SCAN c\b/.test(details),details);
 }
});
test('a denied plan cannot starve another independent cleanup batch',async t=>{
 const {db,clients,copy,store}=await fixture(t);const bytes=new Uint8Array([9,8,7]);const hash=createHash('sha256').update(bytes).digest('hex');
 await putManagedPrivate(db,store,clients[0],hash,bytes.length,new Response(bytes).body);
 const [[other]]=await db.batch([["SELECT * FROM image_gc_copies WHERE id<>?",copy.id]]);await db.batch([["UPDATE image_gc_copies SET state='waiting',due_at=1 WHERE id=?",other.id]]);
 const first=await proposal(db,clients[0],copy);await ack(db,clients[0],first.plan,first.frame,[]);await ack(db,clients[1],first.plan,first.frame,[]);
 assert.equal((await gcAdmit(db,clients[0],{...first.frame,planId:first.plan.id})).admitted,0);
 const second=await proposal(db,clients[0],other);assert.notEqual(second.plan.id,first.plan.id);assert.equal(second.plan.items[0].copyId,other.id);
});

test('historical plans do not add scans to a changed metadata response',async t=>{
 const {db,clients}=await fixture(t);
 await db.batch([[`WITH RECURSIVE n(x) AS(SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<10000)
   INSERT INTO image_gc_client_plans SELECT 'old-'||x,-x,0,'digest','[]',?,'admitted',0 FROM n`,clients[0].deviceId]]);
 const queries=[];await gcFeed({async batch(s){queries.push(...s);return db.batch(s);}},clients[0]);
 for(const q of queries.filter(([s])=>s.includes('image_gc_client_plans p'))){
   const [plan]=await db.batch([['EXPLAIN QUERY PLAN '+q[0],...q.slice(1)]]);const details=plan.map(x=>x.detail).join('\n');
   assert.match(details,/SEARCH p USING INDEX image_gc_client_plan_snapshot/);assert.doesNotMatch(details,/SCAN p\b/);
 }
});

test('a remaining device can resume a generation after its executor is revoked',async t=>{
 const {db,clients,copy,store}=await fixture(t);const first=await proposal(db,clients[0],copy);
 for(const c of clients)await ack(db,c,first.plan,first.frame);
 await gcAdmit(db,clients[0],{...first.frame,planId:first.plan.id});
 await db.batch([["UPDATE sync_devices SET revoked_at=1 WHERE id=?",clients[0].deviceId]]);
 const retry=await proposal(db,clients[1],copy);await ack(db,clients[1],retry.plan,retry.frame);
 const result=await gcAdmit(db,clients[1],{...retry.frame,planId:retry.plan.id});assert.equal(result.admitted,1);
 const [[job]]=await db.batch([["SELECT executor FROM image_gc_jobs WHERE id=?",result.permits[0].job_id]]);assert.equal(job.executor,clients[1].deviceId);
 await gcRunPrivateJob(db,store,clients[1],result.permits[0].job_id);
});

test('obsolete unadmitted plans are pruned in bounded batches while active plans and storage records survive',async t=>{
 const {db,clients,copy}=await fixture(t);const s=await coordination(db,clients[0]);
 await db.batch([[`WITH RECURSIVE n(x) AS(SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<60)
  INSERT INTO image_gc_client_plans SELECT 'stale-'||x,?,0,'digest','[]',?,'proposed',0 FROM n`,s.revision-1,clients[0].deviceId],
  ["INSERT INTO image_gc_rounds SELECT id,revision,cursor,'[]',0 FROM image_gc_client_plans WHERE id LIKE 'stale-%'"],
  ["INSERT INTO image_gc_client_acks SELECT id,?,'digest','[]',0 FROM image_gc_client_plans WHERE id LIKE 'stale-%'",clients[0].deviceId]]);
 const active=await proposal(db,clients[0],copy);const [[count],rows]=await db.batch([["SELECT count(*) AS n FROM image_gc_client_plans WHERE id LIKE 'stale-%'"],["SELECT * FROM image_gc_copies WHERE id=?",copy.id]]);
 assert.equal(count.n,28);assert.equal(rows.length,1);assert.ok(active.plan.items.length);
 await ack(db,clients[0],active.plan,active.frame);
});
