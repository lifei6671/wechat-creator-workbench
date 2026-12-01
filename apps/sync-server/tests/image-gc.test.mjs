import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { openSqlite } from "../dist/adapters/sqlite.js";
import { authenticate, claim, connect } from "../dist/auth.js";
import { identity } from "../dist/storage.js";
import { seed, apply } from "../dist/sync.js";
import { gcImportHistory, gcFeed, gcCheckpoint, gcProtect, gcBeginDelete, gcExpiryCheck, IMAGE_GC_WAIT_MS, IMAGE_GC_RECOVERY_MS } from "../dist/image-gc.js";
import { putManagedPrivate, privateLocation, gcRunPrivateJob, gcRestorePrivate, gcExpirePrivate } from "../dist/image-gc-store.js";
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

test("unchanged conditional feeds and identical checkpoints do not replan or rewrite metadata", async t => {
  const { db, client, now, hash } = await fixture(t);
  const first = await gcFeed(db, client, now);
  await checkpoint(db, client, first, [hash(1), hash(2)]);
  const current = await gcFeed(db, client, now);
  const statements = [];
  const counted = { async batch(input) { statements.push(...input.map(([sql]) => sql)); return db.batch(input); } };
  assert.equal(await gcFeed(counted, client, now + 300000, current.etag), null);
  assert.deepEqual(await checkpoint(counted, client, current, [hash(2), hash(1)]), { accepted: true });
  assert.ok(statements.every(sql => sql.startsWith("SELECT")), statements.join("\n"));
  assert.ok(statements.every(sql => !sql.includes("image_gc_live_hashes") && !sql.includes("image_gc_copies")));
  const failed = { async batch() { throw Error("D1 unavailable"); } };
  await assert.rejects(gcFeed(failed, client, now, current.etag), /D1 unavailable/);
  await db.batch([["UPDATE sync_devices SET revoked_at=1 WHERE id=?", client.deviceId]]);
  await assert.rejects(gcFeed(db, client, now, current.etag), { code: "invalid_device" });
});

test("a thirty-day retention deadline replans even without any entity or device change", async t => {
  const { db, client, now } = await fixture(t);
  await db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.createdAt',?+CAST(substr(entity_id,8) AS INTEGER)) WHERE entity_type='image_render'", now - 29 * 86400000]]);
  const first = await gcFeed(db, client, now);
  assert.deepEqual(first.candidates, []);
  assert.equal(await gcFeed(db, client, now + 86400000 - 1, first.etag), null);
  const expired = await gcFeed(db, client, now + 86400000, first.etag);
  assert.ok(expired);
  assert.deepEqual(expired.candidates.map(copy => copy.id), ["copy-0"]);
  assert.equal(expired.copies.find(copy => copy.id === "copy-0").dueAt, now + 86400000 + IMAGE_GC_WAIT_MS);
});

test("text-only updates refresh the barrier without rebuilding image references, and epoch changes replan", async t => {
  const { db, client, now } = await fixture(t);
  const first = await gcFeed(db, client, now);
  await db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.contentMd','new text') WHERE entity_type='entry' AND entity_id='article'"]]);
  const updated = await gcFeed(db, client, now + 60000, first.etag);
  assert.ok(updated);
  assert.notEqual(updated.roundId, first.roundId);
  assert.deepEqual(updated.candidates, first.candidates);
  const [[planning]] = await db.batch([["SELECT evaluated_at FROM image_gc_state"]]);
  assert.equal(planning.evaluated_at, now);
  await db.batch([["UPDATE sync_identity SET epoch='new-epoch'"]]);
  const newEpoch = await gcFeed(db, { ...client, epoch: "new-epoch" }, now + 120000, updated.etag);
  assert.deepEqual(newEpoch.candidates, []);
  assert.equal(newEpoch.copies.find(copy => copy.id === "copy-0").state, "live");
});

