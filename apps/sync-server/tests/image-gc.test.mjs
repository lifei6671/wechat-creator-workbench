import {apply,localPlanner} from './reference-client.mjs';
import {gcIntents,gcPropose,gcAck,gcAdmit} from '../dist/gc-coordination.js';
import {coordination} from '../dist/client-planning.js';
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { openSqlite } from "../dist/adapters/sqlite.js";
import { authenticate, claim, connect } from "../dist/auth.js";
import { identity } from "../dist/storage.js";
import { seed } from "../dist/sync.js";
import { gcImportHistory, gcFeed, gcCheckpoint, gcProtect, gcBeginDelete, IMAGE_GC_WAIT_MS, IMAGE_GC_RECOVERY_MS } from "../dist/image-gc.js";
import { putManagedPrivate, privateLocation, gcRunPrivateJob, gcRestorePrivate, gcExpirePrivate as storageExpirePrivate } from "../dist/image-gc-store.js";
import { reservePublic, registerPublic, commitPublic, backupPublic, completePublic, publicBackup, restoredPublic, expirePublic } from "../dist/image-gc-s3.js";
import { createApp } from "../dist/app.js";
import { localFiles } from "../dist/adapters/local-files.js";

async function fixture(t, devices = 1) {
  const db = openSqlite(":memory:"); t.after(() => db.close());
  const key = randomBytes(32).toString("hex"), firstToken = randomBytes(32).toString("hex");
  const claimed = await claim(db, key, key, firstToken, "A");
  const state = await identity(db);
  const auth = await authenticate(db, `Bearer ${firstToken}`);
  const client = { instanceId: state.instance_id, epoch: state.epoch, deviceId: claimed.deviceId, tokenHash: auth.tokenHash };
  await seed(db, client, "begin"); await seed(db, client, "finish");
  let second;
  if (devices === 2) {
    const token = randomBytes(32).toString("hex");
    const joined = await connect(db, key, key, token, "B", state.instance_id, state.epoch);
    const authorization = await authenticate(db, `Bearer ${token}`);
    second = { ...client, deviceId: joined.deviceId, tokenHash: authorization.tokenHash };
  }
  const now = Date.now(), old = now - 40 * 86400000;
  const hash = index => index.toString(16).padStart(64, "0");
  const entity = (type, id, payload) => ["INSERT INTO sync_entities VALUES(?,?,1,?,NULL,?)", type, id, JSON.stringify(payload), old];
  await db.batch([
    entity("asset", "source", { sha256: "f".repeat(64), kind: "original", sourceKey: null, bytes: 100, width: 10, height: 10 }),
    entity("entry", "article", { status: "draft", contentMd: "", assetIds: [], coverAssetId: null }),
    entity("image_project", "project", { baseAssetId: "source", assetIds: ["source"] }),
    ...Array.from({ length: 8 }, (_, index) => [
      entity("asset", `output-${index}`, { sha256: hash(index), kind: "original", sourceKey: `image-render:render-${index}`, bytes: 100, width: 10, height: 10 }),
      entity("image_render", `render-${index}`, { projectId: "project", outputAssetId: `output-${index}`, assetIds: ["source"], createdAt: old + index }),
    ]).flat(),
    ["INSERT INTO image_gc_copies VALUES('copy-0','s3','test-bucket','unique-key','generation-1',?,?,100,1,'live',?,NULL,?)", hash(0), hash(0), old, state.epoch],
  ]);
  return { db, client, second, now, hash, firstToken };
}
const checkpoint = (db, client, feed, roots = []) => gcCheckpoint(db, client, {
  roundId: feed.roundId, revision: feed.revision, cursor: feed.cursor,
  capability: 1, complete: true, barrierPersisted: true, roots,
});


