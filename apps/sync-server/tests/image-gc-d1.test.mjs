import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { unstable_dev } from "wrangler";
import { IMAGE_GC_WAIT_MS, IMAGE_GC_RECOVERY_MS } from "../dist/image-gc.js";

test("D1 and R2 execute client-approved retirement, verified restore and backup expiry", { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "wcb-gc-d1-"));
  assert.equal(resolve(dirname(directory)), resolve(tmpdir()));
  let worker;
  t.after(async () => { if (worker) await worker.stop(); await rm(directory, { recursive: true, force: true }); });
  await promisify(execFile)(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "d1", "migrations", "apply", "DB", "--local", "--persist-to", directory]);
  const token = randomBytes(32).toString("hex");
  worker = await unstable_dev("tests/image-gc-worker.ts", {
    local: true, ip: "127.0.0.1", port: 0, persistTo: directory, vars: { GC_TEST_TOKEN: token },
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true }, logLevel: "warn",
  });
  const base = `http://127.0.0.1:${worker.port}`;
  const headers = { Authorization: `Bearer ${token}` };
  async function rpc(action, value) {
    const response = await fetch(base + action, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(value) });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  }
  await rpc("/sql", [["UPDATE sync_identity SET claimed=1,seed_status='ready'"], ["INSERT INTO sync_devices(id,name,token_hash,created_at,revoked_at) VALUES('gc-device','GC device',?,0,NULL)", "a".repeat(64)]]);
  const [[state]] = await rpc("/sql", [["SELECT * FROM sync_watermarks"]]);
  const client = { instanceId: state.instance_id, epoch: state.epoch, deviceId: "gc-device", tokenHash: "a".repeat(64) };
  const frame=async()=>{const [[s]]=await rpc('/sql',[["SELECT g.revision,s.head_cursor FROM image_gc_state g CROSS JOIN sync_watermarks s"]]);return {revision:s.revision,headCursor:s.head_cursor};};
  async function admit(copyId,action='retire',jobId=null) {
    const [[copy]]=await rpc('/sql',[["SELECT * FROM image_gc_copies WHERE id=?",copyId]]);
    if(action==='retire')await rpc('/coord/intents',{client,...await frame(),changes:[{copyId,generation:copy.generation,state:'waiting',dueAt:0}]});
    else await rpc('/sql',[["UPDATE image_gc_jobs SET expires_at=0 WHERE id=?",jobId]]);
    const f=await frame(),plan=await rpc('/coord/plans',{client,...f,items:[{copyId,generation:copy.generation,action,jobId,retainMs:IMAGE_GC_RECOVERY_MS}]});
    await rpc('/coord/ack',{client,...f,planId:plan.id,digest:plan.digest,complete:true,barrierPersisted:true,allowed:[0]});
    assert.equal((await rpc('/coord/admit',{client,...f,planId:plan.id})).admitted,1);
  }
  // Existing unmanaged copies retain their linear compatibility budget.
  // Managed graphs and repeated multi-device cycles are budgeted in image-gc-performance.test.mjs.
  for (const size of [754, 1508]) {
    await rpc("/sql", [[`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<?)
      INSERT INTO image_gc_copies(id,backend,scope,object_key,generation,source_sha256,content_sha256,size_bytes,managed,state,created_at,created_epoch)
      SELECT printf('cost-%04d',x),'private','cost',printf('key-%04d',x),'legacy',printf('%064d',x),printf('%064d',x),1,0,'live',0,? FROM n`, size, state.epoch],
      ["INSERT INTO image_gc_private_heads SELECT source_sha256,id FROM image_gc_copies WHERE scope='cost'"]]);
    const [indexes] = await rpc("/sql", [["PRAGMA index_list('image_gc_private_heads')"]]);
    assert.equal(indexes.length, 1, "Budget the existing primary-key schema without an extra index");
    const registration = { client, copyId: "offline-cost", generation: "offline-cost-generation", sha256: "d".repeat(64),
      contentSha256: "e".repeat(64), scope: "f".repeat(64), bytes: 1, publicUrl: "https://images.example/offline.webp", version: null, protected: false,
      key: `cost/wcbgc-s3-${client.instanceId}-${client.epoch}-offline-cost-generation.webp` };
    for (let repeat = 0; repeat < 2; repeat++) {
      const { result, queries } = await rpc("/register-cost", registration);
      assert.equal(result.copyId, registration.copyId);
      const reads = queries.reduce((sum, query) => sum + query.rowsRead, 0);
      assert.ok(reads <= 64, `Public registration read ${reads} rows with ${size} existing copies`);
      t.diagnostic(`Public registration with ${size} existing copies, repeat ${repeat}: ${reads} rows read`);
    }
    await rpc("/sql", [["DELETE FROM image_gc_public_locations WHERE copy_id='offline-cost'"], ["DELETE FROM image_gc_copies WHERE id='offline-cost'"]]);
    for (let repeat = 0; repeat < 2; repeat++) {
      const { feed, queries } = await rpc("/feed-cost", { client, timestamp: Date.now() });
      assert.equal(feed.copies.length, size);
      assert.ok(feed.copies.every(copy => copy.current && copy.state === "live"));
      assert.deepEqual(feed.candidates, []);
      const copyQuery = queries.find(query => query.sql.startsWith("SELECT c.*,p.public_url"));
      assert.ok(copyQuery.rowsRead <= size * 3, JSON.stringify(copyQuery));
      const total = queries.reduce((sum, query) => sum + query.rowsRead, 0);
      assert.ok(total <= size * 10 + 1000, `GC feed read ${total} rows for ${size} copies`);
      t.diagnostic(`GC feed ${size} copies, repeat ${repeat}: ${total} total rows read, ${copyQuery.rowsRead} copy rows read`);
    }
    await rpc("/sql", [["DELETE FROM image_gc_private_heads"], ["DELETE FROM image_gc_copies WHERE scope='cost'"]]);
  }
  const bytes = Buffer.from("R2 owned immutable render"), hash = createHash("sha256").update(bytes).digest("hex");
  const now = Date.now(), old = now - 40 * 86400000;
  const entity = (type, id, payload) => ["INSERT INTO sync_entities VALUES(?,?,1,?,NULL,?)", type, id, JSON.stringify(payload), old];
  await rpc("/sql", [
    entity("asset", "source", { sha256: "f".repeat(64), kind: "original", sourceKey: null }),
    entity("image_project", "project", { baseAssetId: "source", assetIds: ["source"] }),
    ...Array.from({ length: 6 }, (_, index) => [
      entity("asset", `output-${index}`, { sha256: index ? index.toString().padStart(64, "0") : hash, sourceKey: `image-render:render-${index}` }),
      entity("image_render", `render-${index}`, { projectId: "project", outputAssetId: `output-${index}`, assetIds: ["source"], createdAt: old + index }),
    ]).flat(),
  ]);
  const uploaded = await fetch(base + "/put", { method: "POST", headers: { ...headers, "X-Test-Client": JSON.stringify(client), "X-Test-Hash": hash }, body: bytes });
  assert.equal(uploaded.status, 200, await uploaded.clone().text());
  const copy = await uploaded.json();
  const feed = await rpc("/feed", { client, timestamp: now });
  assert.deepEqual(feed.candidates,[]);
  await admit(copy.copyId);
  const job = await rpc("/begin", { client, copyId: copy.copyId, roundId: feed.roundId, timestamp: now + IMAGE_GC_WAIT_MS });
  await rpc("/run", { client, jobId: job.id, timestamp: now + IMAGE_GC_WAIT_MS });
  assert.equal((await rpc("/location", { client, hash })).state, "retired");
  const restored = await rpc("/restore", { client, hash });
  assert.notEqual(restored.key, copy.key);
  await admit(copy.copyId,"expireBackup",job.id);
  await rpc("/expire", { client, jobId: job.id, timestamp: now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS });
  const generations = await rpc("/feed", { client, timestamp: now });
  assert.equal(generations.copies.find(item => item.id === copy.copyId).current, false);
  assert.equal(generations.copies.find(item => item.id === restored.copyId).current, true);
  assert.equal((await rpc("/location", { client, hash })).id, restored.copyId);
  const encoded=Buffer.from("actual public encoding differs from raw");const encodedHash=createHash("sha256").update(encoded).digest("hex");
  const input={client,sha256:hash,contentSha256:encodedHash,bytes:encoded.length,scope:"b".repeat(64),prefix:"test/profile",format:"webp"};
  const publicCopy=await rpc("/public-reserve",input);assert.deepEqual(await rpc("/public-reserve",input),publicCopy);
  await rpc("/public-commit",{client,copyId:publicCopy.copyId,publicUrl:"https://images.example/"+publicCopy.key,version:null});
  const publicFeed=await rpc("/feed",{client,timestamp:now});
  await admit(publicCopy.copyId);
  const publicJob=await rpc("/begin",{client,copyId:publicCopy.copyId,roundId:publicFeed.roundId,timestamp:now+IMAGE_GC_WAIT_MS});
  const backup={client,jobId:publicJob.id,encoded:encoded.toString("base64")};
  await rpc("/public-backup",backup);await rpc("/public-backup",backup);
  await rpc("/public-complete",{client,jobId:publicJob.id});
  assert.deepEqual(Buffer.from(await rpc("/public-read",{client,jobId:publicJob.id})),encoded);
  const replacement=await rpc("/public-reserve",input);assert.notEqual(replacement.key,publicCopy.key);
  await rpc("/public-commit",{client,copyId:replacement.copyId,publicUrl:"https://images.example/"+replacement.key,version:null});
  await rpc("/public-restored",{client,jobId:publicJob.id,copyId:replacement.copyId});
  await rpc("/sql",[["UPDATE image_gc_jobs SET expires_at=0 WHERE id=?",publicJob.id]]);
  await admit(publicCopy.copyId,"expireBackup",publicJob.id);
  assert.equal((await rpc("/public-expire",{client,jobId:publicJob.id})).expired,true);

  let revision = 0;
  for (const size of [1000, 2000]) {
    await rpc("/sql", [
      [`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<?)
        INSERT OR IGNORE INTO sync_entities SELECT 'asset',printf('published-cost-%04d',x),1,
        json_object('sha256',printf('%064x',x+10000),'kind','original'),NULL,0 FROM n`, size],
      [`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<?)
        INSERT OR IGNORE INTO image_gc_protections SELECT printf('%064x',x+10000),'published','other-article',0 FROM n`, size],
    ]);
    for (let repeat = 0; repeat < 2; repeat++) {
      const [[watermarks]] = await rpc("/sql", [["SELECT * FROM sync_watermarks"]]);
      const operation = { operationId: `publication-${size}-${repeat}`, mutations: [{ entityType: "entry", entityId: "published-cost-article",
        baseRevision: revision, operation: "upsert", payload: { kind: "article", title: "Published", status: "published",
          contentMd: `updated-${revision}`, assetIds: ["published-cost-0001", "published-cost-0001"], coverAssetId: "published-cost-0002" } }] };
      operation.declarations={pins:[1,2].map(n=>({sha256:(n+10000).toString(16).padStart(64,'0'),reason:'published',owner:'published-cost-article'})),blobs:[]};
      const f=await frame();const { result, queries } = await rpc("/apply-cost", { client, cursor: watermarks.head_cursor, operation,planning:{expectedHead:f.headCursor,gcRevision:f.revision} });
      assert.equal(result.status, "applied", JSON.stringify(result));
      revision++;
      const entityWrite = queries.find(query => query.sql.startsWith("INSERT INTO sync_entities"));
      assert.ok(entityWrite.rowsRead <= 64, `Publication entity write read ${entityWrite.rowsRead} rows for ${size} unrelated assets/pins`);
      const total = queries.reduce((sum, query) => sum + query.rowsRead, 0);
      assert.ok(total <= 150, `Published push exceeded the whole-operation linear budget: ${total} rows for ${size} assets/pins`);
      t.diagnostic(`Published push with ${size} unrelated assets/pins, repeat ${repeat}: ${entityWrite.rowsRead} entity-write rows; ${total} total rows`);
    }
  }
  const [pins] = await rpc("/sql", [["SELECT sha256 FROM image_gc_protections WHERE owner='published-cost-article' ORDER BY sha256"]]);
  assert.equal(pins.length, 2);
  const [triggers] = await rpc("/sql", [["SELECT sql FROM sqlite_schema WHERE name IN ('image_gc_publish_old','image_gc_publish_new','image_gc_publish_update')"]]);
  assert.equal(triggers.length,0,"Published image declarations are computed by the client");
});
