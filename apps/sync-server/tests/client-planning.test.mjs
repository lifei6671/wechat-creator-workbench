import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { openSqlite } from "../dist/adapters/sqlite.js";
import { claim, authenticate } from "../dist/auth.js";
import { identity } from "../dist/storage.js";
import { apply, seed } from "../dist/sync.js";
import { coordination } from "../dist/client-planning.js";
import { operation } from "../dist/protocol.js";
import {createApp} from "../dist/app.js";
import {clientRequests} from "./reference-client.mjs";

async function fixture(t) {
  const db=openSqlite(":memory:"); t.after(()=>db.close());
  const secret=randomBytes(32).toString("hex"),token=randomBytes(32).toString("hex");
  const device=await claim(db,secret,secret,token,"test");
  const state=await identity(db),auth=await authenticate(db,`Bearer ${token}`);
  const client={instanceId:state.instance_id,epoch:state.epoch,deviceId:device.deviceId,tokenHash:auth.tokenHash};
  await seed(db,client,"begin"); await seed(db,client,"finish");
  return {db,client,token};
}
const input=(id)=>operation({operationId:id,mutations:[{entityType:"category",entityId:id,baseRevision:0,operation:"upsert",payload:{name:id,parentId:null}}],declarations:{pins:[],blobs:[]}},false);
test("workspace CAS prevents write skew and replays accepted receipts before snapshot checks",async t=>{
  const {db,client}=await fixture(t);
  const state=await coordination(db,client),snapshot={expectedHead:state.head_cursor,gcRevision:state.revision};
  const first=await apply(db,client,0,input("first"),snapshot);
  assert.equal(first.status,"applied");
  await assert.rejects(apply(db,client,0,input("second"),snapshot),{code:"snapshot_changed"});
  const replay=await apply(db,client,0,input("first"),snapshot);
  assert.equal(replay.status,"already_applied");
  assert.equal(replay.cursor,first.cursor);
  const [[rows]]=await db.batch([["SELECT count(*) AS n FROM sync_operations"]]);
  assert.equal(rows.n,1,"a stale snapshot must not create a permanent conflict receipt");
});
test("storage declarations and entity changes commit together and cannot be changed on replay",async t=>{
  const {db,client}=await fixture(t),hash="a".repeat(64);
  const state=await coordination(db,client),snapshot={expectedHead:state.head_cursor,gcRevision:state.revision};
  const value=input("published");value.declarations.pins.push({sha256:hash,reason:"published",owner:"article"});
  await apply(db,client,0,value,snapshot);
  const [[pin]]=await db.batch([["SELECT sha256 FROM image_gc_protections WHERE owner='article'"]]);assert.equal(pin.sha256,hash);
  value.declarations.pins=[];
  await assert.rejects(apply(db,client,0,value,snapshot),{code:"operation_id_reused"});
});
test("failed atomic groups report only versions actually stored",async t=>{
  for(const reason of ['revision_conflict','blob_missing']) {
    const {db,client}=await fixture(t),state=await coordination(db,client);
    const value=input('first');value.mutations.push(input('second').mutations[0]);
    if(reason==='revision_conflict')value.mutations[0].baseRevision=1;
    else value.declarations.blobs.push({sha256:'f'.repeat(64),bytes:1});
    const result=await apply(db,client,0,value,{expectedHead:state.head_cursor,gcRevision:state.revision});
    assert.equal(result.reason,reason);assert.deepEqual(result.versions.map(x=>x.remoteRevision),[0,0]);
    const [[count]]=await db.batch([["SELECT count(*) AS n FROM sync_entities"]]);assert.equal(count.n,0);
  }
});
test("a mixed receipt replay and new write never moves the request snapshot backwards",async t=>{
  const {db,client,token}=await fixture(t);
  const write=async value=>{const s=await coordination(db,client);return apply(db,client,s.head_cursor,value,{expectedHead:s.head_cursor,gcRevision:s.revision});};
  await write(input('one'));await write(input('two'));const s=await coordination(db,client);
  const app=createApp(db,{head:async()=>null,get:async()=>null,put:async()=>{}},undefined);
  const response=await app.request('/v1/sync/push',{method:'POST',headers:{Authorization:`Bearer ${token}`,'X-Sync-Protocol':'4','X-Sync-Planning':'1',
    'X-Sync-Instance':client.instanceId,'X-Sync-Epoch':client.epoch,'Content-Type':'application/json'},body:JSON.stringify({protocolVersion:4,cursor:s.head_cursor,
      planning:{expectedHead:s.head_cursor,gcRevision:s.revision},operations:[input('one'),input('three')]})});
  assert.equal(response.status,200);assert.deepEqual((await response.json()).results.map(x=>x.status),['already_applied','applied']);
});