test("body blob edits avoid image planning but matching copies and later registrations invalidate it", async t => {
  const { db, client, now, hash } = await fixture(t);
  let feed = await gcFeed(db, client, now);
  const firstEvaluation = (await db.batch([["SELECT evaluated_at FROM image_gc_state"]]))[0][0].evaluated_at;
  await db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.contentBlobHash',?) WHERE entity_type='entry' AND entity_id='article'", "a".repeat(64)]]);
  feed = await gcFeed(db, client, now + 1, feed.etag, feed.dataTag, true);
  assert.equal(feed.dataUnchanged, true);
  assert.equal((await db.batch([["SELECT evaluated_at FROM image_gc_state"]]))[0][0].evaluated_at, firstEvaluation);
  // Even retired copies must invalidate expiry decisions when a body references them.
  await db.batch([["UPDATE image_gc_copies SET state='retired' WHERE id='copy-0'"]]);
  feed = await gcFeed(db, client, now + 2);
  const plan = (await db.batch([["SELECT plan_revision FROM image_gc_state"]]))[0][0].plan_revision;
  await db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.contentBlobHash',?) WHERE entity_type='entry' AND entity_id='article'", hash(0)]]);
  assert.ok((await db.batch([["SELECT plan_revision FROM image_gc_state"]]))[0][0].plan_revision > plan);
  feed = await gcFeed(db, client, now + 3, feed.etag);
  assert.ok(feed);
  assert.equal((await db.batch([["SELECT 1 FROM image_gc_live_hash_index WHERE sha256=?", hash(0)]]))[0].length, 1);
  // Removing a matching body reference must also invalidate the cached set.
  const beforeRemoval = (await db.batch([["SELECT plan_revision FROM image_gc_state"]]))[0][0].plan_revision;
  await db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.contentBlobHash',?) WHERE entity_type='entry' AND entity_id='article'", "a".repeat(64)]]);
  assert.ok((await db.batch([["SELECT plan_revision FROM image_gc_state"]]))[0][0].plan_revision > beforeRemoval);
  await gcFeed(db, client, now + 4);
  // A previously unrelated body hash becomes relevant as soon as a copy is registered.
  await db.batch([[`INSERT INTO image_gc_copies(id,backend,scope,object_key,generation,source_sha256,content_sha256,size_bytes,managed,state,created_at,created_epoch)
    VALUES('later','private','test','later-key','later-generation',?,?,1,0,'live',0,?)`, "a".repeat(64), "a".repeat(64), client.epoch]]);
  assert.ok(await gcFeed(db, client, now + 5));
  assert.equal((await db.batch([["SELECT 1 FROM image_gc_live_hash_index WHERE sha256=?", "a".repeat(64)]]))[0].length, 1);
});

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
  await assert.rejects(checkpoint(db, client, first), { code: "gc_checkpoint_stale" });
  await checkpoint(db, client, next);
  assert.equal(await gcFeed(db, client, now + 2, next.etag, next.dataTag), null);
  const legacy = await gcFeed(db, client, now + 2);
  assert.equal(legacy.dataUnchanged, false);
  assert.deepEqual(legacy.copies, first.copies);
  const raced = { async batch(statements) {
    if (statements.length === 5) await db.batch([["INSERT INTO image_gc_public_locations VALUES('copy-0','https://images.example/changed',NULL)"]]);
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

test("checkpoint root deltas and device revocation invalidate planning without losing other device roots", async t => {
  const { db, client, second, now, hash } = await fixture(t, 2);
  const first = await gcFeed(db, client, now);
  await checkpoint(db, client, first, [hash(0), hash(1)]);
  await checkpoint(db, second, first, [hash(0)]);
  const protectedFeed = await gcFeed(db, client, now);
  assert.equal(protectedFeed.copies.find(copy => copy.id === "copy-0").state, "live");
  await checkpoint(db, client, protectedFeed, [hash(1), hash(2)]);
  const [[rows]] = await db.batch([["SELECT group_concat(sha256,',') AS hashes FROM (SELECT sha256 FROM image_gc_checkpoint_roots WHERE device_id=? ORDER BY sha256)", client.deviceId]]);
  assert.equal(rows.hashes, [hash(1), hash(2)].join(","));
  const otherProtects = await gcFeed(db, client, now, protectedFeed.etag);
  assert.equal(otherProtects.copies.find(copy => copy.id === "copy-0").state, "live");
  await db.batch([["UPDATE sync_devices SET revoked_at=1 WHERE id=?", second.deviceId]]);
  const unprotected = await gcFeed(db, client, now, otherProtects.etag);
  assert.equal(unprotected.copies.find(copy => copy.id === "copy-0").state, "waiting");
});

test("copy state, public URL, private head and job changes invalidate conditional feed data", async t => {
  const { db, client, now } = await fixture(t);
  let previous = await gcFeed(db, client, now);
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
  assert.ok(feed.candidates.some(copy => copy.id === input.copyId));
  await checkpoint(db, client, feed);
  await gcBeginDelete(db, client, input.copyId, feed.roundId, now + IMAGE_GC_WAIT_MS);
  await assert.rejects(registerPublic(db, client, input), { code: "gc_object_identity_changed" });
  const [[copy]] = await db.batch([["SELECT c.state,p.public_url FROM image_gc_copies c JOIN image_gc_public_locations p ON p.copy_id=c.id WHERE c.id=?", input.copyId]]);
  assert.equal(copy.state, "deleting");
  assert.equal(copy.public_url, input.publicUrl);
});

test("delayed registration protects original bytes, current references and external publication pins", async t => {
  const { db, client, now, hash } = await fixture(t);
  const upload = async (name, source, protectedValue = false) => {
    const input = { copyId: `offline-${name}`, generation: `generation-${name}`, sha256: source, contentSha256: source,
      scope: "b".repeat(64), key: `uploads/wcbgc-s3-${client.instanceId}-${client.epoch}-generation-${name}.webp`,
      publicUrl: `https://images.example/${name}.webp`, version: null, bytes: 100, protected: protectedValue };
    await registerPublic(db, client, input); return input;
  };
  await upload("original", "f".repeat(64));
  await upload("referenced", hash(0));
  const pinned = await upload("pinned", hash(1));
  await registerPublic(db, client, { ...pinned, protected: true });
  await db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.assetIds',json('[\"output-0\"]')) WHERE entity_type='entry' AND entity_id='article'"]]);
  const feed = await gcFeed(db, client, now);
  for (const name of ["original", "referenced", "pinned"]) {
    assert.equal(feed.copies.find(copy => copy.id === `offline-${name}`).state, "live");
    assert.ok(!feed.candidates.some(copy => copy.id === `offline-${name}`));
  }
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

test("automatic remote planning waits for every device checkpoint and the full grace period", async t => {
  const { db, client, second, now } = await fixture(t, 2);
  const first = await gcFeed(db, client, now);
  const other = await gcFeed(db, second, now);
  assert.equal(first.roundId, other.roundId);
  assert.equal(first.candidates.length, 1);
  await checkpoint(db, client, first);
  await assert.rejects(gcBeginDelete(db, client, "copy-0", first.roundId, now + IMAGE_GC_WAIT_MS), { code: "gc_not_eligible" });
  await checkpoint(db, second, other);
  await assert.rejects(gcBeginDelete(db, client, "copy-0", first.roundId, now + IMAGE_GC_WAIT_MS - 1), { code: "gc_not_eligible" });
  const job = await gcBeginDelete(db, client, "copy-0", first.roundId, now + IMAGE_GC_WAIT_MS);
  assert.equal(job.generation, "generation-1");
  assert.equal(job.copy_id, "copy-0");
  await assert.rejects(gcProtect(db, client, ["0".repeat(64)], "clipboard"), { code: "gc_restore_required" });
});
test("external protection cancels waiting before delivery and cannot race an admitted deletion", async t => {
  const { db, client, now, hash } = await fixture(t);
  const feed = await gcFeed(db, client, now);
  await checkpoint(db, client, feed);
  await gcProtect(db, client, [hash(0)], "clipboard");
  await assert.rejects(gcBeginDelete(db, client, "copy-0", feed.roundId, now + IMAGE_GC_WAIT_MS), { code: "gc_not_eligible" });
  const [[copy]] = await db.batch([["SELECT state FROM image_gc_copies WHERE id='copy-0'"]]);
  assert.equal(copy.state, "live");
});
test("a reference change invalidates completed device checkpoints", async t => {
  const { db, client, now } = await fixture(t);
  const feed = await gcFeed(db, client, now);
  await checkpoint(db, client, feed);
  await db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.assetIds',json('[\"output-0\"]')) WHERE entity_type='entry' AND entity_id='article'"]]);
  await assert.rejects(gcBeginDelete(db, client, "copy-0", feed.roundId, now + IMAGE_GC_WAIT_MS), { code: "gc_not_eligible" });
  assert.equal((await gcFeed(db, client, now + IMAGE_GC_WAIT_MS)).candidates.length, 0);
});