async function admit(db,client,copy,action='retire',jobId=null) {
 let clock=await coordination(db,client);
 if(action==='retire') {await gcIntents(db,client,{headCursor:clock.head_cursor,revision:clock.revision,changes:[{copyId:copy.id,generation:copy.generation,state:'waiting',dueAt:0}]});clock=await coordination(db,client);}
 const frame={headCursor:clock.head_cursor,revision:clock.revision};
 const plan=await gcPropose(db,client,{...frame,items:[{copyId:copy.id,generation:copy.generation,action,jobId,retainMs:IMAGE_GC_RECOVERY_MS}]});
 await gcAck(db,client,{...frame,planId:plan.id,digest:plan.digest,complete:true,barrierPersisted:true,allowed:[0]});
 return gcAdmit(db,client,{...frame,planId:plan.id});
}
async function privateFixture(t) {
 const base=await fixture(t),directory=await mkdtemp(join(tmpdir(),'wcb-gc-private-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const store=await localFiles(directory),bytes=Buffer.from('private immutable render'),hash=createHash('sha256').update(bytes).digest('hex');
 await base.db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.sha256',?) WHERE entity_type='asset' AND entity_id='output-0'",hash]]);
 const copy=await putManagedPrivate(base.db,store,base.client,hash,bytes.length,new Response(bytes).body);
 const [[row]]=await base.db.batch([["SELECT * FROM image_gc_copies WHERE id=?",copy.copyId]]);
 const admitted=await admit(base.db,base.client,row);assert.equal(admitted.admitted,1);
 const job=await gcBeginDelete(base.db,base.client,copy.copyId,'unused');
 return {...base,store,bytes,hash,copy,job};
}
async function gcExpirePrivate(db,store,client,jobId,timestamp=Date.now()) {
 const [[job],entities,blobs,copies,jobs,heads,pins,imports]=await db.batch([["SELECT * FROM image_gc_jobs WHERE id=?",jobId],...['sync_entities','sync_blobs','image_gc_copies','image_gc_jobs','image_gc_private_heads','image_gc_protections','image_gc_imports'].map(t=>['SELECT * FROM '+t])]);
 const copy=copies.find(c=>c.id===job.copy_id);
 const local=localPlanner(entities,blobs,copies,jobs,heads,pins,imports);let live,other;
 try {local.prepare('UPDATE sync_plan_graph_state SET evaluated_at=?').run(timestamp);live=local.prepare('SELECT 1 FROM sync_plan_live_hashes WHERE sha256=?').get(copy.source_sha256);other=local.prepare('SELECT 1 FROM sync_plan_recovery_hashes WHERE sha256=? AND origin_copy_id<>?').get(copy.source_sha256,copy.id);}finally{local.close();}
 const replaced=copies.some(c=>c.id===job.restored_copy_id&&c.state==='live');
 if(timestamp<job.expires_at||!replaced&&(live||other))throw Object.assign(Error('client retained recovery'),{code:'gc_recovery_retained'});
 await db.batch([["UPDATE image_gc_jobs SET expires_at=MIN(expires_at,?) WHERE id=?",Date.now(),jobId]]);
 const result=await admit(db,client,copy,'expireBackup',jobId);assert.equal(result.admitted,1);
 return storageExpirePrivate(db,store,client,jobId,timestamp);
}

test("data tags reuse copies while refreshing the cursor fence, and legacy clients still get full data", async t => {
  const { db, client, now } = await fixture(t);
  const first = await gcFeed(db, client, now);
  await db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.contentMd','body only') WHERE entity_type='entry' AND entity_id='article'"]]);
  const next = await gcFeed(db, client, now + 1, first.etag, first.dataTag);
  assert.equal(next.dataUnchanged, true);
  assert.equal(next.dataTag, first.dataTag);
  assert.deepEqual(next.copies, []);
  assert.deepEqual(next.jobs, []);
  assert.notEqual(next.roundId, first.roundId);
  await assert.rejects(checkpoint(db, client, first), { code: "client_planning_required" });
  await assert.rejects(checkpoint(db,client,next),{code:"client_planning_required"});
  assert.equal(await gcFeed(db, client, now + 2, next.etag, next.dataTag), null);
  const legacy = await gcFeed(db, client, now + 2);
  assert.equal(legacy.dataUnchanged, false);
  assert.deepEqual(legacy.copies, first.copies);
  const raced = { async batch(statements) {
    if (statements.length > 5) await db.batch([["INSERT INTO image_gc_public_locations VALUES('copy-0','https://images.example/changed',NULL)"]]);
    return db.batch(statements);
  } };
  const changed = await gcFeed(raced, client, now + 3, undefined, next.dataTag);
  assert.equal(changed.dataUnchanged, false);
  assert.equal(changed.copies.find(copy => copy.id === "copy-0").publicUrl, "https://images.example/changed");
});


test("copy insertion invalidates a data tag even before a private head or public URL exists", async t => {
  const { db, client, now } = await fixture(t);
  const first = await gcFeed(db, client, now);
  await db.batch([[`INSERT INTO image_gc_copies SELECT 'inserted',backend,scope,'new-key','new-generation',source_sha256,
    content_sha256,size_bytes,managed,state,created_at,due_at,created_epoch FROM image_gc_copies WHERE id='copy-0'`]]);
  const next = await gcFeed(db, client, now, first.etag, first.dataTag);
  assert.equal(next.dataUnchanged, false);
  assert.ok(next.copies.some(copy => copy.id === "inserted"));
});


test("delta feeds deliver changed copies, jobs and tombstones without losing untouched objects", async t => {
  const { db, client, now } = await fixture(t);
  const first = await gcFeed(db, client, now);
  await db.batch([["INSERT INTO image_gc_public_locations VALUES('copy-0','https://images.example/first',NULL)"]]);
  const next = await gcFeed(db, client, now, first.etag, first.dataTag, true);
  assert.equal(next.dataDelta, true);
  assert.deepEqual(next.copies.map(copy => copy.id), ["copy-0"]);
  await db.batch([[`INSERT INTO image_gc_copies SELECT 'second-copy',backend,scope,'second-key','new-generation',source_sha256,
    content_sha256,size_bytes,managed,state,created_at,due_at,created_epoch FROM image_gc_copies WHERE id='copy-0'`],
    ["INSERT OR IGNORE INTO image_gc_rounds VALUES(?,0,0,'[]',0)",next.roundId],
    ["INSERT INTO image_gc_jobs(id,copy_id,generation,round_id,executor,state,created_at) VALUES('delta-job','copy-0','generation-1',?,?,'claimed',0)", next.roundId, client.deviceId]]);
  const withJob = await gcFeed(db, client, now, next.etag, next.dataTag, true);
  assert.deepEqual(withJob.jobs.map(job => job.id), ["delta-job"]);
  assert.deepEqual(withJob.copies.map(copy => copy.id), ["second-copy"]);
  await db.batch([["DELETE FROM image_gc_jobs WHERE id='delta-job'"], ["DELETE FROM image_gc_copies WHERE id='second-copy'"]]);
  const removed = await gcFeed(db, client, now, withJob.etag, withJob.dataTag, true);
  assert.deepEqual(removed.removedCopies, ["second-copy"]);
  assert.deepEqual(removed.removedJobs, ["delta-job"]);
  const foreign = await gcFeed(db, client, now, undefined, "another-server:epoch:0:0", true);
  assert.equal(foreign.dataDelta, false);
  assert.deepEqual(foreign.copies.map(copy => copy.id), (await gcFeed(db, client, now)).copies.map(copy => copy.id));
});


test("copy state, public URL, private head and job changes invalidate conditional feed data", async t => {
  const { db, client, now } = await fixture(t);
  let previous = await gcFeed(db, client, now);
  await db.batch([["INSERT OR IGNORE INTO image_gc_rounds VALUES(?,0,0,'[]',0)",previous.roundId]]);
  for (const statement of [
    ["UPDATE image_gc_copies SET state='restoring' WHERE id='copy-0'"],
    ["INSERT INTO image_gc_public_locations VALUES('copy-0','https://images.example/first',NULL)"],
    ["UPDATE image_gc_public_locations SET public_url='https://images.example/second' WHERE copy_id='copy-0'"],
    ["INSERT INTO image_gc_private_heads SELECT source_sha256,id FROM image_gc_copies WHERE id='copy-0'"],
    ["INSERT INTO image_gc_jobs(id,copy_id,generation,round_id,executor,state,created_at) VALUES('conditional-job','copy-0','generation-1',?,?,'claimed',0)", previous.roundId, client.deviceId],
    ["UPDATE image_gc_jobs SET state='backing_up' WHERE id='conditional-job'"],
    ["DELETE FROM image_gc_public_locations WHERE copy_id='copy-0'"],
  ]) {
    await db.batch([statement]);
    const next = await gcFeed(db, client, now, previous.etag);
    assert.ok(next, statement[0]);
    assert.notEqual(next.etag, previous.etag, statement[0]);
    previous = next;
  }
});


test("completed offline public uploads register idempotently without changing URLs or admitting retired generations", async t => {
  const { db, client, now, hash } = await fixture(t);
  const input = { copyId: "offline-copy", generation: "offline-generation", sha256: hash(0), contentSha256: "c".repeat(64),
    scope: "b".repeat(64), key: `uploads/wcbgc-s3-${client.instanceId}-${client.epoch}-offline-generation.webp`,
    publicUrl: "https://images.example/immutable.webp", version: null, bytes: 100, protected: false };
  assert.deepEqual(await registerPublic(db, client, input), { registered: true, copyId: input.copyId });
  assert.deepEqual(await registerPublic(db, client, input), { registered: true, copyId: input.copyId });
  await assert.rejects(registerPublic(db, client, { ...input, contentSha256: "d".repeat(64) }), { code: "gc_object_identity_changed" });
  await assert.rejects(registerPublic(db, client, { ...input, publicUrl: "https://images.example/different.webp" }), { code: "gc_object_identity_changed" });
  await assert.rejects(registerPublic(db, client, { ...input, key: "uploads/wcbgc-s3-another-epoch.webp" }), { code: "invalid_gc_location" });
  const feed = await gcFeed(db, client, now);
  assert.ok(feed.copies.some(copy=>copy.id===input.copyId));
  const [[registered]]=await db.batch([["SELECT * FROM image_gc_copies WHERE id=?",input.copyId]]);
  await admit(db,client,registered);
  await gcBeginDelete(db,client,input.copyId,'unused');
  await assert.rejects(registerPublic(db, client, input), { code: "gc_object_identity_changed" });
  const [[copy]] = await db.batch([["SELECT c.state,p.public_url FROM image_gc_copies c JOIN image_gc_public_locations p ON p.copy_id=c.id WHERE c.id=?", input.copyId]]);
  assert.equal(copy.state, "deleting");
  assert.equal(copy.public_url, input.publicUrl);
});


test("offline registration cannot commit after the submitting device is revoked", async t => {
  const { db, client, hash } = await fixture(t);
  const input = { copyId: "revoked-copy", generation: "revoked-generation", sha256: hash(0), contentSha256: hash(0),
    scope: "b".repeat(64), key: `uploads/wcbgc-s3-${client.instanceId}-${client.epoch}-revoked-generation.webp`,
    publicUrl: "https://images.example/revoked.webp", version: null, bytes: 100, protected: true };
  let revoked = false;
  const raced = { batch: async statements => {
    if (!revoked && statements[0][0].includes("INSERT INTO image_gc_authorization")) {
      revoked = true;
      await db.batch([["UPDATE sync_devices SET revoked_at=1 WHERE id=?", client.deviceId]]);
    }
    return db.batch(statements);
  } };
  await assert.rejects(registerPublic(raced, client, input), { code: "invalid_device" });
  const [[row]] = await db.batch([["SELECT count(*) AS copies FROM image_gc_copies WHERE id=?", input.copyId]]);
  assert.equal(row.copies, 0);
});


test("verified bytes can restore an expired logical hash into a new key and a late old-key delete cannot erase it", async t => {
  const { db, client, now } = await fixture(t);
  const directory = await mkdtemp(join(tmpdir(), "wcb-gc-store-"));
  assert.equal(resolve(dirname(directory)), resolve(tmpdir()));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await localFiles(directory);
  const bytes = Buffer.from("immutable image bytes"), hash = createHash("sha256").update(bytes).digest("hex");
  const first = await putManagedPrivate(db, store, client, hash, bytes.length, new Response(bytes).body);
  assert.notEqual(first.key, hash);
  await db.batch([
    ["UPDATE image_gc_copies SET state='expired' WHERE id=?", first.copyId],
    ["INSERT INTO image_gc_rounds VALUES('old-round',0,0,'[]',0)"],
    ["INSERT INTO image_gc_jobs(id,copy_id,generation,round_id,executor,state,created_at) VALUES('old-job',?,?,'old-round',?,'expired',0)", first.copyId, first.generation, client.deviceId],
  ]);
  const restored = await putManagedPrivate(db, store, client, hash, bytes.length, new Response(bytes).body, now + 1);
  assert.notEqual(restored.key, first.key);
  assert.notEqual(restored.generation, first.generation);
  await store.remove(first.key);
  const location = await privateLocation(db, hash);
  assert.equal(location.object_key, restored.key);
  assert.deepEqual(Buffer.from(await new Response(await store.get(location.object_key)).arrayBuffer()), bytes);
  await gcProtect(db, client, [hash], "clipboard");
});

test("a private head move invalidates both copies in a delta", async t => {
  const { db, client, store, copy, now, hash, bytes } = await privateFixture(t);
  const before = await gcFeed(db, client, now);
  const replacement = await putManagedPrivate(db, store, client, hash, bytes.length, new Response(bytes).body);
  const after = await gcFeed(db, client, now, before.etag, before.dataTag, true);
  assert.equal(after.copies.find(item => item.id === copy.copyId).current, false);
  assert.equal(after.copies.find(item => item.id === replacement.copyId).current, true);
});


test("private retirement requires a verified byte backup and remains resumable after readback failure", async t => {
  const { db, client, store, copy, job, now, hash } = await privateFixture(t);
  let removed = 0;
  const corrupt = { ...store,
    get: key => key.startsWith("wcbgc_recycle_") ? Promise.resolve(new Response("corrupt").body) : store.get(key),
    remove: async key => { removed++; await store.remove(key); },
  };
  await assert.rejects(gcRunPrivateJob(db, corrupt, client, job.id, now + IMAGE_GC_WAIT_MS), { code: "gc_blob_size_mismatch" });
  assert.equal(removed, 0);
  assert.ok(await store.head(copy.key));
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  assert.equal(await store.head(copy.key), null);
  const [[saved]] = await db.batch([["SELECT * FROM image_gc_jobs WHERE id=?", job.id]]);
  assert.equal(saved.backup_verified, 1);
  assert.ok(await store.head(saved.backup_key));
  assert.equal((await privateLocation(db, hash)).state, "retired");
});


test("a delete already in flight only removes its retired generation after a new verified copy becomes current", { timeout: 30000 }, async t => {
  const { db, client, store, copy, job, now, bytes, hash } = await privateFixture(t);
  let begin, release;
  const started = new Promise(resolve => { begin = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  const slow = { ...store, remove: async key => { begin(); await resumed; await store.remove(key); } };
  const deleting = gcRunPrivateJob(db, slow, client, job.id, now + IMAGE_GC_WAIT_MS);
  await Promise.race([started, deleting.then(() => { throw new Error("delete did not enter object I/O"); })]);
  let restored;
  try { restored = await putManagedPrivate(db, store, client, hash, bytes.length, new Response(bytes).body); }
  finally { release(); }
  await deleting;
  assert.equal(await store.head(copy.key), null);
  const head = await privateLocation(db, hash);
  assert.equal(head.id, restored.copyId);
  assert.deepEqual(Buffer.from(await new Response(await store.get(head.object_key)).arrayBuffer()), bytes);
  await gcProtect(db, client, [hash], "clipboard");
});


test("restoration reads verified recovery bytes and publishes a new current generation", async t => {
  const { db, client, store, copy, job, now, hash, bytes } = await privateFixture(t);
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  const restored = await gcRestorePrivate(db, store, client, hash, true);
  assert.notEqual(restored.key, copy.key);
  const head = await privateLocation(db, hash);
  assert.equal(head.id, restored.copyId);
  assert.deepEqual(Buffer.from(await new Response(await store.get(head.object_key)).arrayBuffer()), bytes);
  const [[pins]] = await db.batch([["SELECT count(*) AS count FROM image_gc_protections WHERE reason='restoring'"]]);
  assert.equal(pins.count, 0);
});


test("an expired recovery remains expired after a failed restore rather than staying in progress", async t => {
  const { db, client, store, job, now, hash } = await privateFixture(t);
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  const [[saved]] = await db.batch([["SELECT backup_key FROM image_gc_jobs WHERE id=?", job.id]]);
  await store.remove(saved.backup_key);
  await db.batch([
    ["UPDATE image_gc_jobs SET state='expired',backup_key=NULL,backup_verified=0 WHERE id=?", job.id],
    ["UPDATE image_gc_copies SET state='expired' WHERE id=(SELECT copy_id FROM image_gc_jobs WHERE id=?)", job.id],
  ]);
  await assert.rejects(gcRestorePrivate(db, store, client, hash), { code: "gc_recovery_expired" });
  assert.equal((await privateLocation(db, hash)).state, "expired");
  const [[pins]] = await db.batch([["SELECT count(*) AS count FROM image_gc_protections WHERE reason='restoring'"]]);
  assert.equal(pins.count, 0);
});


test("expired backup metadata does not hide another registered valid copy of the same bytes", async t => {
  const { db, client, store, job, now, hash, bytes, copy } = await privateFixture(t);
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  await putManagedPrivate(db, store, client, hash, bytes.length, new Response(bytes).body);
  const [[saved]] = await db.batch([["SELECT backup_key FROM image_gc_jobs WHERE id=?", job.id]]);
  await store.remove(saved.backup_key);
  await db.batch([
    ["UPDATE image_gc_jobs SET state='expired',backup_key=NULL,backup_verified=0 WHERE id=?", job.id],
    ["UPDATE image_gc_copies SET state='expired' WHERE id=?", copy.copyId],
    ["UPDATE image_gc_private_heads SET copy_id=? WHERE sha256=?", copy.copyId, hash],
  ]);
  const restored = await gcRestorePrivate(db, store, client, hash);
  assert.deepEqual(Buffer.from(await new Response(await store.get(restored.key)).arrayBuffer()), bytes);
});


test("private recovery bytes expire after their retention period while immutable render metadata remains", async t => {
  const { db, client, store, job, now, hash } = await privateFixture(t);
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  await assert.rejects(gcExpirePrivate(db, store, client, job.id, now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS - 1), { code: "gc_recovery_retained" });
  const [[saved]] = await db.batch([["SELECT backup_key FROM image_gc_jobs WHERE id=?", job.id]]);
  await gcExpirePrivate(db, store, client, job.id, now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS);
  assert.equal(await store.head(saved.backup_key), null);
  assert.equal((await privateLocation(db, hash)).state, "expired");
  const [[renders]] = await db.batch([["SELECT count(*) AS count FROM sync_entities WHERE entity_type='image_render'"]]);
  assert.equal(renders.count, 8);
  await assert.rejects(gcRestorePrivate(db, store, client, hash), { code: "gc_recovery_expired" });
});


test("recovery expiry and restoration cannot claim the same backup concurrently", { timeout: 30000 }, async t => {
  const { db, client, store, job, now, hash } = await privateFixture(t);
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  let begin, release;
  const started = new Promise(resolve => { begin = resolve; });
  const resumed = new Promise(resolve => { release = resolve; });
  const slow = { ...store, remove: async key => { begin(); await resumed; await store.remove(key); } };
  const expiring = gcExpirePrivate(db, slow, client, job.id, now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS);
  await Promise.race([started, expiring.then(() => { throw new Error("expiry did not enter object I/O"); })]);
  try { await assert.rejects(gcRestorePrivate(db, store, client, hash), { code: "gc_restore_busy" }); }
  finally { release(); }
  await expiring;
});

test("expiry resumes an already committed claim after a lost response", async t => {
  const { db, client, store, job, now, hash } = await privateFixture(t);
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  let once = true;
  const lost = { batch: async statements => {
    const rows = await db.batch(statements);
    if (once && statements.some(([sql]) => sql.includes("UPDATE image_gc_jobs AS j"))) { once = false; throw Error("lost response after claim"); }
    return rows;
  } };
  await assert.rejects(gcExpirePrivate(lost, store, client, job.id, now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS));
  await assert.rejects(gcRestorePrivate(db, store, client, hash), { code: "gc_restore_busy" });
  assert.equal((await gcExpirePrivate(db, store, client, job.id, now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS)).expired, true);
});

test("successful restore retry releases previous transient restore intents", async t => {
  const { db, client, store, job, now, hash } = await privateFixture(t);
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  await assert.rejects(gcRestorePrivate(db, { ...store, get: async () => { throw Error("transient read"); } }, client, hash));
  await gcRestorePrivate(db, store, client, hash);
  const [[pins]] = await db.batch([["SELECT count(*) AS count FROM image_gc_protections WHERE reason='restoring'"]]);
  assert.equal(pins.count, 0);
});


test("public mutation batches reject credentials revoked after request authentication", async t => {
  const { db,client,hash }=await fixture(t);
  const copy=await reservePublic(db,client,{sha256:hash(0),contentSha256:hash(0),bytes:100,scope:"a".repeat(64),prefix:"work",format:"webp"});
  let checked=false;
  const raced={batch:async statements=>{
    if(!checked&&statements[0][0].includes("INSERT INTO image_gc_authorization")) {checked=true;await db.batch([["UPDATE sync_devices SET revoked_at=1 WHERE id=?",client.deviceId]]);}
    return db.batch(statements);
  }};
  await assert.rejects(commitPublic(raced,client,{copyId:copy.copyId,publicUrl:"https://images.example/"+copy.key,version:null}),{code:"invalid_device"});
  const [[row]]=await db.batch([["SELECT state FROM image_gc_copies WHERE id=?",copy.copyId]]);assert.equal(row.state,"uploading");
});

test("streamed private uploads expose no metadata on malformed input or failed readback", async t => {
  const {db,client,store,hash,bytes,copy}=await privateFixture(t);
  const [[before]]=await db.batch([["SELECT count(*) AS n FROM image_gc_copies"]]);
  for(const [data,size,code] of [[bytes.subarray(1),bytes.length,'blob_length_mismatch'],[Buffer.concat([bytes,bytes]),bytes.length,'blob_length_mismatch'],[Buffer.alloc(bytes.length),bytes.length,'blob_checksum_mismatch']]) {
    await assert.rejects(putManagedPrivate(db,store,client,hash,size,new Response(data).body),{code});
  }
  await assert.rejects(putManagedPrivate(db,{...store,get:async()=>null},client,hash,bytes.length,new Response(bytes).body),{code:'gc_blob_unavailable'});
  await assert.rejects(putManagedPrivate(db,{...store,get:async()=>new Response(Buffer.alloc(bytes.length)).body},client,hash,bytes.length,new Response(bytes).body),{code:'gc_blob_checksum_mismatch'});
  const [[after]]=await db.batch([["SELECT count(*) AS n FROM image_gc_copies"]]);
  assert.equal(after.n,before.n);assert.equal((await privateLocation(db,hash)).id,copy.copyId);
});

test("private upload rechecks device and epoch after streaming and before publication", async t => {
  for(const change of ['revoked','epoch']) await t.test(change,async t=>{
    const {db,client,store,hash,bytes,copy}=await privateFixture(t);
    const raced={...store,get:async key=>{const value=await store.get(key);await db.batch([change==='revoked'?["UPDATE sync_devices SET revoked_at=1 WHERE id=?",client.deviceId]:["UPDATE sync_identity SET epoch='new-epoch'"]]);return value;}};
    await assert.rejects(putManagedPrivate(db,raced,client,hash,bytes.length,new Response(bytes).body),{code:'gc_upload_superseded'});
    assert.equal((await privateLocation(db,hash)).id,copy.copyId);
    const [[job]]=await db.batch([["SELECT state,restored_copy_id FROM image_gc_jobs WHERE copy_id=?",copy.copyId]]);
    assert.equal(job.restored_copy_id,null);assert.notEqual(job.state,'restored');
  });
});

test("concurrent same-hash uploads and a lost publication response preserve the published generation", async t => {
  const {db,client,store,hash,bytes}=await privateFixture(t);
  const copies=await Promise.all([0,1].map(()=>putManagedPrivate(db,store,client,hash,bytes.length,new Response(bytes).body)));
  assert.notEqual(copies[0].key,copies[1].key);
  const lost={batch:async statements=>{const result=await db.batch(statements);if(statements[0][0].includes('INSERT INTO image_gc_copies'))throw Error('lost publication response');return result;}};
  await assert.rejects(putManagedPrivate(lost,store,client,hash,bytes.length,new Response(bytes).body),/lost publication/);
  const head=await privateLocation(db,hash);assert.ok(!copies.some(c=>c.copyId===head.id));
  assert.deepEqual(Buffer.from(await new Response(await store.get(head.object_key)).arrayBuffer()),bytes);
});

test("a late private replacement preserves an in-flight backup expiry claim", {timeout:30000}, async t=>{
  const {db,client,store,hash,bytes,job,now}=await privateFixture(t);
  await gcRunPrivateJob(db,store,client,job.id,now+IMAGE_GC_WAIT_MS);
  let begin,release;const started=new Promise(r=>begin=r),resumed=new Promise(r=>release=r);
  const slow={...store,remove:async key=>{begin();await resumed;await store.remove(key);}};
  const expiry=gcExpirePrivate(db,slow,client,job.id,now+IMAGE_GC_WAIT_MS+IMAGE_GC_RECOVERY_MS);
  await Promise.race([started,expiry.then(()=>{throw Error('expiry did not reach storage');})]);
  let replacement;
  try {replacement=await putManagedPrivate(db,store,client,hash,bytes.length,new Response(bytes).body);
    const [[claimed]]=await db.batch([["SELECT state,restored_copy_id FROM image_gc_jobs WHERE id=?",job.id]]);
    assert.equal(claimed.state,'expiring');assert.equal(claimed.restored_copy_id,replacement.copyId);
  } finally {release();}
  await expiry;
  const [[expired]]=await db.batch([["SELECT state,backup_key,backup_verified FROM image_gc_jobs WHERE id=?",job.id]]);
  assert.deepEqual(expired,{state:'expired',backup_key:null,backup_verified:0});
  assert.equal((await privateLocation(db,hash)).id,replacement.copyId);
  assert.deepEqual(Buffer.from(await new Response(await store.get(replacement.key)).arrayBuffer()),bytes);
});