test("the reference client replans when another device changes the snapshot after bootstrap",async t=>{
  const {db,client,token}=await fixture(t);
  const app=createApp(db,{head:async()=>null,get:async()=>null,put:async()=>{}},undefined);
  let clocks=0,staleRequests=0;
  const raw=async(path,method='GET',headers={},body)=>{
    if(path==='sync/state'&&++clocks===2){
      const clock=await coordination(db,client),other=input('concurrent');other.mutations[0].payload.name='Topics';
      await apply(db,client,0,other,{expectedHead:clock.head_cursor,gcRevision:clock.revision});
    }
    const r=await app.request('/v1/'+path,{method,headers:{...headers,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    const result=await r.json();if(r.status===409&&result.error==='snapshot_changed')staleRequests++;
    return {status:r.status,headers:r.headers,body:result};
  };
  const value=input('stale-planned');delete value.declarations;value.mutations[0].payload.name='Topics';
  const result=await clientRequests(raw)('sync/push','POST',{Authorization:`Bearer ${token}`,'X-Sync-Protocol':'4','X-Sync-Instance':client.instanceId,'X-Sync-Epoch':client.epoch},{protocolVersion:4,cursor:0,operations:[value]});
  assert.equal(result.status,200);assert.equal(result.body.results[0].reason,'category_name_conflict');assert.equal(staleRequests,1);
  const [[rows],[receipts]]=await db.batch([["SELECT count(*) AS n FROM sync_entities WHERE entity_type='category'"],["SELECT count(*) AS n FROM sync_operations WHERE operation_id='stale-planned'"]]);
  assert.equal(rows.n,1);assert.equal(receipts.n,0);
});

test("shared routes keep database and authentication services local to each request",async t=>{
  const a=await fixture(t),b=await fixture(t);
  const apps=[a,b].map(x=>createApp(x.db,{head:async()=>null,get:async()=>null,put:async()=>{}},undefined));
  for(let i=0;i<10;i++){
    const responses=await Promise.all(apps.map(app=>app.request('/v1/meta')));
    const states=await Promise.all(responses.map(r=>r.json()));
    assert.equal(states[0].serverInstanceId,a.client.instanceId);assert.equal(states[1].serverInstanceId,b.client.instanceId);
    const checks=await Promise.all([apps[0].request('/v1/devices',{headers:{Authorization:`Bearer ${b.token}`,'X-Sync-Protocol':'4'}}),apps[1].request('/v1/devices',{headers:{Authorization:`Bearer ${b.token}`,'X-Sync-Protocol':'4'}})]);
    assert.deepEqual(checks.map(r=>r.status),[401,200]);
  }
});

test('authenticated read snapshots use one indexed round trip and are never cached across requests', async t => {
  const {db,client,token}=await fixture(t),batches=[],expected=await coordination(db,client);
  const measured={batch:async statements=>{batches.push(statements);return db.batch(statements);}};
  const app=createApp(measured,{head:async()=>null,get:async()=>null,put:async()=>{}},undefined);
  const headers={Authorization:`Bearer ${token}`,'X-Sync-Protocol':'4','X-Sync-Instance':client.instanceId,'X-Sync-Epoch':client.epoch};
  let response=await app.request('/v1/sync/state',{headers});assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{headCursor:expected.head_cursor,gcRevision:expected.revision,seedStatus:'ready'});
  assert.equal(batches.length,1,'authentication and coordination state must share one database snapshot');
  const [[sql,...bindings]]=batches[0];
  const [plan]=await db.batch([['EXPLAIN QUERY PLAN '+sql,...bindings]]);
  assert.ok(plan.some(x=>/SEARCH d USING INDEX.*token_hash/.test(x.detail)),JSON.stringify(plan));
  assert.ok(plan.every(x=>!x.detail.includes('sync_entities')),JSON.stringify(plan));
  response=await app.request('/v1/sync/image-gc',{headers});assert.equal(response.status,200);const etag=response.headers.get('ETag');await response.arrayBuffer();
  batches.length=0;
  response=await app.request('/v1/sync/image-gc',{headers:{...headers,'If-None-Match':etag}});
  assert.equal(response.status,304);assert.equal(batches.length,1);
  await db.batch([["UPDATE sync_devices SET revoked_at=1 WHERE id=?",client.deviceId]]);
  response=await app.request('/v1/sync/image-gc',{headers:{...headers,'If-None-Match':etag}});assert.equal(response.status,401);
  await db.batch([["UPDATE sync_devices SET revoked_at=NULL WHERE id=?",client.deviceId],["UPDATE sync_identity SET epoch='new-epoch'"]]);
  response=await app.request('/v1/sync/state',{headers});assert.equal(response.status,409);assert.equal((await response.json()).reason,'epoch_changed');
});

test('token digest reuse is bounded and never caches device authorization', async t => {
  const {db}=await fixture(t),tokens=Array.from({length:130},()=>randomBytes(32).toString('hex'));
  await db.batch(tokens.map((token,index)=>["INSERT INTO sync_devices(id,name,token_hash,created_at) VALUES(?,?,?,0)",'digest-'+index,'digest',createHash('sha256').update(token).digest('hex')]));
  const digest=crypto.subtle.digest.bind(crypto.subtle);let hashes=0;
  t.mock.method(crypto.subtle,'digest',(...args)=>{hashes++;return digest(...args);});
  const headers=token=>`Bearer ${token}`;
  await authenticate(db,headers(tokens[0]));await authenticate(db,headers(tokens[0]));assert.equal(hashes,1);
  await db.batch([["UPDATE sync_devices SET revoked_at=1 WHERE id='digest-0'"]]);
  await assert.rejects(authenticate(db,headers(tokens[0])),{code:'invalid_device'});assert.equal(hashes,1);
  await db.batch([["UPDATE sync_devices SET revoked_at=NULL WHERE id='digest-0'"]]);
  for(const token of tokens.slice(1))await authenticate(db,headers(token));
  const before=hashes;await authenticate(db,headers(tokens[0]));assert.equal(hashes,before+1,'old token must be evicted from the bounded digest cache');
});