test("a permanent protection keeps recursive render inputs as well as the delivered output", async t => {
  const { db, client, now, hash } = await fixture(t);
  await db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.assetIds',json('[\"output-0\"]')) WHERE entity_type='image_render' AND entity_id='render-1'"]]);
  await gcProtect(db, client, [hash(1)], "clipboard");
  assert.equal((await gcFeed(db, client, now)).candidates.length, 0);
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

async function privateFixture(t) {
  const base = await fixture(t);
  const directory = await mkdtemp(join(tmpdir(), "wcb-gc-private-"));
  assert.equal(resolve(dirname(directory)), resolve(tmpdir()));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await localFiles(directory);
  const bytes = Buffer.from("private immutable render"), hash = createHash("sha256").update(bytes).digest("hex");
  await base.db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.sha256',?) WHERE entity_type='asset' AND entity_id='output-0'", hash]]);
  const copy = await putManagedPrivate(base.db, store, base.client, hash, bytes.length, new Response(bytes).body);
  const feed = await gcFeed(base.db, base.client, base.now);
  await checkpoint(base.db, base.client, feed);
  const job = await gcBeginDelete(base.db, base.client, copy.copyId, feed.roundId, base.now + IMAGE_GC_WAIT_MS);
  return { ...base, store, bytes, hash, copy, job };
}

