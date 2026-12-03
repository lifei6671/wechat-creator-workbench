import { apply } from "./reference-client.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import Sqlite from "better-sqlite3";
import { openSqlite } from "../dist/adapters/sqlite.js";
import { seed } from "../dist/sync.js";
import { claim, authenticate } from "../dist/auth.js";
import { identity } from "../dist/storage.js";

const migrations = new URL("../migrations/", import.meta.url);
const upgrade = readFileSync(new URL("0014_gc_planning_receipt_indexes.sql", migrations), "utf8");
function oldDatabase(t) {
  const db = new Sqlite(":memory:");
  t.after(() => db.close());
  for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql") && name < "0014").sort()) db.exec(readFileSync(new URL(name, migrations), "utf8"));
  return db;
}
const hashes = db => db.prepare("SELECT sha256 FROM image_gc_live_hashes ORDER BY sha256").all().map(row => row.sha256);
const projection = db => db.prepare("SELECT sha256 FROM image_gc_live_hash_index ORDER BY sha256").all().map(row => row.sha256);

test("0014 preserves recursive live hashes across shared outputs, aliases, cycles and tombstones", t => {
  const db = oldDatabase(t), now = Date.now(), old = now - 40 * 86400000;
  const insert = db.prepare("INSERT INTO sync_entities VALUES(?,?,1,?,?,0)");
  const entity = (type, id, payload, deleted = null) => insert.run(type, id, JSON.stringify(payload), deleted);
  for (let i = 0; i < 48; i++) {
    entity("asset", `source-${i}`, { sha256: `source-hash-${i}`, sourceKey: null });
    // Different renders may share a hash while having different input chains.
    entity("asset", `output-${i}`, { sha256: i === 20 ? null : `shared-${i % 9}`, sourceKey: `image-render:render-${i}` }, i % 7 ? null : old);
    entity("image_render", `render-${i}`, { projectId: `project-${i % 4}`, outputAssetId: `output-${i}`,
      assetIds: [`source-${i}`, `output-${(i + 1) % 48}`], createdAt: old + i });
    entity("asset", `alias-${i}`, { sha256: `shared-${i % 9}`, sourceKey: null });
  }
  entity("entry", "article", { assetIds: ["output-0", "output-20"], coverAssetId: "output-3", contentBlobHash: "body-hash" });
  entity("image_project", "project", { baseAssetId: "source-0", assetIds: ["output-7"] });
  db.prepare("UPDATE image_gc_state SET evaluated_at=?").run(now);
  db.prepare("INSERT INTO image_gc_protections VALUES('shared-5','manual','test',0)").run();
  const before = hashes(db), entities = db.prepare("SELECT * FROM sync_entities ORDER BY entity_type,entity_id").all();
  db.prepare("UPDATE image_gc_state SET live_hashes_json=?").run(JSON.stringify(before));
  db.exec(upgrade);
  assert.deepEqual(hashes(db), before);
  assert.deepEqual(projection(db), before);
  assert.deepEqual(db.prepare("SELECT * FROM sync_entities ORDER BY entity_type,entity_id").all(), entities);
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
  assert.deepEqual(db.pragma("foreign_key_check"), []);
});

test("the indexed projection follows old Worker JSON updates, skips identical sets and rolls back atomically", t => {
  const db = oldDatabase(t);
  db.prepare("UPDATE image_gc_state SET live_hashes_json=?").run('["a","b"]');
  db.exec(upgrade);
  assert.deepEqual(projection(db), ["a", "b"]);
  const changes = () => db.prepare("SELECT total_changes() AS n").get().n;
  const before = changes();
  db.prepare("UPDATE image_gc_state SET live_hashes_json=live_hashes_json").run();
  assert.equal(changes() - before, 1, "Identical JSON must not rewrite the projection");
  db.prepare("UPDATE image_gc_state SET live_hashes_json=?").run('["b","c","c",null]');
  assert.deepEqual(projection(db), ["b", "c"]);
  assert.throws(db.transaction(() => {
    db.prepare("UPDATE image_gc_state SET live_hashes_json=?").run('["discarded"]');
    throw Error("abort plan");
  }), /abort plan/);
  assert.deepEqual(projection(db), ["b", "c"]);
  db.prepare("UPDATE image_gc_state SET live_hashes_json=NULL").run();
  assert.deepEqual(projection(db), []);
});

test("a shared-hash alias alone retains an otherwise expired child render input", t => {
  const db = oldDatabase(t), now = Date.now(), old = now - 40 * 86400000;
  const insert = db.prepare("INSERT INTO sync_entities VALUES(?,?,1,?,NULL,0)");
  const entity = (type, id, payload) => insert.run(type, id, JSON.stringify(payload));
  entity("asset", "source", { sha256: "original", sourceKey: null });
  for (const project of ["parent", "child"]) for (let i = 0; i < 8; i++) {
    const id = `${project}-${i}`;
    entity("asset", id, { sha256: id, sourceKey: `image-render:${id}` });
    entity("image_render", id, { projectId: project, outputAssetId: id, createdAt: old + i,
      assetIds: project === "parent" && i === 0 ? ["child-0"] : ["source"] });
  }
  const alias = () => entity("asset", "alias", { sha256: "parent-0", sourceKey: null });
  const remove = () => db.prepare("DELETE FROM sync_entities WHERE entity_type='asset' AND entity_id='alias'").run();
  db.prepare("UPDATE image_gc_state SET evaluated_at=?").run(now);
  alias();
  const retained = hashes(db);
  assert.ok(retained.includes("child-0"));
  remove();
  const released = hashes(db);
  assert.ok(!released.includes("child-0"));
  alias(); db.exec(upgrade);
  assert.deepEqual(hashes(db), retained);
  remove(); assert.deepEqual(hashes(db), released);
});

