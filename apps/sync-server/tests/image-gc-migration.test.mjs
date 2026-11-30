import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import Sqlite from "better-sqlite3";

test("0012 preserves existing identity, image lifecycle, checkpoints and recursive protection when upgrading 0011", () => {
  const conn = new Sqlite(":memory:");
  try {
    const migrations = new URL("../migrations/", import.meta.url);
    for (const name of readdirSync(migrations).filter(name => name.endsWith(".sql") && name < "0012").sort()) {
      conn.exec(readFileSync(new URL(name, migrations), "utf8"));
    }
    conn.exec("UPDATE sync_identity SET claimed=1,seed_status='ready'; INSERT INTO sync_devices(id,name,token_hash,created_at) VALUES('existing','Existing','token-hash',0)");
    const now = Date.now(), hash = index => index.toString(16).padStart(64, "0");
    const entity = conn.prepare("INSERT INTO sync_entities VALUES(?,?,1,?,NULL,0)");
    entity.run("asset", "original", JSON.stringify({ sha256: hash(100), sourceKey: null }));
    entity.run("image_project", "project", JSON.stringify({ baseAssetId: "original", assetIds: ["original"] }));
    for (let index = 0; index < 8; index++) {
      entity.run("asset", `output-${index}`, JSON.stringify({ sha256: hash(index), sourceKey: `image-render:render-${index}` }));
      entity.run("image_render", `render-${index}`, JSON.stringify({ projectId: "project", outputAssetId: `output-${index}`,
        assetIds: index === 1 ? ["output-0"] : ["original"], createdAt: now - 45 * 86400000 + index }));
    }
    // A same-byte non-render alias keeps an old render and its transitive input.
    entity.run("asset", "alias", JSON.stringify({ sha256: hash(1), sourceKey: null }));
    conn.prepare(`INSERT INTO image_gc_copies(id,backend,scope,object_key,generation,source_sha256,content_sha256,size_bytes,managed,state,created_at,created_epoch)
      SELECT 'existing-copy','private','existing','existing-key','existing-generation',?,?,10,1,'waiting',0,epoch FROM sync_identity`).run(hash(2), hash(2));
    conn.prepare("INSERT INTO image_gc_private_heads VALUES(?,'existing-copy')").run(hash(2));
    conn.exec("INSERT INTO image_gc_rounds SELECT 'existing-round',revision,0,'[]',0 FROM image_gc_state");
    conn.prepare("INSERT INTO image_gc_checkpoints SELECT 'existing','existing-round',revision,0,1,?,0 FROM image_gc_state").run(JSON.stringify([hash(2), hash(3)]));
    const tables = ["sync_identity", "sync_devices", "sync_entities", "image_gc_copies", "image_gc_private_heads", "image_gc_rounds", "image_gc_checkpoints", "image_gc_jobs"];
    const snapshot = () => tables.map(name => conn.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all());
    const before = snapshot();
    const live = () => conn.prepare("SELECT sha256 FROM image_gc_live_hashes ORDER BY sha256").pluck().all();
    const protectedHashes = live();
    conn.transaction(() => conn.exec(readFileSync(new URL("0012_image_gc_read_budget.sql", migrations), "utf8"))).immediate();
    assert.deepEqual(snapshot(), before);
    conn.prepare("UPDATE image_gc_state SET evaluated_at=?").run(now);
    assert.deepEqual(live(), protectedHashes);
    assert.deepEqual(conn.prepare("SELECT sha256 FROM image_gc_active_checkpoint_roots ORDER BY sha256").pluck().all(), [hash(2), hash(3)]);
    assert.equal(conn.prepare("PRAGMA foreign_key_check").all().length, 0);
    assert.equal(conn.prepare("SELECT planned_revision FROM image_gc_state").get().planned_revision, -1);
  } finally { conn.close(); }
});