test("retained expiry results do not rewrite unchanged checks and release after protection removal", async t => {
  const { db, client, store, job, now, hash } = await privateFixture(t);
  const due = now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS;
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  await db.batch([["INSERT INTO image_gc_protections VALUES(?,'restoring','expiry-cache',?)", hash, due]]);
  await gcFeed(db, client, due);
  await assert.rejects(gcExpirePrivate(db, store, client, job.id, due), { code: "gc_recovery_retained" });
  const hinted = await gcFeed(db, client, due);
  const hint = hinted.jobs.find(item => item.id === job.id).expiryCheck;
  assert.equal(hint.stamp, hinted.expiryTag);
  assert.ok(hint.retryAt > due);
  const [[before]] = await db.batch([["SELECT total_changes() AS changes"]]);
  for (let repeat = 0; repeat < 8; repeat++) await assert.rejects(
    gcExpirePrivate(db, store, client, job.id, due + 1), { code: "gc_recovery_retained" });
  const [[after]] = await db.batch([["SELECT total_changes() AS changes"]]);
  assert.equal(after.changes, before.changes, "Unchanged retained checks must not write cache or job rows");
  await db.batch([["DELETE FROM image_gc_protections WHERE owner='expiry-cache'"]]);
  const released = await gcFeed(db, client, due + 2);
  assert.notEqual(released.expiryTag, hint.stamp);
  assert.equal((await gcExpirePrivate(db, store, client, job.id, due + 2)).expired, true);
});

