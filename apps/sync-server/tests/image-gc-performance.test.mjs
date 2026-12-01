import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { performance } from "node:perf_hooks";
import { createServer } from "node:net";
import { WebSocket } from "ws";
import { unstable_dev } from "wrangler";
import { imageScene } from "./image-canvas-contract.mjs";

const day = 86400000;
const reads = result => result.queries.reduce((sum, query) => sum + query.rowsRead, 0);
const writes = result => result.queries.reduce((sum, query) => sum + query.rowsWritten, 0);
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");

for (const size of [754, 1508]) test(`D1 real image graph, managed copies and eight-device daily budget: ${size} assets`, { timeout: 240000 }, async t => {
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
  const [target] = await fetch(`http://127.0.0.1:${inspectorPort}/json/list`).then(response => response.json());
  const inspector = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { inspector.onopen = resolve; inspector.onerror = reject; });
  t.after(() => inspector.close());
  let inspectionId = 0, peakHeapBytes = 0;
  const inspections = new Map();
  inspector.onmessage = event => {
    const message = JSON.parse(event.data), pending = inspections.get(message.id);
    if (!pending) return;
    inspections.delete(message.id);
    if (message.error) pending.reject(Error(message.error.message));
    else pending.resolve(message.result);
  };
  inspector.onclose = () => { for (const pending of inspections.values()) pending.reject(Error("Local heap inspector closed")); inspections.clear(); };
  async function sampleHeap() {
    const id = ++inspectionId;
    const heap = await new Promise((resolve, reject) => {
      inspections.set(id, { resolve, reject });
      inspector.send(JSON.stringify({ id, method: "Runtime.getHeapUsage" }));
    });
    peakHeapBytes = Math.max(peakHeapBytes, heap.usedSize + (heap.backingStorageSize ?? 0));
    assert.ok(peakHeapBytes < 96 * 1024 * 1024, `Instrumented Worker heap exceeded 96 MiB: ${peakHeapBytes}`);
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
  const { imageSceneHash } = await import("../dist/image-canvas.js");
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
  const headers = client => ({ Authorization: `Bearer ${client.token}`, "X-Sync-Protocol": "3", "X-Sync-Instance": state.instance_id, "X-Sync-Epoch": state.epoch });
  const latencies = [], resources = { requests: 0, responseBytes: 0, requestBytes: 0, sqlQueries: 0, sqlMs: 0, r2Calls: 0, expiryRequests: 0,
    bodyBlobGets: 0, bodyBlobPuts: 0, bodyValidationGets: 0, bodyBlobReadBytes: 0, bodyBlobWrittenBytes: 0, bodyTransferNetworkBytes: 0 };
  async function http(client, path, method = "GET", input, extra = {}) {
    const started = performance.now();
    const body = input === undefined ? undefined : Buffer.isBuffer(input) ? input.toString("utf8") : JSON.stringify(input);
    const result = await rpc("/http-cost", { path, method, headers: { ...headers(client), ...extra,
      ...input === undefined || Buffer.isBuffer(input) ? {} : { "Content-Type": "application/json" } }, ...body === undefined ? {} : { body } });
    latencies.push(performance.now() - started);
    resources.requests++;
    if (path.endsWith("/expire")) resources.expiryRequests++;
    resources.requestBytes += body === undefined ? 0 : Buffer.byteLength(body);
    resources.responseBytes += Buffer.byteLength(result.body);
    resources.sqlQueries += result.queries.length;
    resources.sqlMs += result.queries.reduce((sum, query) => sum + query.durationMs, 0);
    if (path.startsWith("/v1/blobs/")) {
      resources.bodyBlobGets += result.io.gets;
      resources.bodyBlobPuts += result.io.puts;
      resources.bodyBlobReadBytes += result.io.readBytes;
      resources.bodyBlobWrittenBytes += result.io.writtenBytes;
      resources.bodyTransferNetworkBytes += (body === undefined ? 0 : Buffer.byteLength(body)) + Buffer.byteLength(result.body);
      assert.equal(result.io.heads + result.io.removes, 0);
    } else if (path === "/v1/sync/push" && input.operations.every(operation => operation.mutations.every(mutation => typeof mutation.payload?.contentBlobHash === "string"))) {
      resources.bodyValidationGets += result.io.gets;
      resources.bodyBlobReadBytes += result.io.readBytes;
      assert.equal(result.io.gets, 1, "Validate each uploaded body exactly once");
      assert.equal(result.io.heads + result.io.puts + result.io.removes, 0);
    } else resources.r2Calls += result.io.heads + result.io.gets + result.io.puts + result.io.removes;
    result.path = path;
    return result;
  }
  const report = { assets: size, managedCopies: renderCount, unrelatedCategories: 1500, devices: clients.length, firstPlanReads: 0, warmupReads: 0, warmupWrites: 0, idleCycleReads: 0,
    idleCycleWrites: 0, editAndConvergenceReads: 0, editAndConvergenceWrites: 0, registrationAndConvergenceReads: 0, registrationAndConvergenceWrites: 0 };
  async function cycle(client) {
    const beforeBytes = resources.requestBytes + resources.responseBytes;
    const responses = [], received = [];
    // One Remote is shared by the native exchange, refresh and acknowledgement.
    responses.push(await http(client, "/v1/meta"));
    report.metadataReads = reads(responses[0]);
    report.metadataBytes = Buffer.byteLength(responses[0].body);
    const result = await http(client, "/v1/sync/image-gc", "GET", undefined, client.feed ? {
      "If-None-Match": client.feed.etag, "X-Image-Gc-Data-Tag": client.feed.dataTag, "X-Image-Gc-Delta": "1" } : {});
    responses.push(result);
    assert.ok(result.status === 200 || result.status === 304, JSON.stringify(result));
    const planner = result.queries.find(query => query.sql.includes("UPDATE image_gc_copies SET state=CASE"));
    if (planner) {
      report.maxCopyPlannerReads = Math.max(report.maxCopyPlannerReads ?? 0, planner.rowsRead);
      assert.ok(planner.rowsRead <= renderCount * 12 + 100, `Copy decisions must read managed candidates, not the unmanaged catalog: ${JSON.stringify(planner)}`);
    }
    if (result.status === 200) {
      const next = JSON.parse(result.body);
      if (next.dataUnchanged) {
        assert.equal(next.dataTag, client.feed.dataTag);
        assert.deepEqual(next.copies, []);
        assert.deepEqual(next.jobs, []);
        client.feed = { ...next, copies: client.feed.copies, jobs: client.feed.jobs };
      } else if (next.dataDelta) {
        const merge = (old, updates, removed) => {
          const values = new Map(old.map(value => [value.id, value]));
          for (const id of removed) values.delete(id);
          for (const value of updates) values.set(value.id, value);
          return [...values.values()];
        };
        client.feed = { ...next, copies: merge(client.feed.copies, next.copies, next.removedCopies), jobs: merge(client.feed.jobs, next.jobs, next.removedJobs) };
      } else client.feed = next;
    }
    else {
      assert.equal(result.body, "");
      assert.ok(!result.queries.some(query => query.sql.includes("image_gc_copies") || query.sql.includes("image_gc_live_hashes")), "Unchanged feed must not scan copies or replan");
    }
    for (let count = 0; count < 1; count++) {
      const response = await http(client, `/v1/sync/pull?cursor=${client.cursor}`);
      assert.equal(response.status, 200, response.body);
      responses.push(response);
      const page = JSON.parse(response.body);
      assert.equal(page.hasMore, false, "Each modeled change must fit the observed native pull cycle");
      received.push(...page.changes);
      client.cursor = page.nextCursor;
    }
    const feed = client.feed;
    const rootsKey = JSON.stringify(roots);
    if (client.ackTag !== result.etag || client.ackRoots !== rootsKey) {
      responses.push(await http(client, "/v1/sync/image-gc/checkpoint", "POST", { roundId: feed.roundId, revision: feed.revision, cursor: feed.cursor,
        capability: 1, complete: true, barrierPersisted: true, roots }));
      client.ackTag = result.etag;
      client.ackRoots = rootsKey;
    }
    for (const response of responses) assert.ok(response.status === 200 || response.status === 304, JSON.stringify(response));
    for (const job of feed.jobs) {
      if (!["retired", "restored", "expiring"].includes(job.state) || !Number.isSafeInteger(job.expires_at) || job.expires_at > Date.now()) continue;
      if (job.restored_copy_id === null && job.expiryCheck?.stamp === feed.expiryTag && job.expiryCheck.retryAt > Date.now()) continue;
      const copy = feed.copies.find(copy => copy.id === job.copy_id);
      const response = await http(client, `/v1/sync/image-gc/${copy.backend === "s3" ? "public/" : ""}expire`, "POST", { jobId: job.id });
      assert.equal(response.status, 409, JSON.stringify(response));
      assert.equal(JSON.parse(response.body).error, "gc_recovery_retained");
      report.expiryReads = Math.max(report.expiryReads ?? 0, reads(response));
      responses.push(response);
    }
    await sampleHeap();
    return { rowsRead: responses.reduce((sum, response) => sum + reads(response), 0), rowsWritten: responses.reduce((sum, response) => sum + writes(response), 0),
      requests: responses.length, networkBytes: resources.requestBytes + resources.responseBytes - beforeBytes,
      feedStatus: result.status, feedBytes: Buffer.byteLength(result.body), dataUnchanged: result.status === 200 && JSON.parse(result.body).dataUnchanged, received };
  }
  for (let round = 0; round < 2; round++) for (const client of clients) {
    const result = await cycle(client);
    if (!report.firstPlanReads) report.firstPlanReads = result.rowsRead;
    report.warmupReads += result.rowsRead;
    report.warmupWrites += result.rowsWritten;
  }
  assert.ok(report.firstPlanReads <= size * 50 + 10000, `First real managed feed exceeds linear budget: ${JSON.stringify(report)}`);
  assert.ok(clients[0].feed.candidates.length > 0, "Exercise actual managed old-version candidates");
  assert.ok(clients[0].feed.copies.some(copy => copy.backend === "s3") && clients[0].feed.copies.some(copy => copy.backend === "private"));
  const concurrentReference = assets[originalCount + Math.floor((renderCount - 1) / 12) * 12];
  article.assetIds.push(concurrentReference.id);
  roots.push(concurrentReference.hash);
  roots.sort();
  const referenceChange = await rpc("/sql-cost", [["UPDATE sync_entities SET payload_json=json_set(payload_json,'$.assetIds',json(?)) WHERE entity_type='entry' AND entity_id='performance-article'", JSON.stringify(article.assetIds)]]);
  report.warmupReads += reads(referenceChange);
  report.warmupWrites += writes(referenceChange);
  const concurrent = await Promise.all(clients.map(client => http(client, "/v1/sync/image-gc")));
  assert.equal(new Set(concurrent.map(result => result.etag)).size, 1, "Concurrent devices must observe one canonical snapshot");
  assert.equal(concurrent.flatMap(result => result.queries).filter(query => query.sql.startsWith("UPDATE image_gc_state AS g SET evaluated_at") && query.rowsWritten > 0).length, 1,
    "Only one transaction may replan the same reference revision");
  const liveSetUpdate = concurrent.flatMap(result => result.queries).find(query => query.sql.includes("SET live_hashes_json=") && query.rowsWritten > 0);
  report.liveSetChangeReads = liveSetUpdate.rowsRead;
  report.liveSetChangeWrites = liveSetUpdate.rowsWritten;
  assert.ok(liveSetUpdate.rowsWritten <= 4, "One added live hash must not rewrite the entire projection");
  const concurrentReads = concurrent.reduce((sum, result) => sum + reads(result), 0);
  assert.ok(concurrentReads <= size * 75 + 10000, `Concurrent planners repeated full work: ${concurrentReads}`);
  for (const [index, result] of concurrent.entries()) {
    assert.equal(result.status, 200, JSON.stringify(result));
    clients[index].feed = JSON.parse(result.body);
    report.warmupReads += reads(result);
    report.warmupWrites += writes(result);
  }
  // Checkpoint roots changed on all devices; receive the final shared revision once.
  for (let round = 0; round < 2; round++) for (const client of clients) {
    const result = await cycle(client);
    report.warmupReads += result.rowsRead;
    report.warmupWrites += result.rowsWritten;
  }

  for (let round = 0; round < 3; round++) for (const client of clients) {
    const result = await cycle(client);
    assert.equal(result.requests, 3, `Unchanged native cycles use one metadata, feed and pull request: ${JSON.stringify(result)}`);
    assert.equal(result.feedStatus, 304);
    assert.deepEqual(result.received, [], "Idle sync must not replay previously received changes");
    assert.equal(result.rowsWritten, 0, "Idle cycles must not rewrite checkpoints, rounds or planning stamps");
    report.idleNetworkBytes = Math.max(report.idleNetworkBytes ?? 0, result.networkBytes);
    report.idleCycleReads = Math.max(report.idleCycleReads, result.rowsRead);
    report.idleCycleWrites = Math.max(report.idleCycleWrites, result.rowsWritten);
  }
  assert.ok(report.idleCycleReads <= 100, JSON.stringify(report));
  for (let repeat = 0; repeat < 16; repeat++) {
    const beforeBytes = resources.requestBytes + resources.responseBytes;
    const client = clients[0];
    const response = await http(client, "/v1/sync/push", "POST", { protocolVersion: 3, cursor: client.cursor, operations: [{ operationId: `edit-${repeat}`,
      mutations: [{ entityType: "entry", entityId: "performance-article", baseRevision: 1 + repeat, operation: "upsert", payload: { ...article, contentMd: `Updated ${repeat}` } }] }] });
    assert.equal(response.status, 200, JSON.stringify(response));
    assert.equal(JSON.parse(response.body).results[0].status, "applied", response.body);
    const receipt = response.queries.find(query => query.sql.includes("INSERT INTO sync_operations"));
    assert.ok(receipt.rowsRead <= 40, `A text receipt must not scan unrelated categories: ${JSON.stringify(receipt)}`);
    const [[watermarks]] = await sql([["SELECT * FROM sync_watermarks"]]);
    let total = reads(response), written = writes(response);
    for (const device of clients) {
      const result = await cycle(device);
      assert.equal(result.dataUnchanged, true, "Text editing must transfer only the current deletion barrier");
      assert.ok(result.feedBytes < 20000, `Text editing resent the large image snapshot: ${result.feedBytes}`);
      const articleChange = result.received.find(change => change.entityType === "entry" && change.entityId === "performance-article");
      assert.ok(articleChange, `Device ${device.id} did not receive the published update`);
      assert.equal(articleChange.payload.contentMd, `Updated ${repeat}`);
      assert.equal(device.cursor, watermarks.head_cursor);
      total += result.rowsRead;
      written += result.rowsWritten;
    }
    report.editNetworkBytes = Math.max(report.editNetworkBytes ?? 0, resources.requestBytes + resources.responseBytes - beforeBytes);
    report.editAndConvergenceReads = Math.max(report.editAndConvergenceReads, total);
    report.editAndConvergenceWrites = Math.max(report.editAndConvergenceWrites, written);
  }
  assert.ok(report.editAndConvergenceReads < 2000, `Text-only edits must not scan the asset library: ${JSON.stringify(report)}`);
  // Real uploaded body bytes, sync metadata and downloads on all eight devices.
  // Body-only hashes must not invalidate the image graph or resend its catalog.
  const [[beforeBodies]] = await sql([["SELECT evaluated_at,plan_revision FROM image_gc_state"]]);
  for (let repeat = 0; repeat < 8; repeat++) {
    const beforeBytes = resources.requestBytes + resources.responseBytes;
    const beforeBodyTransfers = resources.bodyTransferNetworkBytes;
    const body = Buffer.from(`${repeat}:` + "长文章正文与图片引用分开存储。".repeat(1500));
    const hash = digest(body), path = `/v1/blobs/${hash}`, client = clients[0];
    const checked = await http(client, path, "HEAD");
    assert.equal(checked.status, 404, "The native upload checks blob availability first");
    const uploaded = await http(client, path, "PUT", body, { "Content-Length": String(body.length), "Content-Type": "application/octet-stream" });
    assert.equal(uploaded.status, 204, uploaded.body);
    const [[copies]] = await sql([["SELECT count(*) AS n FROM image_gc_copies WHERE source_sha256=?", hash]]);
    assert.equal(copies.n, 0, "Native body uploads must not register managed image copies");
    const payload = { ...article, contentBlobHash: hash, contentBlobSize: body.length };
    delete payload.contentMd;
    const pushed = await http(client, "/v1/sync/push", "POST", { protocolVersion: 3, cursor: client.cursor, operations: [{ operationId: `body-${repeat}`,
      mutations: [{ entityType: "entry", entityId: "performance-article", baseRevision: 17 + repeat, operation: "upsert", payload }] }] });
    assert.equal(JSON.parse(pushed.body).results[0].status, "applied", pushed.body);
    let total = reads(checked) + reads(uploaded) + reads(pushed), written = writes(checked) + writes(uploaded) + writes(pushed);
    for (const device of clients) {
      const result = await cycle(device);
      assert.equal(result.dataUnchanged, true);
      assert.ok(result.received.some(change => change.entityId === "performance-article" && change.payload.contentBlobHash === hash));
      const downloaded = await http(device, path);
      assert.equal(downloaded.status, 200, downloaded.body);
      assert.equal(downloaded.body, body.toString("utf8"));
      total += result.rowsRead + reads(downloaded);
      written += result.rowsWritten + writes(downloaded);
    }
    report.bodyEditAndConvergenceReads = Math.max(report.bodyEditAndConvergenceReads ?? 0, total);
    report.bodyEditAndConvergenceWrites = Math.max(report.bodyEditAndConvergenceWrites ?? 0, written);
    report.bodyEditNetworkBytes = Math.max(report.bodyEditNetworkBytes ?? 0, resources.requestBytes + resources.responseBytes - beforeBytes);
    report.bodyTransferNetworkBytes = Math.max(report.bodyTransferNetworkBytes ?? 0, resources.bodyTransferNetworkBytes - beforeBodyTransfers);
    report.bodyEditMetadataNetworkBytes = Math.max(report.bodyEditMetadataNetworkBytes ?? 0,
      resources.requestBytes + resources.responseBytes - beforeBytes - (resources.bodyTransferNetworkBytes - beforeBodyTransfers));
  }
  const [[afterBodies]] = await sql([["SELECT evaluated_at,plan_revision FROM image_gc_state"]]);
  assert.deepEqual(afterBodies, beforeBodies, "Unrelated body hashes must not rebuild the image graph");
  assert.ok(report.bodyEditAndConvergenceReads < 2000, JSON.stringify(report));
  assert.equal(resources.bodyBlobPuts, 8);
  assert.equal(resources.bodyBlobGets, 64);
  assert.equal(resources.bodyValidationGets, 8);
  for (let repeat = 0; repeat < 3; repeat++) {
    const beforeBytes = resources.requestBytes + resources.responseBytes;
    const asset = assets.at(-1), generation = `delayed-${repeat}`;
    const response = await http(clients[0], "/v1/sync/image-gc/public/register", "POST", { copyId: `delayed-copy-${repeat}`, generation,
      sha256: asset.hash, contentSha256: asset.hash, bytes: asset.bytes.length, scope: "c".repeat(64),
      key: `images/wcbgc-s3-${state.instance_id}-${state.epoch}-${generation}.png`, publicUrl: `https://images.example/${generation}.png`, version: null, protected: false });
    assert.equal(response.status, 200, JSON.stringify(response));
    let total = reads(response), written = writes(response);
    for (const device of clients) { const result = await cycle(device); total += result.rowsRead; written += result.rowsWritten; }
    report.registrationNetworkBytes = Math.max(report.registrationNetworkBytes ?? 0, resources.requestBytes + resources.responseBytes - beforeBytes);
    report.registrationAndConvergenceReads = Math.max(report.registrationAndConvergenceReads, total);
    report.registrationAndConvergenceWrites = Math.max(report.registrationAndConvergenceWrites, written);
  }
  // A complete private backup exists in local R2; the retained job exercises
  // the unchanged negative path on every device, including concurrent retries.
  const expiryAt = now;
  const eligibleIndex = originalCount + Math.ceil(aliasCount / 12) * 12;
  const retainedIndex = originalCount;
  for (const [name, index] of [["eligible", eligibleIndex], ["retained", retainedIndex]]) {
    const asset = assets[index], jobId = `expiry-${name}`;
    const key = `wcbgc_recycle_${state.instance_id}_${state.workspace_id}_${state.epoch}_${jobId}_${asset.hash}`;
    await rpc("/blob-put", { key, base64: asset.bytes.toString("base64"), checksum: asset.hash });
    await sql([[`INSERT INTO image_gc_jobs(id,copy_id,generation,round_id,executor,state,backup_key,backup_verified,created_at,expires_at)
      VALUES(?,?,?,?,?,'retired',?,1,?,?)`, jobId, `copy-${index}`, `generation-${index}`, clients[0].feed.roundId, clients[0].id, key, now - 31 * day, now - day],
      ["UPDATE image_gc_copies SET state='retired' WHERE id=?", `copy-${index}`]]);
  }
  const expiryPlan = await http(clients[0], "/v1/sync/image-gc");
  // Measure the authenticated HTTP route, including identity/device SQL, while
  // keeping expiry R2 I/O separate from the metadata-only I/O counter above.
  const expire = async (client, name) => {
    const result = await rpc("/http-cost", { path: "/v1/sync/image-gc/expire", method: "POST",
      headers: { ...headers(client), "Content-Type": "application/json" }, body: JSON.stringify({ jobId: `expiry-${name}` }) });
    return { ...result, error: result.status === 200 ? undefined : JSON.parse(result.body).error };
  };
  const blocked = await expire(clients[0], "retained");
  assert.equal(blocked.error, "gc_recovery_retained");
  const expired = await expire(clients[0], "eligible");
  assert.equal(expired.status, 200, JSON.stringify(expired));
  assert.equal(expired.io.removes, 1);
  assert.equal(expired.io.readBytes, assets[eligibleIndex].bytes.length);
  let repeatReads = 0;
  for (let round = 0; round < 3; round++) {
    const repeated = await Promise.all(clients.map(client => expire(client, "retained")));
    for (const result of repeated) {
      assert.equal(result.error, "gc_recovery_retained");
      assert.equal(writes(result), 0, JSON.stringify(result));
      assert.equal(result.io.gets + result.io.heads + result.io.removes, 0);
      repeatReads = Math.max(repeatReads, reads(result));
    }
  }
  assert.ok(reads(expired) < size * 10 + 1000, `Expiry must stay linear: ${reads(expired)}`);
  assert.ok(repeatReads < 50, `Retained jobs must reuse the checked dependency snapshot: ${repeatReads}`);
  report.expiryPlanReads = reads(expiryPlan);
  report.expiryReads = Math.max(reads(expired), reads(blocked));
  report.expiryWrites = Math.max(writes(expired), writes(blocked));
  report.retainedRepeatReads = repeatReads;
  report.expiryConvergenceRequests = 0;
  report.expiryConvergenceNetworkBytes = 0;
  report.expiryConvergenceReads = 0;
  report.expiryConvergenceWrites = 0;
  for (const client of clients) {
    const converged = await cycle(client);
    assert.equal(client.feed.copies.find(copy => copy.id === `copy-${eligibleIndex}`).state, "expired");
    report.expiryConvergenceRequests += converged.requests;
    report.expiryConvergenceNetworkBytes += converged.networkBytes;
    report.expiryConvergenceReads += converged.rowsRead;
    report.expiryConvergenceWrites += converged.rowsWritten;
    assert.ok(converged.feedBytes < 22000, "Expiry convergence must transfer a delta");
  }
  const retainedStatements = [];
  let retainedJobs = 0;
  for (let number = 0; number < renderCount; number++) {
    const index = originalCount + number;
    if (number % 12 >= 7 || index === eligibleIndex) continue;
    const asset = assets[index], jobId = index === retainedIndex ? "expiry-retained" : `retained-${index}`;
    retainedStatements.push(["INSERT OR IGNORE INTO image_gc_protections VALUES(?,'manual','retained-load',?)", asset.hash, now]);
    if (index !== retainedIndex) retainedStatements.push([`INSERT INTO image_gc_jobs(id,copy_id,generation,round_id,executor,state,backup_key,backup_verified,created_at,expires_at)
      VALUES(?,?,?,?,?,'retired',?,1,?,?)`, jobId, `copy-${index}`, `generation-${index}`, clients[0].feed.roundId, clients[0].id,
      `wcbgc_recycle_${state.instance_id}_${state.workspace_id}_${state.epoch}_${jobId}_${asset.hash}`, now - 31 * day, now - day]);
    retainedStatements.push(["UPDATE image_gc_copies SET state='retired' WHERE id=?", `copy-${index}`]);
    retainedJobs++;
  }
  await sql(retainedStatements);
  for (const client of clients) await cycle(client);
  // The first device receives the retained decisions on its next feed.
  for (const client of clients) await cycle(client);
  const expiryRequests = resources.expiryRequests;
  assert.ok(expiryRequests >= retainedJobs, "Exercise first-time retained checks through actual private and public HTTP routes");
  for (let round = 0; round < 3; round++) for (const client of clients) {
    const unchanged = await cycle(client);
    assert.equal(unchanged.feedStatus, 304);
    assert.equal(unchanged.rowsWritten, 0);
    assert.ok(unchanged.rowsRead <= 100);
  }
  assert.equal(resources.expiryRequests, expiryRequests, "A stable backlog must not cause per-job network retries on every device");
  report.retainedJobs = retainedJobs;
  // One metadata + feed + pull per device; changes add checkpoint and push/pull.
  // Cold recovery work conservatively allows two convergence rounds per job.
  // Public expiry opens its own Remote before the actual route. Count this
  // metadata request for every copy, conservatively treating all as public.
  const publicMetadataRequests = renderCount + retainedJobs;
  for (const intervalSeconds of [300, 30]) {
    const dailyReads = report.warmupReads + report.idleCycleReads * clients.length * 86400 / intervalSeconds
      + Math.max(report.editAndConvergenceReads, report.bodyEditAndConvergenceReads) * 256 + report.registrationAndConvergenceReads * 16
      + report.expiryPlanReads + (report.expiryReads + report.expiryConvergenceReads) * renderCount + repeatReads * clients.length * 86400 / intervalSeconds
      + publicMetadataRequests * report.metadataReads;
    const dailyWrites = report.warmupWrites + report.idleCycleWrites * clients.length * 86400 / intervalSeconds
      + Math.max(report.editAndConvergenceWrites, report.bodyEditAndConvergenceWrites) * 256 + report.registrationAndConvergenceWrites * 16 + writes(expiryPlan) + (report.expiryWrites + report.expiryConvergenceWrites) * renderCount;
    // HTTP bodies only; transport headers and TLS overhead are outside this local counter.
    const dailyMetadataNetworkBytes = report.idleNetworkBytes * clients.length * 86400 / intervalSeconds
      + Math.max(report.editNetworkBytes, report.bodyEditMetadataNetworkBytes) * 256 + report.registrationNetworkBytes * 16
      + (report.expiryConvergenceNetworkBytes + 1024) * renderCount + resources.requestBytes + resources.responseBytes - resources.bodyTransferNetworkBytes
      + publicMetadataRequests * report.metadataBytes;
    // Retain the metadata budget; separately budget the newly exercised body transfers.
    const dailyBodyTransferBytes = report.bodyTransferNetworkBytes * 256 + resources.bodyTransferNetworkBytes;
    const dailyNetworkBytes = dailyMetadataNetworkBytes + dailyBodyTransferBytes;
    assert.ok(dailyMetadataNetworkBytes < 512 * 1024 * 1024, `Daily metadata HTTP bodies exceed 512 MiB: ${dailyMetadataNetworkBytes}`);
    assert.ok(dailyBodyTransferBytes < 256 * 1024 * 1024, `Daily article blob transfers exceed 256 MiB: ${dailyBodyTransferBytes}`);
    // Changed cycles replace scheduled cycles; count their checkpoint, upload,
    // push and download requests once. Excess changes still add full cycles.
    const changedCyclesPerDevice = 256 + 16 + renderCount;
    const replacedPollRequests = Math.min(86400 / intervalSeconds, changedCyclesPerDevice) * clients.length * 3;
    const dailyRequests = clients.length * 86400 / intervalSeconds * 3 - replacedPollRequests
      + 256 * (clients.length * 5 + 3) + 16 * (clients.length * 4 + 1)
      + renderCount * (report.expiryConvergenceRequests + 1) + retainedJobs + resources.requests + publicMetadataRequests;
    assert.ok(dailyRequests < 80000, `Daily Worker requests must reserve 20k: ${dailyRequests}`);
    assert.ok(dailyReads < 4000000, `Eight-device 24h budget must retain 1M rows for other work: ${JSON.stringify({ intervalSeconds, dailyReads, report })}`);
    assert.ok(dailyWrites < 80000, `Eight-device 24h write budget must retain 20k rows: ${JSON.stringify({ dailyWrites, report })}`);
    t.diagnostic(JSON.stringify({ intervalSeconds, dailyReads, dailyWrites, dailyRequests, dailyNetworkBytes, dailyMetadataNetworkBytes, dailyBodyTransferBytes,
      metadataNetworkBudgetBytes: 512 * 1024 * 1024, bodyTransferBudgetBytes: 256 * 1024 * 1024,
      requestBudget: 80000, dailyBudget: 4000000, dailyWriteBudget: 80000, editsPerDay: 256, registrationsPerDay: 16, ...report }));
  }
  const [plan] = await sql([["EXPLAIN QUERY PLAN SELECT * FROM image_gc_live_hashes"]]);
  assert.ok(plan.some(row => row.detail.includes("MATERIALIZE renders")), JSON.stringify(plan));
  assert.ok(plan.some(row => row.detail.includes("sync_content_blob_hash")), JSON.stringify(plan));
  const [categoryPlan] = await sql([[`EXPLAIN QUERY PLAN SELECT entity_id FROM sync_entities WHERE entity_type='category' AND deleted_at IS NULL
    AND json_extract(payload_json,'$.parentId') IS ? AND json_extract(payload_json,'$.name')=? COLLATE NOCASE`, null, "Category 0"]]);
  assert.ok(categoryPlan.some(row => row.detail.includes("sync_category_name") && row.detail.includes("<expr>=?")), JSON.stringify(categoryPlan));
  const [recoveryPlan] = await sql([["EXPLAIN QUERY PLAN SELECT * FROM image_gc_recovery_hashes"]]);
  assert.ok(recoveryPlan.some(row => row.detail.includes("MATERIALIZE renders")), JSON.stringify(recoveryPlan));
  const [deltaPlan] = await sql([["EXPLAIN QUERY PLAN SELECT entity_id FROM image_gc_feed_changes WHERE entity_kind='copy' AND revision>?", 1]]);
  assert.ok(deltaPlan.some(row => row.detail.includes("image_gc_feed_revision") && row.detail.includes("revision>?")), JSON.stringify(deltaPlan));
  // Separate catalog-growth probe: these copies are not part of the 24h workload.
  // Exercise the real planner and referenced-asset validation after adding aliases.
  await sql(Array.from({ length: 2000 }, (_, index) => [`INSERT INTO image_gc_copies
    (id,backend,scope,object_key,generation,source_sha256,content_sha256,size_bytes,managed,state,created_at,created_epoch)
    VALUES(?,'private','unmanaged-load',?,?,?,?,?,0,'live',?,?)`, `unmanaged-${index}`, `unmanaged-key-${index}`, `unmanaged-generation-${index}`,
    assets[0].hash, assets[0].hash, assets[0].bytes.length, now, state.epoch]));
  // This client owns the inserted aliases, so measure planning with its known
  // current data tag rather than benchmarking a second catalog download.
  const [[expandedState]] = await sql([[`SELECT s.instance_id||':'||s.epoch||':'||g.plan_revision||':'||g.feed_revision AS data_tag
    FROM sync_identity s CROSS JOIN image_gc_state g`]]);
  const expanded = await http(clients[0], "/v1/sync/image-gc", "GET", undefined, {
    "If-None-Match": clients[0].feed.etag, "X-Image-Gc-Data-Tag": expandedState.data_tag, "X-Image-Gc-Delta": "1" });
  const expandedPlanner = expanded.queries.find(query => query.sql.includes("UPDATE image_gc_copies SET state=CASE"));
  assert.ok(expandedPlanner.rowsRead <= renderCount * 12 + 100, JSON.stringify(expandedPlanner));
  const probe = await http(clients[0], "/v1/sync/push", "POST", { protocolVersion: 3, cursor: clients[0].cursor, operations: [{ operationId: "alias-probe",
    mutations: [{ entityType: "entry", entityId: "alias-probe", baseRevision: 0, operation: "upsert",
      payload: { ...article, assetIds: [assets[0].id], coverAssetId: null } }] }] });
  assert.equal(JSON.parse(probe.body).results[0].status, "applied", probe.body);
  assert.ok(reads(probe) < 150, "Referenced-asset validation must skip 2,000 live aliases");
  t.diagnostic(JSON.stringify({ assets: size, extraUnmanagedCopies: 2000, expandedPlannerReads: expandedPlanner.rowsRead, aliasPushReads: reads(probe) }));
  latencies.sort((a, b) => a - b);
  const percentile = value => latencies[Math.ceil(latencies.length * value) - 1];
  assert.ok(percentile(0.99) < 1000, `Local instrumented HTTP p99 exceeded 1s: ${percentile(0.99)}`);
  assert.equal(resources.r2Calls, 0, "Metadata, edits and registrations must not reread image bytes");
  t.diagnostic(JSON.stringify({ assets: size, resources, httpMs: { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) },
    peakSampledHeapBytes: peakHeapBytes, expiryR2: expired.io, expirySqlMs: expired.queries.reduce((sum, query) => sum + query.durationMs, 0) }));
});