test("indexed validation preserves proposed-state conflicts, overrides and reason precedence", t => {
  const before = oldDatabase(t), after = oldDatabase(t);
  after.exec(upgrade);
  for (const db of [before, after]) {
    const insert = db.prepare("INSERT INTO sync_entities VALUES(?,?,1,?,NULL,0)");
    for (const [id, name, parentId] of [["a", "Alpha", null], ["b", "Beta", null], ["c", "Child", "a"], ["d", "Child", "b"]]) {
      insert.run("category", id, JSON.stringify({ name, parentId }));
    }
    insert.run("entry", "entry", JSON.stringify({ categoryId: "a" }));
    insert.run("collection", "canvas", "{}");
    insert.run("collection_node", "node", '{"collectionId":"canvas","kind":"note"}');
    insert.run("collection_edge", "edge", '{"collectionId":"canvas","sourceNodeId":"node","targetNodeId":"other"}');
  }
  const choices = [
    ["category", "a", { name: "BETA", parentId: null }],
    ["category", "b", { name: "Alpha", parentId: null }],
    ["category", "new", { name: "alpha", parentId: null }],
    ["category", "new", { name: "Child", parentId: "a" }],
    ["category", "new", { name: "Child", parentId: "missing" }],
    ["category", "a", {}], ["category", "c", {}],
    ["entry", "entry", { categoryId: "b" }],
    ["collection", "canvas", {}],
    ["collection_node", "node", { collectionId: "changed" }],
    ["collection_node", "node", { collectionId: "canvas" }],
    ["collection_edge", "edge", { collectionId: "canvas", sourceNodeId: "node", targetNodeId: "missing" }],
  ];
  for (let i = 0; i < choices.length; i++) for (let j = 0; j < choices.length; j++) for (const deletion of [false, true]) {
    for (const db of [before, after]) {
      db.exec("DELETE FROM sync_pending");
      for (const [index, [type, id, payload]] of [choices[i], choices[j]].entries()) {
        const existing = db.prepare("SELECT revision FROM sync_entities WHERE entity_type=? AND entity_id=?").get(type, id);
        db.prepare("INSERT OR REPLACE INTO sync_pending VALUES(?,?,?,? ,?,?,?,?)").run(type, id, existing?.revision ?? 0, 2,
          deletion ? "delete" : "upsert", JSON.stringify(payload), deletion ? 1 : null, index);
      }
    }
    const reasons = db => db.prepare("SELECT reason,canvas_reason FROM sync_validation CROSS JOIN sync_canvas_dependencies").get();
    assert.deepEqual(reasons(after), reasons(before), JSON.stringify({ i, j, deletion }));
  }
});

test("category swaps, conflict versions and receipt replay remain atomic", async t => {
  const db = openSqlite(":memory:"); t.after(() => db.close());
  const token = "a".repeat(64), setup = "b".repeat(64);
  const device = await claim(db, setup, setup, token, "SQL test");
  const state = await identity(db), auth = await authenticate(db, `Bearer ${token}`);
  const client = { instanceId: state.instance_id, epoch: state.epoch, deviceId: device.deviceId, tokenHash: auth.tokenHash };
  await seed(db, client, "begin"); await seed(db, client, "finish");
  const category = (entityId, name, baseRevision = 0) => ({ entityType: "category", entityId, baseRevision, operation: "upsert", payload: { name, parentId: null } });
  const push = async (operationId, mutations) => apply(db, client, (await identity(db)).head_cursor, { operationId, mutations });
  assert.equal((await push("initial", [category("a", "Alpha"), category("b", "Beta")])).status, "applied");
  const swap = [category("b", "Alpha", 1), category("a", "Beta", 1)];
  const applied = await push("swap", swap);
  assert.equal(applied.status, "applied");
  assert.deepEqual(applied.versions.map(v => [v.entityId, v.remoteRevision]), [["b", 2], ["a", 2]]);
  const replay = await push("swap", swap);
  assert.equal(replay.status, "already_applied");
  assert.deepEqual(replay.versions, applied.versions);
  const conflict = await push("conflict", [category("incoming", "BETA")]);
  assert.equal(conflict.reason, "category_name_conflict");
  assert.deepEqual(conflict.versions.map(v => [v.entityId, v.remoteRevision]), [["incoming", 0], ["a", 2]]);
  const renamed = await push("rename", [category("a", "Gamma", 2), category("incoming", "Beta")]);
  assert.equal(renamed.status, "applied");
  const revision = await push("stale", [category("new", "Gamma"), category("a", "Alpha", 1)]);
  assert.equal(revision.reason, "revision_conflict");
  assert.equal((await db.batch([["SELECT * FROM sync_entities WHERE entity_type='category' AND entity_id='new'"]]))[0].length, 0);
  assert.deepEqual((await db.batch([["SELECT * FROM sync_pending"], ["SELECT * FROM sync_pending_image_validation"]])), [[], []]);
});