test("a cached retained result does not block cleanup after a verified replacement is current", async t => {
  const { db, client, store, job, now, hash } = await privateFixture(t);
  const due = now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS;
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  await gcRestorePrivate(db, store, client, hash, true);
  await gcFeed(db, client, due);
  await db.batch([gcExpiryCheck(client, job.id, due)]);
  const [[check]] = await db.batch([["SELECT unreferenced FROM image_gc_expiry_checks WHERE job_id=?", job.id]]);
  assert.equal(check.unreferenced, 0);
  const unavailable = { ...store, get: async () => { throw Error("R2 temporarily unavailable"); } };
  await assert.rejects(gcExpirePrivate(db, unavailable, client, job.id, due), /R2 temporarily unavailable/);
  const retry = await gcFeed(db, client, due);
  const retryJob = retry.jobs.find(item => item.id === job.id);
  assert.equal(retryJob.state, "expiring");
  assert.ok(retryJob.restored_copy_id);
  assert.equal(retryJob.expiryCheck, null, "A live replacement must permit retry after storage recovers");
  assert.equal((await gcExpirePrivate(db, store, client, job.id, due)).expired, true);
  assert.equal((await privateLocation(db, hash)).state, "live");
});

test("a private head move invalidates both copies in a delta", async t => {
  const { db, client, store, copy, now, hash, bytes } = await privateFixture(t);
  const before = await gcFeed(db, client, now);
  const replacement = await putManagedPrivate(db, store, client, hash, bytes.length, new Response(bytes).body);
  const after = await gcFeed(db, client, now, before.etag, before.dataTag, true);
  assert.equal(after.copies.find(item => item.id === copy.copyId).current, false);
  assert.equal(after.copies.find(item => item.id === replacement.copyId).current, true);
});

test("a cached expiry decision never bypasses a new checkpoint or another backup deadline", async t => {
  const { db, client, store, job, now, hash } = await privateFixture(t);
  const due = now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS;
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  const feed = await gcFeed(db, client, due);
  await db.batch([[`INSERT INTO image_gc_jobs(id,copy_id,generation,round_id,executor,state,created_at,expires_at)
    VALUES('later-backup','copy-0','generation-1',?,?,'claimed',?,?)`, feed.roundId, client.deviceId, due, due + 100]]);
  await db.batch([gcExpiryCheck(client, job.id, due)]);
  const [[saved]] = await db.batch([["SELECT * FROM image_gc_expiry_checks WHERE job_id=?", job.id]]);
  assert.equal(saved.unreferenced, 1);
  assert.equal(saved.valid_until, due + 100);
  await db.batch([gcExpiryCheck(client, job.id, due + 100)]);
  const [[refreshed]] = await db.batch([["SELECT valid_until FROM image_gc_expiry_checks WHERE job_id=?", job.id]]);
  assert.ok(refreshed.valid_until > due + 100);
  await checkpoint(db, client, feed, [hash]);
  await assert.rejects(gcExpirePrivate(db, store, client, job.id, due + 101), { code: "gc_recovery_retained" });
  await checkpoint(db, client, feed);
  assert.equal((await gcExpirePrivate(db, store, client, job.id, due + 102)).expired, true);
});

