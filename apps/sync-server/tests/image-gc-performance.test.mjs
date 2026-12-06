import {localPlanner,planOperation} from "./reference-client.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { performance } from "node:perf_hooks";
import { createServer } from "node:net";
import { WebSocket } from "ws";
import { unstable_dev } from "wrangler";
import { imageScene } from "./image-canvas-contract.mjs";

const day = 86400000;
const dailyIdleReplay = process.env.WCB_GC_DAILY_IDLE_REPLAY === '1';
const idleRounds = dailyIdleReplay ? 2880 : 64;
const reads = result => result.queries.reduce((sum, query) => sum + query.rowsRead, 0);
const writes = result => result.queries.reduce((sum, query) => sum + query.rowsWritten, 0);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");

for (const size of dailyIdleReplay ? [1508] : [754, 1508]) test(`D1 real image graph, managed copies and eight-device daily budget: ${size} assets`, { timeout: dailyIdleReplay ? 600000 : 240000 }, async t => {
  const phase=async label=>{if(process.env.WCB_GC_PHASE_FILE)await writeFile(process.env.WCB_GC_PHASE_FILE,`${size}: ${label}`);};
  await phase('startup');
  const directory = await mkdtemp(join(tmpdir(), "wcb-gc-performance-"));
  assert.equal(resolve(dirname(directory)), resolve(tmpdir()));
  let worker;
  t.after(async () => { if (worker) await worker.stop(); await rm(directory, { recursive: true, force: true }); });
  await promisify(execFile)(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "d1", "migrations", "apply", "DB", "--local", "--persist-to", directory]);
  const token = randomBytes(32).toString("hex");
  const portReservation = createServer();
  await new Promise(resolve => portReservation.listen(0, "127.0.0.1", resolve));
  const inspectorPort = portReservation.address().port;
  await new Promise(resolve => portReservation.close(resolve));
  worker = await unstable_dev("tests/image-gc-worker.ts", { local: true, ip: "127.0.0.1", port: 0, persistTo: directory,
    inspectorPort, vars: { GC_TEST_TOKEN: token }, experimental: { disableExperimentalWarning: true, disableDevRegistry: true, watch: false }, logLevel: "warn" });
  const inspectHeap=process.env.WCB_GC_HEAP_INSPECTOR!=='0';
  let peakHeapBytes=0,sampleHeap=async()=>{};
  if(inspectHeap) {
  const [target] = await fetch(`http://127.0.0.1:${inspectorPort}/json/list`).then(response => response.json());
  const inspector = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { inspector.onopen = resolve; inspector.onerror = reject; });
  t.after(() => inspector.close());
  let inspectionId = 0;
  const inspections = new Map();
  inspector.onmessage = event => {
    const message = JSON.parse(event.data), pending = inspections.get(message.id);
    if (!pending) return;
    inspections.delete(message.id);
    if (message.error) pending.reject(Error(message.error.message));
    else pending.resolve(message.result);
  };
  inspector.onclose = () => { for (const pending of inspections.values()) pending.reject(Error("Local heap inspector closed")); inspections.clear(); };
  sampleHeap=async function() {
    const id = ++inspectionId;
    const heap = await new Promise((resolve, reject) => {
      inspections.set(id, { resolve, reject });
      inspector.send(JSON.stringify({ id, method: "Runtime.getHeapUsage" }));
    });
    peakHeapBytes = Math.max(peakHeapBytes, heap.usedSize + (heap.backingStorageSize ?? 0));
    assert.ok(peakHeapBytes < 96 * 1024 * 1024, `Instrumented Worker heap exceeded 96 MiB: ${peakHeapBytes}`);
  }
  }
  async function rpc(path, input) {
    const response = await fetch(`http://127.0.0.1:${worker.port}${path}`, { method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(input) });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return JSON.parse(body);
  }
  const sql = async statements => {
    const result = [];
    for (let index = 0; index < statements.length; index += 40) result.push(...await rpc("/sql", statements.slice(index, index + 40)));
    return result;
  };
  await sql([["UPDATE sync_identity SET claimed=1,seed_status='ready'"]]);
  const [[state]] = await sql([["SELECT * FROM sync_watermarks"]]);
  const clients = Array.from({ length: 8 }, (_, index) => ({ id: `performance-device-${index}`, token: randomBytes(32).toString("hex"), cursor: 0, feed: null }));
  await sql(clients.map(client => ["INSERT INTO sync_devices(id,name,token_hash,created_at) VALUES(?,?,?,0)", client.id, client.id, digest(client.token)]));
  const now = Date.now(), renderCount = Math.floor(size / 8), aliasCount = Math.floor(size / 32);
  const { imageSceneHash } = await import("./reference-image-canvas.mjs");
  const originalCount = size - renderCount - aliasCount;
  const assets = [], statements = [];
  const entity = (type, id, payload) => ["INSERT INTO sync_entities VALUES(?,?,1,?,NULL,?)", type, id, JSON.stringify(payload), now];
  for (let index = 0; index < originalCount + renderCount; index++) {
    const bytes = Buffer.concat([png, Buffer.from(`image-${index}`)]), hash = digest(bytes);
    const render = index >= originalCount, number = index - originalCount;
    const id = `asset-${index}`, renderId = `render-${number}`, projectId = `project-${Math.floor(number / 12)}`;
    const payload = { kind: "original", name: id, sha256: hash, bytes: bytes.length, width: 1, height: 1,
      mimeType: "image/png", sourceKey: render ? `image-render:${renderId}` : null };
    assets.push({ id, hash, bytes, payload });
    statements.push(entity("asset", id, payload), ["INSERT INTO sync_blobs VALUES(?,?)", hash, bytes.length]);
    const backend = render && number % 2 ? "s3" : "private", generation = `generation-${index}`;
    const key = backend === "private" ? `wcbgc_${state.instance_id}_${state.workspace_id}_${state.epoch}_${generation}_${hash}`
      : `images/wcbgc-s3-${state.instance_id}-${state.epoch}-${generation}.png`;
    statements.push([`INSERT INTO image_gc_copies(id,backend,scope,object_key,generation,source_sha256,content_sha256,size_bytes,managed,state,created_at,created_epoch)
      VALUES(?,?,?,?,?,?,?,?,?,'live',?,?)`, `copy-${index}`, backend, backend === "private" ? `private:${state.instance_id}:${state.workspace_id}:${state.epoch}` : "b".repeat(64),
      key, generation, hash, hash, bytes.length, Number(render), render ? now - (number % 12 < 7 ? 40 : 1) * day : now, state.epoch]);
    if (backend === "private") statements.push(["INSERT INTO image_gc_private_heads VALUES(?,?)", hash, `copy-${index}`]);
    else statements.push(["INSERT INTO image_gc_public_locations VALUES(?,?,NULL)", `copy-${index}`, `https://images.example/${key}`]);
    if (render) {
      const local = number % 12, base = assets[number % originalCount].id;
      const inputs = local === 9 ? [base, `asset-${index - 1}`] : [base];
      const scene = imageScene(base);
      if (inputs.length === 2) scene.layers.push({ ...scene.layers[0], id: "layer-b", assetId: inputs[1] });
      if (!local) statements.push(entity("image_project", projectId, { baseAssetId: base, scene, assetIds: [base], createdAt: now - 45 * day, updatedAt: now }));
      statements.push(entity("image_render", renderId, { projectId, outputAssetId: id, assetIds: inputs, scene, sceneHash: await imageSceneHash(scene),
        exportOptions: { format: "png", scale: 1, quality: 0.9, jpegBackground: "#ffffff" }, rendererVersion: "1",
        createdAt: now - (local < 7 ? 45 : 2) * day + number }));
    }
  }
  for (let index = 0; index < aliasCount; index++) {
    const original = assets[originalCount + index % renderCount];
    statements.push(entity("asset", `alias-${index}`, { ...original.payload, sourceKey: null }));
  }
  const article = { kind: "article", title: "Published images", status: "published", contentMd: `![source](asset://${assets[0].id})`,
    assetIds: [assets[0].id, assets[originalCount].id], coverAssetId: assets[1].id };
  statements.push(entity("entry", "performance-article", article),
    entity("collection", "collection", { name: "Images" }),
    entity("collection_node", "node", { collectionId: "collection", assetId: assets[2].id, assetIds: [assets[2].id] }));
  // Unrelated categories must not turn each text receipt into a catalog scan.
  for (let index = 0; index < 1500; index++) statements.push(entity("category", `category-${index}`, { name: `Category ${index}`, parentId: null }));
  await sql(statements);
  const retained = new Set(assets.slice(0, originalCount).map(asset => asset.hash));
  for (let number = 0; number < renderCount; number++) {
    const blockSize = Math.min(12, renderCount - Math.floor(number / 12) * 12);
    if (number % 12 >= 7 || number % 12 >= blockSize - 5 || number < aliasCount || number === 0) retained.add(assets[originalCount + number].hash);
  }
  const roots = [...retained].sort();
  const headers = client => ({ Authorization: `Bearer ${client.token}`, "X-Sync-Protocol": "4", "X-Sync-Planning":"1", "X-Sync-Instance": state.instance_id, "X-Sync-Epoch": state.epoch });
  const latencies = [], resources = { requests: 0, responseBytes: 0, requestBytes: 0, sqlQueries: 0, sqlMs: 0, r2Calls: 0, expiryRequests: 0, measurementHeaderBytes: 0,
    bodyBlobGets: 0, bodyBlobPuts: 0, bodyValidationGets: 0, bodyBlobReadBytes: 0, bodyBlobWrittenBytes: 0, bodyTransferNetworkBytes: 0 };
  async function http(client, path, method = "GET", input, extra = {}) {
    const started = performance.now();
    const body = input === undefined ? undefined : Buffer.isBuffer(input) ? input : JSON.stringify(input);
    // Exercise the production HTTP body path. Re-encoding each response and its
    // full SQL text as RPC JSON adds allocations and subrequest retention which
    // do not occur in production. Keep every query's cost and table assertions.
    const response = await fetch(`http://127.0.0.1:${worker.port}${path}`, { method, headers: { ...headers(client), ...extra,
      ...input === undefined || Buffer.isBuffer(input) ? {} : { "Content-Type": "application/json" } }, body });
    const measurement=response.headers.get('X-Test-Resources');assert.ok(measurement,'Missing real binding measurements');
    const cost=JSON.parse(measurement);
    assert.equal(cost.queries,cost.queryCosts.length);
    assert.equal(cost.reads,cost.queryCosts.reduce((n,q)=>n+q.rowsRead,0));
    assert.equal(cost.writes,cost.queryCosts.reduce((n,q)=>n+q.rowsWritten,0));
    resources.measurementHeaderBytes+=Buffer.byteLength(measurement);
    const result = {status:response.status,etag:response.headers.get('ETag'),body:await response.text(),queries:cost.queryCosts,io:cost.io};
    latencies.push(performance.now() - started);
    resources.requests++;
    if (path.endsWith("/expire")) resources.expiryRequests++;
    const sentBytes=body===undefined?0:Buffer.isBuffer(input)?input.length:Buffer.byteLength(body);
    resources.requestBytes += sentBytes;
    resources.responseBytes += Buffer.byteLength(result.body);
    resources.sqlQueries += result.queries.length;
    resources.sqlMs += result.queries.reduce((sum, query) => sum + query.durationMs, 0);
    if (path.startsWith("/v1/blobs/")) {
      resources.bodyBlobGets += result.io.gets;
      resources.bodyBlobPuts += result.io.puts;
      resources.bodyBlobReadBytes += result.io.readBytes;
      resources.bodyBlobWrittenBytes += result.io.writtenBytes;
      resources.bodyTransferNetworkBytes += sentBytes + Buffer.byteLength(result.body);
      assert.equal(result.io.heads + result.io.removes, 0);
    } else if (path === "/v1/sync/push" && input.operations.every(operation => operation.mutations.every(mutation => typeof mutation.payload?.contentBlobHash === "string"))) {
      resources.bodyValidationGets += result.io.gets;
      resources.bodyBlobReadBytes += result.io.readBytes;
      assert.equal(result.io.gets, 0, "Business content validation runs in clients, not the coordinator");
      assert.equal(result.io.heads + result.io.puts + result.io.removes, 0);
    } else resources.r2Calls += result.io.heads + result.io.gets + result.io.puts + result.io.removes;
    if(!path.startsWith('/v1/blobs/')&&!/image-gc\/(run|expire|restore)$|image-gc\/public\/(backup\/|expire$)/.test(path))assert.equal(result.io.heads+result.io.gets+result.io.puts+result.io.removes,0,`Metadata performed object I/O: ${path}`);
    result.requestBytes=sentBytes;
    result.path = path;
    return result;
  }

  const report={assets:size,managedCopies:renderCount,unrelatedCategories:1500,devices:8};
  const localCpuStart=process.cpuUsage(),localStart=performance.now();
  const baseline=statements.filter(([q])=>q.startsWith('INSERT INTO sync_entities')).map(([,type,id,payload,updated])=>({entity_type:type,entity_id:id,revision:1,payload_json:payload,deleted_at:null,updated_at:updated}));
  await phase('bootstrap');
  const bootstrapResponses=[];
  for(const c of clients){c.local=localPlanner([]);c.mirrorRevision=0;c.acks=new Map();c.admits=new Map();
    let after='';do{
      const response=await http(c,'/v1/sync/bootstrap'+after);bootstrapResponses.push(response);assert.equal(response.status,200,response.body);
      const page=JSON.parse(response.body);for(const e of page.entities)c.local.prepare('INSERT INTO sync_plan_entities VALUES(?,?,?,?,?,0)').run(e.entityType,e.entityId,e.remoteRevision,JSON.stringify(e.payload),e.deletedAt);
      after=page.nextAfter?'?afterType='+page.nextAfter.entityType+'&afterId='+page.nextAfter.entityId:'';
    }while(after);
    assert.equal(c.local.prepare('SELECT count(*) AS n FROM sync_plan_entities').get().n,baseline.length);
  }
  t.after(()=>{for(const c of clients)c.local.close();});
  const localMs=[],totals=responses=>({reads:responses.reduce((n,r)=>n+reads(r),0),writes:responses.reduce((n,r)=>n+writes(r),0),requests:responses.length,bytes:responses.reduce((n,r)=>n+(r.requestBytes??0)+Buffer.byteLength(r.body),0)});
  function ingest(c,next) {
    const merge=(old,updates,removed=[])=>{const m=new Map(old.map(x=>[x.id,x]));for(const id of removed)m.delete(id);for(const x of updates)m.set(x.id,x);return [...m.values()];};
    const old=c.feed;c.feed={...next,copies:next.dataUnchanged?old.copies:next.dataDelta?merge(old.copies,next.copies,next.removedCopies):next.copies,
      jobs:next.dataUnchanged?old.jobs:next.dataDelta?merge(old.jobs,next.jobs,next.removedJobs):next.jobs};
    if(next.dataUnchanged)return;
    const l=c.local;
    if(!next.dataDelta)l.exec('DELETE FROM sync_plan_jobs;DELETE FROM sync_plan_heads;DELETE FROM sync_plan_copies;DELETE FROM sync_plan_protections;');
    for(const id of next.removedJobs??[])l.prepare('DELETE FROM sync_plan_jobs WHERE id=?').run(id);
    for(const id of next.removedCopies??[]){l.prepare('DELETE FROM sync_plan_heads WHERE copy_id=?').run(id);l.prepare('DELETE FROM sync_plan_copies WHERE id=?').run(id);}
    for(const x of next.copies){l.prepare(`INSERT INTO sync_plan_copies VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,due_at=excluded.due_at`)
      .run(x.id,x.backend,x.scope,x.key,x.generation,x.sha256,x.contentSha256,x.bytes,Number(x.managed),x.state,x.createdAt,x.dueAt,x.createdEpoch);
      if(x.backend==='private'&&x.current)l.prepare('INSERT INTO sync_plan_heads VALUES(?,?) ON CONFLICT(sha256) DO UPDATE SET copy_id=excluded.copy_id').run(x.sha256,x.id);
    }
    for(const j of next.jobs)l.prepare(`INSERT INTO sync_plan_jobs(id,copy_id,generation,round_id,executor,state,backup_verified,created_at,removed_at,expires_at,error,restored_copy_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,expires_at=excluded.expires_at,backup_verified=excluded.backup_verified,restored_copy_id=excluded.restored_copy_id`)
      .run(j.id,j.copy_id,j.generation,j.round_id,j.executor,j.state,j.backup_verified,j.created_at,j.removed_at,j.expires_at,j.error,j.restored_copy_id);
    for(const hash of next.removedProtections??[])l.prepare('DELETE FROM sync_plan_protections WHERE sha256=?').run(hash);
    for(const pin of next.protections??[])l.prepare('INSERT OR IGNORE INTO sync_plan_protections VALUES(?,?,?,?)').run(pin.sha256,pin.reason,pin.owner,pin.created_at);
  }
  function decisions(c) {
    const key=c.feed.dataTag+':'+c.mirrorRevision;
    if(c.decisionKey===key)return c.decision;
    const started=performance.now(),l=c.local;l.prepare('UPDATE sync_plan_graph_state SET evaluated_at=?').run(Date.now());
    const live=new Set(l.prepare('SELECT sha256 FROM sync_plan_live_hashes').all().map(x=>x.sha256));
    const derived=new Set(l.prepare('SELECT sha256 FROM sync_plan_render_assets').all().map(x=>x.sha256));
    const recovery=l.prepare('SELECT sha256,origin_copy_id FROM sync_plan_recovery_hashes').all();
    const retire=new Set(),expire=new Set(),intents=[],proposals=[];
    for(const copy of c.feed.copies){if(!copy.managed||copy.createdEpoch!==state.epoch)continue;
      if(live.has(copy.sha256)){if(copy.state==='waiting')intents.push({copyId:copy.id,generation:copy.generation,state:'live'});continue;}
      if(!derived.has(copy.sha256))continue;
      if(copy.state==='live')intents.push({copyId:copy.id,generation:copy.generation,state:'waiting',dueAt:now+7*day});
      else if(['waiting','deleting','unknown'].includes(copy.state)&&copy.dueAt<=Date.now()){
        retire.add(copy.id);if(!c.feed.jobs.some(j=>j.copy_id===copy.id&&j.permit==='retire'))proposals.push({copyId:copy.id,generation:copy.generation,action:'retire',retainMs:30*day});
      }
    }
    for(const job of c.feed.jobs){if(!['retired','restored','expiring'].includes(job.state)||job.backup_verified!==1||job.expires_at>Date.now())continue;
      const copy=c.feed.copies.find(x=>x.id===job.copy_id),replaced=c.feed.copies.some(x=>x.id===job.restored_copy_id&&x.state==='live');
      if(!replaced&&(live.has(copy.sha256)||recovery.some(x=>x.sha256===copy.sha256&&x.origin_copy_id!==copy.id)))continue;
      expire.add(job.id);if(job.permit!=='expireBackup')proposals.push({copyId:copy.id,generation:copy.generation,jobId:job.id,action:'expireBackup',retainMs:0});
    }
    localMs.push(performance.now()-started);c.decisionKey=key;c.decision={live,retire,expire,intents,proposals};return c.decision;
  }
  async function cycle(c,coordinate=true) {
    const responses=[await http(c,'/v1/meta')];
    const f=await http(c,'/v1/sync/image-gc','GET',undefined,c.feed?{'If-None-Match':c.feed.etag,'X-Image-Gc-Data-Tag':c.feed.dataTag,'X-Image-Gc-Delta':'1'}:{});responses.push(f);
    assert.ok(f.status===200||f.status===304,f.body);if(f.status===200)ingest(c,JSON.parse(f.body));
    else assert.ok(f.queries.every(q=>!q.copies&&!q.entities));
    const received=[];
    if(c.cursor!==c.feed.cursor){const pull=await http(c,`/v1/sync/pull?cursor=${c.cursor}`);responses.push(pull);assert.equal(pull.status,200,pull.body);const page=JSON.parse(pull.body);assert.equal(page.hasMore,false);
      for(const e of page.changes){c.local.prepare('INSERT INTO sync_plan_entities VALUES(?,?,?,?,?,0) ON CONFLICT(entity_type,entity_id) DO UPDATE SET revision=excluded.revision,payload_json=excluded.payload_json,deleted_at=excluded.deleted_at').run(e.entityType,e.entityId,e.remoteRevision,JSON.stringify(e.payload),e.deletedAt);received.push(e);}c.cursor=page.nextCursor;c.mirrorRevision++;
    }
    const d=decisions(c),frame={headCursor:c.feed.cursor,revision:c.feed.revision};
    if(coordinate&&d.intents.length){responses.push(await http(c,'/v1/sync/image-gc/intents','POST',{...frame,changes:d.intents.slice(0,32)}));}
    else if(coordinate){
      const planned=new Set();
      for(const p of c.feed.plans??[]){const allowed=p.items.flatMap((x,i)=>(x.action==='retire'?d.retire.has(x.copyId):d.expire.has(x.jobId))?[i]:[]);
        for(const x of p.items)planned.add(x.copyId+':'+x.action);
        const stamp=JSON.stringify([p.digest,allowed]);if(c.acks.get(p.id)!==stamp){responses.push(await http(c,'/v1/sync/image-gc/plans/ack','POST',{...frame,planId:p.id,digest:p.digest,complete:true,barrierPersisted:true,allowed}));c.acks.set(p.id,stamp);}
        const admitted=JSON.stringify([stamp,p.acks]);if(c.admits.get(p.id)!==admitted){const r=await http(c,'/v1/sync/image-gc/plans/admit','POST',{...frame,planId:p.id});responses.push(r);c.admits.set(p.id,admitted);if(r.status===200&&JSON.parse(r.body).admitted>0)break;}
      }
      const items=d.proposals.filter(x=>!planned.has(x.copyId+':'+x.action)).slice(0,32);
      if(items.length)responses.push(await http(c,'/v1/sync/image-gc/plans','POST',{...frame,items}));
    }
    for(const r of responses)assert.ok([200,304,409].includes(r.status),r.body);
    await sampleHeap();return {...totals(responses),received,feedStatus:f.status,feedBytes:Buffer.byteLength(f.body),responses};
  }
  await phase('warm');
  let warm=totals(bootstrapResponses);
  const add=(a,b)=>{for(const k of ['reads','writes','requests','bytes'])a[k]+=b[k];};
  for(let round=0;round<3;round++)for(const c of clients)add(warm,await cycle(c));
  assert.ok(clients[0].decision.intents.length===0);
  assert.ok(clients[0].feed.copies.some(x=>x.state==='waiting'));
  await phase('idle');
  let idle;
  for(let round=0;round<3;round++)for(const r of await Promise.all(clients.map(c=>cycle(c)))){assert.equal(r.requests,2);assert.equal(r.feedStatus,304);assert.equal(r.writes,0);assert.deepEqual(r.received,[]);idle=r;}
  assert.ok(idle.reads<=30,JSON.stringify(idle));report.idle=idle;delete idle.responses;
  const max={edit:{reads:0,writes:0,requests:0,bytes:0},body:{reads:0,writes:0,requests:0,bytes:0},registration:{reads:0,writes:0,requests:0,bytes:0}};
  let revision=1;
  async function push(payload,name){const c=clients[0],op={operationId:name,mutations:[{entityType:'entry',entityId:'performance-article',baseRevision:revision,operation:'upsert',payload}]};
    const planned=planOperation(c.local,op);assert.equal(planned.reason,null,planned.reason);op.declarations=planned.declarations;
    const clock=await http(c,'/v1/sync/state');const state=JSON.parse(clock.body);
    assert.equal(c.cursor,state.headCursor,'plan must use the mirror head, not a freshly observed CAS number');assert.equal(c.feed.revision,state.gcRevision,'plan must use the imported GC snapshot');
    const r=await http(c,'/v1/sync/push','POST',{protocolVersion:4,cursor:c.cursor,planning:{expectedHead:c.cursor,gcRevision:c.feed.revision},operations:[op]});
    assert.equal(r.status,200,r.body);assert.equal(JSON.parse(r.body).results[0].status,'applied');revision++;
    assert.ok(reads(r)<150,`opaque push scanned unrelated records: ${reads(r)}`);return [clock,r];
  }
  function measureMax(target,value){for(const k of ['reads','writes','requests','bytes'])target[k]=Math.max(target[k],value[k]);}
  await phase('edits');
  for(let i=0;i<16;i++){const responses=await push({...article,contentMd:'Updated '+i},'edit-'+i);const total=totals(responses);
    for(const c of clients){const r=await cycle(c);assert.ok(r.received.some(e=>e.entityId==='performance-article'));assert.ok(r.feedBytes<20000);add(total,r);}measureMax(max.edit,total);}
  await phase('body-uploads');
  for(let i=0;i<8;i++){const c=clients[0],body=Buffer.from(i+':'+'长文章正文与图片引用分开存储。'.repeat(1500)),hash=digest(body),path='/v1/blobs/'+hash;
    const responses=[await http(c,path,'HEAD'),await http(c,path,'PUT',body,{'Content-Length':String(body.length),'Content-Type':'application/octet-stream'})];
    assert.equal(responses[0].status,404);assert.equal(responses[1].status,204);c.local.prepare('INSERT INTO sync_plan_blobs VALUES(?,?)').run(hash,body.length);
    const payload={...article,contentBlobHash:hash,contentBlobSize:body.length};delete payload.contentMd;responses.push(...await push(payload,'body-'+i));
    const total=totals(responses);for(const peer of clients){add(total,await cycle(peer));const r=await http(peer,path);assert.equal(r.body,body.toString('utf8'));add(total,totals([r]));}
    max.bodyTransferBytes=body.length*9;measureMax(max.body,total);
  }
  assert.equal(resources.bodyValidationGets,0);assert.equal(resources.bodyBlobGets,64);assert.equal(resources.bodyBlobPuts,8);
  await phase('analytics');
  const analyst=clients[0];
  const analyticsCost={reads:0,writes:0,requests:0,bytes:0};
  const accountPayload={accountId:"performance-account",publicationId:null,partition:null,
    identity:{name:"压测账户",externalKey:null,createdAt:now},chunks:null,bindings:[],evidence:[],facts:[]};
  async function analyticsPush(operationId,mutations) {
    const operation={operationId,mutations};
    const planned=planOperation(analyst.local,operation);
    assert.equal(planned.reason,null,planned.reason);
    operation.declarations=planned.declarations;
    const stateResponse=await http(analyst,'/v1/sync/state');
    const clock=JSON.parse(stateResponse.body);
    assert.equal(analyst.cursor,clock.headCursor);
    assert.equal(analyst.feed.revision,clock.gcRevision);
    const response=await http(analyst,'/v1/sync/push','POST',{
      protocolVersion:4,cursor:analyst.cursor,planning:{expectedHead:analyst.cursor,gcRevision:analyst.feed.revision},
      operations:[operation],
    });
    assert.equal(response.status,200,response.body);
    assert.equal(JSON.parse(response.body).results[0].status,"applied",response.body);
    assert.ok(reads(response)<150,JSON.stringify(response.queries));
    add(analyticsCost,totals([stateResponse,response]));
    for(const peer of clients){
      const result=await cycle(peer);
      assert.ok(mutations.every(mutation=>result.received.some(entity=>entity.entityId===mutation.entityId)));
      add(analyticsCost,result);
    }
  }
  await analyticsPush("analytics-account",[{entityType:"analytics_account",entityId:accountPayload.accountId,
    baseRevision:0,operation:"upsert",payload:accountPayload}]);
  const windows=[1,7,29];
  for(let articleIndex=0;articleIndex<3;articleIndex++){
    const publicationId=`analytics-article-${articleIndex}`;
    for(const [revision,window] of windows.entries()){
      const evidence=[{fileSha256:digest(Buffer.from(`${publicationId}-${window}`)),parserVersion:1,coverageEnd:`2026-10-${String(window+1).padStart(2,"0")}`}];
      const facts=Array.from({length:(window+1)*10},(_,index)=>{
        const date=`2026-10-${String(Math.floor(index/10)+1).padStart(2,"0")}`;
        return {key:{kind:"daily",start:date,end:date,dimension:index%10===0?"":`渠道${index%10}`,bucket:""},
          values:{read_users:[108,0],read_count:[128,0],share_users:[12,0],share_count:[14,0]}};
      });
      const payload={...accountPayload,publicationId,identity:{entryId:"performance-article",title:"样本文章",
        url:`https://mp.weixin.qq.com/s/${publicationId}`,urlKey:`https://mp.weixin.qq.com/s/${publicationId}`,
        externalKey:null,publishedOn:"2026-10-01",identityRevision:1},evidence,facts};
      assert.ok(Buffer.byteLength(JSON.stringify(payload))<128*1024);
      await analyticsPush(`${publicationId}-${window}`,[{entityType:"analytics_publication",entityId:publicationId,
        baseRevision:revision,operation:"upsert",payload}]);
    }
  }
  report.analyticsActivity={...analyticsCost,publications:3,pushes:10,devices:8,basis:"one account setup and three publications with D1/D7/D29"};
  for(let i=0;i<3;i++){const a=assets.at(-1),generation='delayed-'+i;const response=await http(clients[0],'/v1/sync/image-gc/public/register','POST',{copyId:'delayed-copy-'+i,generation,sha256:a.hash,contentSha256:a.hash,bytes:a.bytes.length,scope:'c'.repeat(64),key:`images/wcbgc-s3-${state.instance_id}-${state.epoch}-${generation}.png`,publicUrl:`https://images.example/${generation}.png`,version:null,protected:false});assert.equal(response.status,200,response.body);
    const total=totals([response]);for(let round=0;round<2;round++)for(const c of clients)add(total,await cycle(c));measureMax(max.registration,total);
  }
  // A large historical backlog must not turn changed metadata into full scans.
  await sql([[`WITH RECURSIVE n(x) AS(SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<10000)
    INSERT INTO image_gc_client_plans SELECT 'old-'||x,-x,0,'digest','[]',?,'admitted',0 FROM n`,clients[0].id],
    ["UPDATE image_gc_state SET revision=revision+1"]]);
  const history=await cycle(clients[0]);assert.ok(history.reads<150,`historical plan scan: ${history.reads}`);assert.equal(history.writes,0);
  const historicalPlanQueries=history.responses.flatMap(r=>r.queries).filter(q=>q.plans);
  assert.ok(historicalPlanQueries.length>0,'Historical plan SQL must actually be measured');
  for(const q of historicalPlanQueries){assert.ok(q.rowsRead<100,JSON.stringify(q));}
  for(const c of clients)await cycle(c);
  // Admit a real private generation on every device, then exercise verified R2 I/O.
  await phase('private-gc');
  const gcResponses=[];const gcStart={...resources};
  const only=clients[0].feed.copies.find(x=>x.backend==='private'&&x.managed&&x.state==='waiting'&&!decisions(clients[0]).live.has(x.sha256));assert.ok(only);
  await sql([["UPDATE image_gc_copies SET due_at=0 WHERE id=?",only.id]]);
  for(let round=0;round<5;round++)for(const c of clients){const r=await cycle(c);gcResponses.push(...r.responses);}
  const first=clients[0].feed;const job=first.jobs.find(j=>j.permit==='retire'&&first.copies.some(c=>c.id===j.copy_id&&c.backend==='private'));
  assert.ok(job,'actual candidate proposal, eight ACKs and admission required');const copy=first.copies.find(c=>c.id===job.copy_id),a=assets.find(a=>a.hash===copy.sha256);
  await rpc('/blob-put',{key:copy.key,base64:a.bytes.toString('base64'),checksum:a.hash});
  const run=await http(clients[0],'/v1/sync/image-gc/run','POST',{jobId:job.id});assert.equal(run.status,200,run.body);assert.equal(run.io.removes,1);gcResponses.push(run);
  await sql([["UPDATE image_gc_jobs SET expires_at=0 WHERE id=?",job.id]]);
  for(let round=0;round<5;round++)for(const c of clients){const r=await cycle(c);gcResponses.push(...r.responses);}
  assert.equal(clients[0].feed.jobs.find(j=>j.id===job.id).permit,'expireBackup');
  const expired=await http(clients[0],'/v1/sync/image-gc/expire','POST',{jobId:job.id});assert.equal(expired.status,200,expired.body);assert.equal(expired.io.removes,1);assert.equal(expired.io.readBytes,a.bytes.length);gcResponses.push(expired);
  for(const c of clients){const r=await cycle(c);gcResponses.push(...r.responses);}
  const gc=totals(gcResponses);report.singleGenerationGc={...gc,scheduledRoundsPerDevice:11};
  // Measure public-copy coordination separately: the client opens Remote for
  // backup, completion and expiry, so all three Meta calls count as well.
  await phase('public-gc');
  const publicResponses=[],publicCopy=clients[0].feed.copies.find(x=>x.backend==='s3'&&x.managed&&x.state==='waiting'&&!decisions(clients[0]).live.has(x.sha256));assert.ok(publicCopy);
  const publicBytes=assets.find(a=>a.hash===publicCopy.sha256).bytes;
  await sql([["UPDATE image_gc_copies SET due_at=0 WHERE id=?",publicCopy.id]]);
  for(let round=0;round<5;round++)for(const c of clients){const r=await cycle(c);publicResponses.push(...r.responses);}
  const publicJob=clients[0].feed.jobs.find(j=>j.copy_id===publicCopy.id&&j.permit==='retire');assert.ok(publicJob);
  publicResponses.push(await http(clients[0],'/v1/meta'));
  const backup=await http(clients[0],'/v1/sync/image-gc/public/backup/'+publicJob.id,'PUT',publicBytes,{'Content-Type':'application/octet-stream','Content-Length':String(publicBytes.length)});assert.equal(backup.status,200,backup.body);publicResponses.push(backup);
  publicResponses.push(await http(clients[0],'/v1/meta'));
  const complete=await http(clients[0],'/v1/sync/image-gc/public/complete','POST',{jobId:publicJob.id});assert.equal(complete.status,200,complete.body);publicResponses.push(complete);
  await sql([["UPDATE image_gc_jobs SET expires_at=0 WHERE id=?",publicJob.id]]);
  for(let round=0;round<5;round++)for(const c of clients){const r=await cycle(c);publicResponses.push(...r.responses);}
  publicResponses.push(await http(clients[0],'/v1/meta'));
  const publicExpiry=await http(clients[0],'/v1/sync/image-gc/public/expire','POST',{jobId:publicJob.id});assert.equal(publicExpiry.status,200,publicExpiry.body);publicResponses.push(publicExpiry);
  for(const c of clients){const r=await cycle(c);publicResponses.push(...r.responses);}
  const publicGc=totals(publicResponses);report.singlePublicGenerationGc={...publicGc,scheduledRoundsPerDevice:11};
  // A separate burst proves 32-item admission; its costs are reported separately
  // and never used to discount isolated per-generation daily costs.
  await phase('burst');
  const burst=[];await sql([["UPDATE image_gc_copies SET due_at=0 WHERE state='waiting'"]]);
  for(let round=0;round<5;round++)for(const c of clients){const r=await cycle(c);burst.push(...r.responses);}
  report.gcBatch={...totals(burst),admitted:clients[0].feed.jobs.length-2};
  // Conservatively count the complete observed coordination+I/O sequence per
  // daily retired generation; no amortization of the 32-item proposals.
  const steady=await cycle(clients[0]);assert.equal(steady.writes,0);
  let peakBlobProbe=null,originalLatencies,idleLatencies;
  if(size===1508) {
    const invalid=Buffer.from('invalid upload fixture'),invalidHash=digest(invalid);
    const nativeVerification=await fetch(`http://127.0.0.1:${worker.port}/verify`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'X-Test-Hash':invalidHash,'X-Test-Size':String(invalid.length)},body:invalid});
    assert.deepEqual(await nativeVerification.json(),{verified:true,nativeStreaming:true},'Worker readback must use native streaming verification');

    for(const [bytes,declared,expected] of [[invalid,invalid.length+1,'blob_length_mismatch'],[invalid,invalid.length-1,'blob_length_mismatch'],[Buffer.alloc(invalid.length),invalid.length,'blob_checksum_mismatch']]){
      const r=await fetch(`http://127.0.0.1:${worker.port}/put`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'X-Test-Client':JSON.stringify({instanceId:state.instance_id,epoch:state.epoch,deviceId:clients[0].id,tokenHash:digest(Buffer.from(clients[0].token))}),'X-Test-Hash':invalidHash,'X-Test-Size':String(declared)},body:bytes});
      assert.equal((await r.json()).error,expected);
      const verification=await fetch(`http://127.0.0.1:${worker.port}/verify`,{method:'POST',headers:{Authorization:`Bearer ${token}`,'X-Test-Hash':invalidHash,'X-Test-Size':String(declared)},body:bytes});
      assert.equal((await verification.json()).error,expected==='blob_length_mismatch'?'gc_blob_size_mismatch':'gc_blob_checksum_mismatch');
    }
    const [[invalidCopies]]=await sql([["SELECT count(*) AS n FROM image_gc_copies WHERE source_sha256=?",invalidHash]]);assert.equal(invalidCopies.n,0);
    const maximum=Buffer.alloc(25*1024*1024);png.copy(maximum);const hash=digest(maximum),base=`http://127.0.0.1:${worker.port}`;
    let sampling=true;const monitor=(async()=>{while(sampling){await sampleHeap();await new Promise(r=>setTimeout(r,10));}})();
    const began=performance.now();let result;
    try {
      const missing=await fetch(base+'/v1/blobs/'+hash,{method:'HEAD',headers:headers(clients[0])});assert.equal(missing.status,404);assert.ok(JSON.parse(missing.headers.get('X-Test-Resources')).reads<=50);
  await phase('max-upload');
      const upload=await fetch(base+'/v1/blobs/'+hash,{method:'PUT',headers:{...headers(clients[0]),'Content-Length':String(maximum.length),'X-Image-Version-Gc':'1'},body:maximum});
      assert.equal(upload.status,204,await upload.text());const metrics=JSON.parse(upload.headers.get('X-Test-Resources'));
      assert.ok(metrics.reads<=50&&metrics.writes<=32);
  await phase('max-download');
      const download=await fetch(base+'/v1/blobs/'+hash,{headers:headers(clients[1])});assert.equal(download.status,200);const received=Buffer.from(await download.arrayBuffer());assert.equal(digest(received),hash);
      peakBlobProbe={bytes:maximum.length,elapsedMs:performance.now()-began,resources:metrics,downloadBytes:received.length,downloadResources:JSON.parse(download.headers.get('X-Test-Resources'))};
    // Storage ceiling probe: opaque coordination for this test-only copy,
    // followed by real 25 MiB backup, restore and expiry byte paths.
    const [[largeCopy]]=await sql([["SELECT * FROM image_gc_copies WHERE source_sha256=? ORDER BY created_at DESC LIMIT 1",hash]]);
    async function admitLarge(action,jobId=null) {
      const clock=()=>http(clients[0],'/v1/sync/state').then(r=>JSON.parse(r.body));
      let c=await clock();
      if(action==='retire') {const r=await http(clients[0],'/v1/sync/image-gc/intents','POST',{headCursor:c.headCursor,revision:c.gcRevision,changes:[{copyId:largeCopy.id,generation:largeCopy.generation,state:'waiting',dueAt:0}]});assert.equal(r.status,200,r.body);c=await clock();}
      const frame={headCursor:c.headCursor,revision:c.gcRevision};
      const p=await http(clients[0],'/v1/sync/image-gc/plans','POST',{...frame,items:[{copyId:largeCopy.id,generation:largeCopy.generation,action,jobId,retainMs:30*day}]});assert.equal(p.status,200,p.body);const plan=JSON.parse(p.body);
      for(const peer of clients){const ack=await http(peer,'/v1/sync/image-gc/plans/ack','POST',{...frame,planId:plan.id,digest:plan.digest,complete:true,barrierPersisted:true,allowed:[0]});assert.equal(ack.status,200,ack.body);}
      const admitted=await http(clients[0],'/v1/sync/image-gc/plans/admit','POST',{...frame,planId:plan.id});assert.equal(admitted.status,200,admitted.body);assert.equal(JSON.parse(admitted.body).admitted,1);
    }
    async function rawAction(path,body){const began=performance.now();const r=await fetch(base+path,{method:'POST',headers:{...headers(clients[0]),'Content-Type':'application/json'},body:JSON.stringify(body)});const result=await r.text();assert.equal(r.status,200,result);return {elapsedMs:performance.now()-began,resources:JSON.parse(r.headers.get('X-Test-Resources'))};}
    await admitLarge('retire');const [[largeJob]]=await sql([["SELECT id FROM image_gc_jobs WHERE copy_id=?",largeCopy.id]]);
  await phase('max-backup');
    peakBlobProbe.backup=await rawAction('/v1/sync/image-gc/run',{jobId:largeJob.id});
  await phase('max-restore');
    peakBlobProbe.restore=await rawAction('/v1/sync/image-gc/restore',{sha256:hash});
    const restored=await fetch(base+'/v1/blobs/'+hash,{headers:headers(clients[1])});assert.equal(restored.status,200);assert.equal(digest(Buffer.from(await restored.arrayBuffer())),hash);
    await sql([["UPDATE image_gc_jobs SET expires_at=0 WHERE id=?",largeJob.id]]);await admitLarge('expireBackup',largeJob.id);
  await phase('max-expiry');
    peakBlobProbe.expiry=await rawAction('/v1/sync/image-gc/expire',{jobId:largeJob.id});
    // Eight concurrent uploads exercise the actual image byte path; metadata
    // benchmark transport wrappers are not part of this memory measurement.
    const medium=Array.from({length:8},(_,i)=>{const bytes=Buffer.alloc(1024*1024,i);png.copy(bytes);return bytes;});
  await phase('eight-upload');
    const concurrent=await Promise.all(medium.map((bytes,i)=>fetch(base+'/v1/blobs/'+digest(bytes),{method:'PUT',headers:{...headers(clients[i]),'Content-Length':String(bytes.length),'X-Image-Version-Gc':'1'},body:bytes})));
    assert.ok(concurrent.every(r=>r.status===204));await Promise.all(concurrent.map(r=>r.arrayBuffer()));await sampleHeap();
    const uploadCosts=concurrent.map(r=>JSON.parse(r.headers.get("X-Test-Resources")));
    for(const c of uploadCosts)assert.ok(c.reads<=50&&c.writes<=32);
    assert.ok(peakBlobProbe.downloadResources.reads<=10);
    peakBlobProbe.concurrent={devices:8,bytesEach:1024*1024,accepted:8,uploadCosts};
    // Run after the attachment peak so this stress case cannot collect earlier
    // request garbage before the existing OS memory ceiling is observed.
    await phase('fine-chunk-readback');
    const chunkBytes=4*1024*1024,chunkHash=digest(Buffer.alloc(chunkBytes));
    const verify=async input=>{const response=await fetch(base+'/verify-chunks',{method:'POST',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify(input)});return {status:response.status,body:await response.json()};};
    const chunked=await verify({bytes:chunkBytes,chunkBytes:128,hash:chunkHash});assert.equal(chunked.status,200);assert.deepEqual(chunked.body,{verified:true,produced:chunkBytes,chunks:32768,cancelled:false,locked:false});
    peakBlobProbe.chunkedReadback=chunked.body;
    const patterned=Buffer.from(Uint8Array.from({length:129*1024+17},(_,index)=>index*31%251));
    for(const chunkSizes of [[128],[65536],[17,98317,65,131071]]) {
      const result=await verify({bytes:patterned.length,chunkBytes:128,chunkSizes,pattern:true,hash:digest(patterned)});
      assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.verified,true);assert.equal(result.body.produced,patterned.length);assert.equal(result.body.locked,false);
    }
    const validSmallHash=digest(Buffer.alloc(256));
    for(const [input,status,error,cancelled] of [
      [{bytes:257,declaredBytes:256},422,'gc_blob_size_mismatch',true],
      [{bytes:255,declaredBytes:256},422,'gc_blob_size_mismatch',false],
      [{bytes:256,failAt:1},503,'verification_source_failed',false],
      [{bytes:256,hash:'f'.repeat(64)},422,'gc_blob_checksum_mismatch',false],
    ]){const result=await verify({chunkBytes:64,hash:validSmallHash,...input});assert.equal(result.status,status);assert.deepEqual(result.body,{error,cancelled,locked:false});}

    } finally {sampling=false;await monitor;}
    // Sustained no-change polling stays in the same runtime after the original
    // attachment ceiling; it cannot trigger GC before that peak or restart it.
    originalLatencies=[...latencies];
    await phase('sustained-idle');
    const tags=await Promise.all(clients.map(async c=>{
      const feed=await http(c,'/v1/sync/image-gc');assert.equal(feed.status,200,feed.body);return feed.etag;
    }));
    const idleStarted=performance.now(),idleLatencyStart=latencies.length;let maxIdleReads=0;
    for(let round=0;round<idleRounds;round++) {
      const costs=await Promise.all(clients.map(async(c,index)=>{
        const responses=[await http(c,'/v1/meta'),await http(c,'/v1/sync/image-gc','GET',undefined,{'If-None-Match':tags[index]})];
        assert.equal(responses[1].status,304);assert.equal(responses[1].body,'');
        assert.ok(responses[1].queries.every(q=>!q.copies&&!q.entities));
        const cost=totals(responses);assert.equal(cost.writes,0);assert.ok(cost.reads<=8,JSON.stringify(cost));return cost;
      }));
      maxIdleReads=Math.max(maxIdleReads,...costs.map(x=>x.reads));await sampleHeap();
    }
    idleLatencies=latencies.slice(idleLatencyStart);
    report.sustainedIdle={devices:8,rounds:idleRounds,cycles:idleRounds*8,requests:idleRounds*16,writes:0,maxReadsPerCycle:maxIdleReads,wallMs:performance.now()-idleStarted};
  }
  for(const intervalSeconds of [300,30]){
    const polls=8*86400/intervalSeconds,changed=Math.max(...[max.edit,max.body].map(x=>x.reads));
    const dailyReads=warm.reads+idle.reads*polls+changed*256+max.registration.reads*16+gc.reads*renderCount;
    const dailyWrites=warm.writes+Math.max(max.edit.writes,max.body.writes)*256+max.registration.writes*16+gc.writes*renderCount;
    const dailyRequests=warm.requests+2*polls+Math.max(max.edit.requests,max.body.requests)*256+max.registration.requests*16+gc.requests*renderCount;
    const dailyBodyTransferBytes=max.bodyTransferBytes*256;
    const dailyMetadataNetworkBytes=warm.bytes+idle.bytes*polls+Math.max(max.edit.bytes,max.body.bytes-max.bodyTransferBytes)*256+max.registration.bytes*16+gc.bytes*renderCount;
    // The bound charges each isolated generation in full; only HTTP polling
    // slots already performed by those cycles are deducted from request count.
    const perJob=Object.fromEntries(["reads","writes","requests","bytes"].map(k=>[k,Math.max(gc[k],publicGc[k])]));
    // Per-image bound verified below against real 25 MiB / 1 MiB byte paths.
    const imageUploadsPerDay=16,imageReads=130*imageUploadsPerDay,imageWrites=32*imageUploadsPerDay,imageRequests=10*imageUploadsPerDay;
    const scheduledRounds=256+16*2+renderCount*report.singleGenerationGc.scheduledRoundsPerDevice;
    const replacedRequests=Math.min(86400/intervalSeconds,scheduledRounds)*clients.length*2;
    const estimate={intervalSeconds,devices:8,editsPerDay:256,registrationsPerDay:16,retirementsAndExpiriesPerDay:renderCount,imageUploadsPerDay,imageBytesEach:1024*1024,
      dailyReads:imageReads+warm.reads+idle.reads*polls+changed*256+max.registration.reads*16+perJob.reads*renderCount,
      dailyWrites:imageWrites+warm.writes+Math.max(max.edit.writes,max.body.writes)*256+max.registration.writes*16+perJob.writes*renderCount,
      dailyRequests:imageRequests+warm.requests+2*polls+Math.max(max.edit.requests,max.body.requests)*256+max.registration.requests*16+perJob.requests*renderCount-replacedRequests,
      dailyMetadataNetworkBytes:warm.bytes+idle.bytes*polls+Math.max(max.edit.bytes,max.body.bytes-max.bodyTransferBytes)*256+max.registration.bytes*16+perJob.bytes*renderCount,dailyBodyTransferBytes,dailyImageNetworkBytes:imageUploadsPerDay*9*1024*1024,dailyPublicBackupNetworkBytes:renderCount/2*1024*1024,
      estimatedArticleR2:{puts:256,gets:256*8,writtenBytes:max.bodyTransferBytes/9*256,readBytes:max.bodyTransferBytes/9*256*8},
      estimatedImageR2:{basis:"One MiB per managed generation; byte estimates, not a 24-hour replay",puts:renderCount+imageUploadsPerDay,gets:renderCount*3+imageUploadsPerDay*9,removes:renderCount*2,readBytes:(renderCount*3+imageUploadsPerDay*9)*1024*1024,writtenBytes:(renderCount+imageUploadsPerDay)*1024*1024},
      estimatedS3:{basis:"Private-independent S3 calls per public retirement: initial GET, identity HEAD, verified GET, conditional DELETE, absence HEAD; one MiB per object",publicRetirements:renderCount/2,gets:renderCount,heads:renderCount,removes:renderCount/2,readBytes:renderCount*1024*1024},
      unamortizedUpperBound:{dailyReads:dailyReads+imageReads+(perJob.reads-gc.reads)*renderCount,dailyWrites:dailyWrites+imageWrites+(perJob.writes-gc.writes)*renderCount,dailyRequests:dailyRequests+imageRequests+(perJob.requests-gc.requests)*renderCount,dailyMetadataNetworkBytes:dailyMetadataNetworkBytes+(perJob.bytes-gc.bytes)*renderCount},perJob};
    estimate.dailyReads+=analyticsCost.reads;estimate.dailyWrites+=analyticsCost.writes;
    estimate.dailyRequests+=analyticsCost.requests;estimate.dailyMetadataNetworkBytes+=analyticsCost.bytes;
    assert.ok(estimate.dailyReads<4000000,JSON.stringify(estimate));assert.ok(estimate.dailyWrites<80000,JSON.stringify(estimate));assert.ok(estimate.dailyRequests<80000,JSON.stringify(estimate));
    assert.ok(estimate.dailyMetadataNetworkBytes<512*1024*1024);assert.ok(dailyBodyTransferBytes<256*1024*1024);t.diagnostic(JSON.stringify({assets:size,...estimate}));
  }
  originalLatencies??=[...latencies];originalLatencies.sort((a,b)=>a-b);idleLatencies?.sort((a,b)=>a-b);
  latencies.sort((a,b)=>a-b);localMs.sort((a,b)=>a-b);const pct=(xs,p)=>xs[Math.max(0,Math.ceil(xs.length*p)-1)];
  assert.ok(pct(originalLatencies,.99)<1000,'Original business P99 must pass independently of added idle requests');
  if(idleLatencies){assert.ok(pct(idleLatencies,.99)<1000);report.sustainedIdle.httpMs={p50:pct(idleLatencies,.5),p95:pct(idleLatencies,.95),p99:pct(idleLatencies,.99)};}
  assert.ok(pct(latencies,.99)<1000);assert.ok(pct(localMs,.99)<1000);
  const cpu=process.cpuUsage(localCpuStart);t.diagnostic(JSON.stringify({assets:size,warm,max,report,resources,httpMs:{p50:pct(originalLatencies,.5),p95:pct(originalLatencies,.95),p99:pct(originalLatencies,.99)},allHttpMs:{p50:pct(latencies,.5),p95:pct(latencies,.95),p99:pct(latencies,.99)},localPlannerMs:{p50:pct(localMs,.5),p99:pct(localMs,.99),calculations:localMs.length},driverCpuMs:(cpu.user+cpu.system)/1000,driverWallMs:performance.now()-localStart,driverRssBytes:process.memoryUsage().rss,heapMeasurement:inspectHeap?"Attached inspector; heap budget enforced":"No attached inspector; OS process measurement",peakSampledHeapBytes:inspectHeap?peakHeapBytes:null,peakBlobProbe,expiryR2:expired.io}));
});
