import { apply } from "./reference-client.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import Sqlite from "better-sqlite3";
import { readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { openSqlite } from "../dist/adapters/sqlite.js";
import { identity } from "../dist/storage.js";

import { createApp } from "../dist/app.js";
import { localFiles } from "../dist/adapters/local-files.js";

test("published article sync updates preserve old and new image pins without duplicate constraints", async t => {
  const db = openSqlite(":memory:");
  t.after(() => db.close());
  await db.batch([
    ["UPDATE sync_identity SET claimed=1,seed_status='ready'"],
    ["INSERT INTO sync_devices(id,name,token_hash,created_at) VALUES('device','Device',?,0)", "a".repeat(64)],
    ...[["old", "1"], ["new", "2"], ["new-alias", "2"], ["cover", "3"], ["unrelated", "4"]].map(([id, hash]) =>
      ["INSERT INTO sync_entities VALUES('asset',?,1,?,NULL,0)", id, JSON.stringify({ sha256: hash.repeat(64), kind: "original" })]),
    ["INSERT INTO sync_entities VALUES('entry','article',1,?,NULL,0)", JSON.stringify({ kind: "article", title: "Article", status: "draft", contentMd: "", assetIds: [], coverAssetId: null })],
  ]);
  const state = await identity(db);
  const client = { instanceId: state.instance_id, epoch: state.epoch, deviceId: "device", tokenHash: "a".repeat(64) };
  let revision = 1, cursor = 0;
  async function update(name, status, assetIds, coverAssetId = null) {
    const input = { operationId: name, mutations: [{ entityType: "entry", entityId: "article", baseRevision: revision,
      operation: "upsert", payload: { kind: "article", title: "Article", status, contentMd: name, assetIds, coverAssetId } }] };
    const result = await apply(db, client, cursor, input);
    assert.equal(result.status, "applied", JSON.stringify(result));
    revision++;
    cursor = result.cursor;
    return input;
  }
  await update("publish", "published", ["old"], "old");
  const [before] = await db.batch([["SELECT * FROM image_gc_protections ORDER BY sha256"]]);
  await update("edit-text", "published", ["old"], "old");
  const [unchanged] = await db.batch([["SELECT * FROM image_gc_protections ORDER BY sha256"]]);
  assert.deepEqual(unchanged, before, "Repeated pins retain their identity and original timestamp");
  const replaced = await update("replace-images", "published", ["new", "new-alias", "new"], "cover");
  assert.equal((await apply(db, client, cursor, replaced)).status, "already_applied");
  await update("return-to-draft", "draft", [], null);
  const [pins] = await db.batch([["SELECT sha256,reason,owner FROM image_gc_protections ORDER BY sha256"]]);
  assert.deepEqual(pins, ["1", "2", "3"].map(hash => ({ sha256: hash.repeat(64), reason: "published", owner: "article" })));
  const [[article]] = await db.batch([["SELECT revision,payload_json FROM sync_entities WHERE entity_type='entry' AND entity_id='article'"]]);
  assert.equal(article.revision, revision);
  assert.equal(JSON.parse(article.payload_json).contentMd, "return-to-draft");
  const conflict = await apply(db, client, cursor, { operationId: "conflict", mutations: [{ entityType: "entry", entityId: "article",
    baseRevision: 0, operation: "upsert", payload: { status: "published", contentMd: "must not publish", assetIds: ["unrelated"] } }] });
  assert.equal(conflict.status, "conflict");
  assert.deepEqual((await db.batch([["SELECT sha256,reason,owner FROM image_gc_protections ORDER BY sha256"]]))[0], pins);
});

test("upgrading existing publication pins preserves data and fixes the real push endpoint", async t => {
  const directory = await mkdtemp(join(tmpdir(), "wcb-published-sync-"));
  const path = join(directory, "sync.db"), legacy = new Sqlite(path);
  let db;
  t.after(async () => {
    db?.close();
    if (legacy.open) legacy.close();
    await rm(directory, { recursive: true, force: true });
  });
  const migrations = new URL("../migrations/", import.meta.url);
  legacy.exec("CREATE TABLE sync_migrations(name TEXT PRIMARY KEY) STRICT");
  for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql") && name < "0011_").sort()) {
    legacy.exec(readFileSync(new URL(name, migrations), "utf8"));
    legacy.prepare("INSERT INTO sync_migrations VALUES(?)").run(name);
  }
  const token = "b".repeat(64), hash = "f".repeat(64);
  legacy.exec("UPDATE sync_identity SET claimed=1,seed_status='ready'");
  legacy.prepare("INSERT INTO sync_devices(id,name,token_hash,created_at) VALUES('device','Device',?,0)").run(createHash("sha256").update(token).digest("hex"));
  legacy.prepare("INSERT INTO sync_entities VALUES('asset','old',1,?,NULL,0)").run(JSON.stringify({ sha256: hash, kind: "original" }));
  legacy.prepare("INSERT INTO sync_entities VALUES('entry','article',1,?,NULL,0)").run(JSON.stringify({ kind: "article", title: "Article", status: "published", contentMd: "old", assetIds: ["old"], coverAssetId: "old" }));
  legacy.prepare("INSERT INTO image_gc_protections VALUES(?,'published','historical-article',77)").run(hash);
  const tables = ["sync_identity", "sync_devices", "sync_entities", "image_gc_protections"];
  const before = tables.map(table => legacy.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  legacy.close();
  db = openSqlite(path);
  assert.deepEqual(await db.batch(tables.map(table => [`SELECT * FROM ${table} ORDER BY rowid`])), before);
  const state = await identity(db);
  const app = createApp(db, await localFiles(join(directory, "blobs")), token);
  for (let index = 0; index < 2; index++) {
    const [[clock]]=await db.batch([["SELECT revision FROM image_gc_state"]]);
    const response = await app.fetch(new Request("http://local/v1/sync/push", {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Sync-Protocol": "3", "X-Sync-Planning":"1",
        "X-Sync-Instance": state.instance_id, "X-Sync-Epoch": state.epoch },
      body: JSON.stringify({ protocolVersion: 3, cursor: index, planning:{expectedHead:index,gcRevision:clock.revision}, operations: [{ operationId: `edit-${index}`, declarations:{pins:[{sha256:hash,reason:"published",owner:"article"}],blobs:[]}, mutations: [{
        entityType: "entry", entityId: "article", baseRevision: index + 1, operation: "upsert",
        payload: { kind: "article", title: "Article", status: "published", contentMd: `edited-${index}`, assetIds: ["old"], coverAssetId: "old" },
      }] }] }),
    }));
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.results[0].status, "applied");
  }
  assert.deepEqual((await db.batch([["SELECT * FROM image_gc_protections ORDER BY rowid"]]))[0], before[3]);
});