test("an older planner cannot certify a live hash snapshot it did not compute", async t => {
  const { db, client, store, job, now, hash } = await privateFixture(t);
  const due = now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS;
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  await gcFeed(db, client, due);
  await db.batch([gcExpiryCheck(client, job.id, due)]);
  await db.batch([["INSERT INTO image_gc_protections VALUES(?,'restoring','older-worker',?)", hash, due],
    // These are the existing 0012 planner stamps, which know nothing about the cache.
    ["UPDATE image_gc_state SET evaluated_at=?,planned_revision=revision,planned_plan_revision=plan_revision,planned_cursor=(SELECT head_cursor FROM sync_watermarks)", due + 1]]);
  await assert.rejects(gcExpirePrivate(db, store, client, job.id, due + 2), { code: "gc_recovery_retained" });
  await gcFeed(db, client, due + 3);
  const [[state]] = await db.batch([["SELECT *,plan_revision||':'||evaluated_at AS expected FROM image_gc_state"]]);
  assert.equal(state.live_hashes_stamp, state.expected);
  assert.ok(JSON.parse(state.live_hashes_json).includes(hash));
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

for (const parent of [true, false]) test(parent ? "a pending parent snapshot keeps its input recovery bytes" : "a pending public location keeps the raw output recovery bytes", async t => {
  const { db, client, store, job, now, hash, hash: source } = await privateFixture(t);
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  const parentHash = parent ? "1".padStart(64, "0") : source;
  if (parent) await db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.assetIds',json('[\"output-0\"]')) WHERE entity_type='image_render' AND entity_id='render-1'"]]);
  await db.batch([["INSERT INTO image_gc_copies VALUES('pending-public','s3','other-bucket','other-key','other-generation',?,?,100,1,'waiting',?,0,?)",
    parentHash, parentHash, now, client.epoch]]);
  await assert.rejects(gcExpirePrivate(db, store, client, job.id, now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS), { code: "gc_recovery_retained" });
  await db.batch([["UPDATE image_gc_copies SET state='expired' WHERE id='pending-public'"]]);
  await gcExpirePrivate(db, store, client, job.id, now + IMAGE_GC_WAIT_MS + IMAGE_GC_RECOVERY_MS);
  assert.equal((await privateLocation(db, hash)).state, "expired");
});

test("normal sync cannot commit references after retirement and the same operation can retry after restore", async t => {
  const { db, client, store, copy, job, now, hash } = await privateFixture(t);
  const input = { operationId: "late-reference", mutations: [{ entityType: "entry", entityId: "article",
    baseRevision: 1, operation: "upsert", payload: { status: "draft", contentMd: "", assetIds: ["output-0"], coverAssetId: null } }] };
  const blocked = await apply(db, client, 0, input);
  assert.equal(blocked.reason, "gc_restore_required");
  const [[article]] = await db.batch([["SELECT payload_json FROM sync_entities WHERE entity_type='entry' AND entity_id='article'"]]);
  assert.deepEqual(JSON.parse(article.payload_json).assetIds, []);
  await gcRunPrivateJob(db, store, client, job.id, now + IMAGE_GC_WAIT_MS);
  await gcRestorePrivate(db, store, client, hash);
  const accepted = await apply(db, client, 0, input);
  assert.equal(accepted.status, "applied");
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

test("managed public copies keep encoded bytes distinct from raw hashes and restore to a new generation", async t => {
  const { db,client,now,hash }=await fixture(t);
  const dir=await mkdtemp(join(tmpdir(),"wcb-public-gc-"));assert.equal(resolve(dirname(dir)),resolve(tmpdir()));t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=await localFiles(dir),bytes=Buffer.from("compressed WebP payload"),content=createHash("sha256").update(bytes).digest("hex");
  const input={sha256:hash(0),contentSha256:content,bytes:bytes.length,scope:"a".repeat(64),prefix:"work/images",format:"webp"};
  const copy=await reservePublic(db,client,input);
  assert.deepEqual(await reservePublic(db,client,input),copy);
  await commitPublic(db,client,{copyId:copy.copyId,publicUrl:"https://images.example/"+copy.key,version:null});
  const feed=await gcFeed(db,client,now);await checkpoint(db,client,feed);
  const job=await gcBeginDelete(db,client,copy.copyId,feed.roundId,now+IMAGE_GC_WAIT_MS);
  await assert.rejects(backupPublic(db,store,client,job.id,new Response("corrupt").body),{code:"gc_blob_size_mismatch"});
  assert.equal((await backupPublic(db,store,client,job.id,new Response(bytes).body)).deleteAuthorized,true);
  assert.equal((await backupPublic(db,store,client,job.id,new Response(bytes).body)).deleteAuthorized,true);
  await completePublic(db,client,{jobId:job.id});
  assert.deepEqual(Buffer.from(await publicBackup(db,store,client,job.id)),bytes);
  const restored=await reservePublic(db,client,input);assert.notEqual(restored.key,copy.key);
  await commitPublic(db,client,{copyId:restored.copyId,publicUrl:"https://images.example/"+restored.key,version:"v2"});
  await restoredPublic(db,client,{jobId:job.id,copyId:restored.copyId});
  await restoredPublic(db,client,{jobId:job.id,copyId:restored.copyId});
  await gcProtect(db,client,[hash(0)],"external-public");
  await db.batch([["UPDATE image_gc_jobs SET expires_at=0 WHERE id=?",job.id]]);
  assert.equal((await expirePublic(db,store,client,job.id)).expired,true);
  const [[location]]=await db.batch([["SELECT * FROM image_gc_copies WHERE id=?",restored.copyId]]);
  assert.equal(location.state,"live");assert.equal(location.content_sha256,content);
  await gcProtect(db,client,[hash(0)],"external-after-expiry");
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

test("managed HTTP blob mapping supports offloaded Markdown validation and diagnostics", async t => {
  const {db,client,firstToken}=await fixture(t);
  await db.batch([["DELETE FROM sync_entities"]]);
  const dir=await mkdtemp(join(tmpdir(),"wcb-gc-http-"));assert.equal(resolve(dirname(dir)),resolve(tmpdir()));t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=await localFiles(dir),app=createApp(db,store,undefined);
  const headers={Authorization:`Bearer ${firstToken}`,"X-Sync-Protocol":"3","X-Sync-Instance":client.instanceId,"X-Sync-Epoch":client.epoch};
  const bytes=Buffer.from("多字节正文".repeat(16000)),hash=createHash("sha256").update(bytes).digest("hex");
  const upload=await app.request("http://localhost/v1/blobs/"+hash,{method:"PUT",headers:{...headers,"X-Image-Version-Gc":"1","Content-Length":String(bytes.length)},body:bytes});
  assert.equal(upload.status,204,await upload.text());
  assert.equal(await store.head(hash),null);
  const payload={kind:"article",title:"正文",contentBlobHash:hash,contentBlobSize:bytes.length};
  const pushed=await app.request("http://localhost/v1/sync/push",{method:"POST",headers:{...headers,"Content-Type":"application/json"},body:JSON.stringify({protocolVersion:3,cursor:0,operations:[{operationId:"managed-body",mutations:[{entityType:"entry",entityId:"large-body",baseRevision:0,operation:"upsert",payload}]}]})});
  assert.equal((await pushed.json()).results[0].status,"applied");
  const diagnostics=await app.request("http://localhost/v1/sync/diagnostics",{headers});
  assert.deepEqual((await diagnostics.json()).issues,[]);
  const read=await app.request("http://localhost/v1/blobs/"+hash,{headers});assert.deepEqual(Buffer.from(await read.arrayBuffer()),bytes);
});
test("initialization imports unavailable derived history without inventing a readable blob", async t=>{
  const {db,client,hash}=await fixture(t);
  await db.batch([["DELETE FROM sync_entities"],["UPDATE sync_identity SET seed_status='seeding',seed_device=?",client.deviceId]]);
  await gcImportHistory(db,client,{assetId:"old-output",sha256:hash(99),sourceKey:"image-render:old-render",bytes:100});
  const result=await apply(db,client,0,{operationId:"import-old-output",mutations:[{entityType:"asset",entityId:"old-output",baseRevision:0,operation:"upsert",payload:{sha256:hash(99),bytes:100,kind:"original",sourceKey:"image-render:old-render",mimeType:"image/webp",width:10,height:10}}]});
  assert.equal(result.status,"applied");
  const [[count]]=await db.batch([["SELECT count(*) AS count FROM sync_blobs WHERE sha256=?",hash(99)]]);assert.equal(count.count,0);
  assert.equal((await privateLocation(db,hash(99))).state,"expired");
  const root=await apply(db,client,0,{operationId:"unavailable-is-not-useable",mutations:[{entityType:"entry",entityId:"new-article",baseRevision:0,operation:"upsert",payload:{kind:"article",title:"草稿",contentMd:"",assetIds:["old-output"]}}]});
  assert.equal(root.reason,"gc_restore_required");
});
