import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { authenticateRequest, claim, connect, createAccessKey, createRecoveryKey, join, listDevices, recover, revoke, type DeviceAuthorization, type AuthenticatedIdentity } from "./auth.js";
import {
  entityType, hashPattern, id, integer, invalid, MAX_BLOB_BYTES, MAX_PUSH_BYTES,
  operation, queryInteger, record, SyncError, text, PROTOCOL_VERSION,
} from "./protocol.js";
import { identity, query, type BlobStore, type Database } from "./storage.js";
import { apply, bootstrap, checkIdentity, checkPush, getEntity, lookupReceipt, pull, seed, type Client } from "./sync.js";
import { snapshot } from "./client-planning.js";
import { diagnoseEntities } from "./diagnostics.js";
import { reservePublic, registerPublic, commitPublic, backupPublic, completePublic, publicBackup, restoredPublic, expirePublic } from "./image-gc-s3.js";
import { gcFeed, gcCheckpoint, gcProtect, gcBeginDelete, gcImportHistory } from "./image-gc.js";
import { privateLocation, putManagedPrivate, gcRunPrivateJob, gcRestorePrivate, gcExpirePrivate } from "./image-gc-store.js";
import { gcIntents,gcPropose,gcAck,gcAdmit } from "./gc-coordination.js";

type Variables = { device: DeviceAuthorization; client: Client; identity: AuthenticatedIdentity };
type Services = { db: Database; blobs: BlobStore; setupSecret: string | undefined };
type Route = Context<{ Variables: Variables; Bindings: Services }>;

async function json(c: Route) {
  let value: unknown;
  try {
    value = await c.req.json();
  } catch (error) {
    if (error instanceof SyntaxError) invalid("invalid_json");
    throw error;
  }
  return record(value);
}

function createRouter() {
  const app = new Hono<{ Variables: Variables; Bindings: Services }>();
  app.use("*", async (c, next) => {
    const { db, blobs, setupSecret } = c.env;
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof SyncError) return c.json({ error: error.code, ...error.reason ? { reason: error.reason } : {}, ...error.field ? { field: error.field } : {} }, error.status);
    console.error("Sync request failed", error);
    return c.json({ error: "internal_error" }, 500);
  });
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  app.use("/v1/*", async (c, next) => {
    const { db, blobs, setupSecret } = c.env;
    if (c.req.path !== "/v1/meta" && c.req.header("X-Sync-Protocol") !== String(PROTOCOL_VERSION)) {
      throw new SyncError(426, "unsupported_protocol");
    }
    await next();
  });
  app.get("/v1/meta", async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const state = await identity(db);
    return c.json({
      protocolVersion: PROTOCOL_VERSION, serverInstanceId: state.instance_id, syncEpoch: state.epoch,
      claimed: Boolean(state.claimed), seedStatus: state.seed_status,
      canvasSync: true, connectionRecovery: true, workspaceAccess: true,
      unifiedConnect: true, operationReceiptLookup: true, seedDeviceId: state.seed_device, imageVersionGc: 1, imagePublicRegistration: 1,
      clientPlanning: true,
    });
  });

  const limitBody = (maxSize: number) => bodyLimit({
    maxSize, onError: (c) => c.json({ error: "request_too_large" }, 413),
  });
  const smallBody = limitBody(4096);
  app.post("/v1/connect", smallBody, async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const input = await json(c);
    return c.json(await connect(db, setupSecret, input.accessKey, input.deviceToken, text(input.name, 128),
      c.req.header("X-Sync-Instance") ?? "", c.req.header("X-Sync-Epoch") ?? ""));
  });
  app.post("/v1/setup/claim", smallBody, async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const input = await json(c);
    return c.json(await claim(db, setupSecret, input.setupSecret, input.deviceToken, text(input.name, 128)), 201);
  });
  app.post("/v1/devices/join", smallBody, async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const input = await json(c);
    return c.json(await join(db, input.accessKey, input.deviceToken, text(input.name, 128)), 201);
  });
  app.post("/v1/recover", smallBody, async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const input = await json(c);
    return c.json(await recover(db, input.recoveryKey, input.deviceToken, text(input.name, 128)), 200);
  });

  app.use("/v1/*", async (c, next) => {
    const { db, blobs, setupSecret } = c.env;
    const device = await authenticateRequest(db, c.req.header("Authorization"));
    c.set("device", device);
    c.set("identity", device.identity);
    await next();
  });
  app.post("/v1/access-key", async (c) => { const { db, blobs, setupSecret } = c.env; return c.json(await createAccessKey(db, c.get("device")), 201); });
  app.post("/v1/recovery-key", async (c) => { const { db, blobs, setupSecret } = c.env; return c.json(await createRecoveryKey(db, c.get("device")), 201); });
  app.get("/v1/devices", async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const rows = await listDevices(db);
    return c.json({ currentDeviceId: c.get("device").id, devices: rows.map((row) => ({
      deviceId: row.id, name: row.name, createdAt: row.created_at, revokedAt: row.revoked_at,
    })) });
  });
  app.delete("/v1/devices/:id", async (c) => {
    const { db, blobs, setupSecret } = c.env;
    await revoke(db, c.get("device"), id(c.req.param("id")));
    return c.body(null, 204);
  });

  for (const path of ["/v1/sync/*", "/v1/blobs/*"]) {
    app.use(path, async (c, next) => {
    const { db, blobs, setupSecret } = c.env;
      const { id: deviceId, tokenHash } = c.get("device");
      const client = {
        instanceId: c.req.header("X-Sync-Instance") ?? "",
        epoch: c.req.header("X-Sync-Epoch") ?? "",
        deviceId, tokenHash,
      };
      const state = c.get("identity");
      checkIdentity(state, client);
      c.set("client", client);
      c.set("identity", state);
      const receiptLookup=c.req.method==="POST"&&c.req.path==="/v1/sync/receipts/lookup";
      if (!receiptLookup && c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.header("X-Sync-Planning") !== "1") {
        throw new SyncError(426, "client_planning_required");
      }
      await next();
    });
  }
  app.post("/v1/sync/seed", smallBody, async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const { action } = await json(c);
    if (action !== "begin" && action !== "finish") invalid("invalid_seed_action");
    return c.json(await seed(db, c.get("client"), action));
  });
  app.get("/v1/sync/state", async c => {
    const { db, blobs, setupSecret } = c.env;
    const state = c.get("identity");
    return c.json({ headCursor: state.head_cursor, gcRevision: state.revision, seedStatus: state.seed_status });
  });
  app.post("/v1/sync/push", limitBody(MAX_PUSH_BYTES), async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const input = await json(c);
    const planned = snapshot(input.planning);
    if (input.protocolVersion !== PROTOCOL_VERSION) throw new SyncError(400, "unsupported_protocol");
    const cursor = integer(input.cursor);
    checkPush(c.get("identity"), c.get("client"), cursor);
    if (!Array.isArray(input.operations) || !input.operations.length || input.operations.length > 20) {
      invalid("invalid_operation_count");
    }
    const results = [];
    for (const [index, value] of input.operations.entries()) {
      let parsed: ReturnType<typeof operation>;
      try {
        parsed = operation(value, false);
      } catch (error) {
        if (!(error instanceof SyncError) || error.status >= 500) throw error;
        results.push({ index, status: "rejected", reason: error.code, ...error.field ? { field: error.field } : {} });
        continue;
      }
      let result;
      try { result = await apply(db, c.get("client"), cursor, parsed, planned); }
      catch(error) {
        if(!(error instanceof SyncError)||error.code!=="operation_id_reused")throw error;
        results.push({index,operationId:parsed.operationId,status:"rejected",reason:error.code});
        continue;
      }
      results.push({ index, ...result });
      if (result.status === "applied" || result.status === "already_applied") {
        planned.expectedHead = Math.max(planned.expectedHead, result.cursor!);
        planned.gcRevision = result.gcRevision;
      }
    }
    return c.json({ results });
  });
  app.post("/v1/sync/receipts/lookup", limitBody(MAX_PUSH_BYTES), async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const input = await json(c);
    return c.json(await lookupReceipt(db, c.get("client"), id(input.originDeviceId), operation(input.operation, false)));
  });
  app.get("/v1/sync/bootstrap", async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const afterType = c.req.query("afterType");
    const afterId = c.req.query("afterId");
    if ((afterType === undefined) !== (afterId === undefined)) invalid("invalid_after_key");
    const limit = Math.min(100, queryInteger(c.req.query("limit"), 100));
    if (limit === 0) invalid("invalid_limit");
    return c.json(await bootstrap(db, c.get("client"),
      afterType === undefined ? "" : entityType(afterType),
      afterId === undefined ? "" : id(afterId), limit));
  });
  app.get("/v1/sync/diagnostics", async c => {
    const { db, blobs, setupSecret } = c.env;
    const afterType = c.req.query("afterType"), afterId = c.req.query("afterId");
    if ((afterType === undefined) !== (afterId === undefined)) invalid("invalid_after_key");
    return c.json(await diagnoseEntities(db, blobs, afterType === undefined ? "" : entityType(afterType),
      afterId === undefined ? "" : id(afterId)));
  });
  app.get("/v1/sync/pull", async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const cursor = queryInteger(c.req.query("cursor"), 0);
    const through = queryInteger(c.req.query("throughCursor"), Number.MAX_SAFE_INTEGER);
    const limit = Math.min(100, queryInteger(c.req.query("limit"), 100));
    if (!limit || through < cursor) invalid();
    return c.json(await pull(db, c.get("client"), cursor,
      c.req.query("throughCursor") === undefined ? undefined : through, limit));
  });
  app.get("/v1/sync/entities/:type/:id", async (c) => {
    const { db, blobs, setupSecret } = c.env;
    if (c.get("identity").seed_status !== "ready") throw new SyncError(409, "workspace_not_ready");
    return c.json(await getEntity(db, entityType(c.req.param("type")), id(c.req.param("id"))));
  });
  app.post("/v1/sync/image-gc/import",smallBody,async c=>{ const { db, blobs, setupSecret } = c.env; return c.json(await gcImportHistory(db,c.get("client"),await json(c))); });
  app.post("/v1/sync/image-gc/intents",limitBody(MAX_PUSH_BYTES),async c=>{ const { db, blobs, setupSecret } = c.env; return c.json(await gcIntents(db,c.get("client"),await json(c))); });
  app.post("/v1/sync/image-gc/plans",limitBody(MAX_PUSH_BYTES),async c=>{ const { db, blobs, setupSecret } = c.env; return c.json(await gcPropose(db,c.get("client"),await json(c))); });
  app.post("/v1/sync/image-gc/plans/ack",smallBody,async c=>{ const { db, blobs, setupSecret } = c.env; return c.json(await gcAck(db,c.get("client"),await json(c))); });
  app.post("/v1/sync/image-gc/plans/admit",smallBody,async c=>{ const { db, blobs, setupSecret } = c.env; return c.json(await gcAdmit(db,c.get("client"),await json(c))); });
  app.get("/v1/sync/image-gc", async c => {
    const { db, blobs, setupSecret } = c.env;
    const known = c.req.header("If-None-Match");
    const feed = await gcFeed(db, c.get("client"), Date.now(), known, c.req.header("X-Image-Gc-Data-Tag"), c.req.header("X-Image-Gc-Delta") === "1", c.get("identity"));
    c.header("ETag", feed?.etag ?? known!);
    return feed ? c.json(feed) : c.body(null, 304);
  });
  app.post("/v1/sync/image-gc/checkpoint", limitBody(MAX_PUSH_BYTES), async c =>
    { const { db, blobs, setupSecret } = c.env; return c.json(await gcCheckpoint(db, c.get("client"), await json(c))); });
  app.post("/v1/sync/image-gc/protect", limitBody(MAX_PUSH_BYTES), async c => {
    const { db, blobs, setupSecret } = c.env;
    const input = await json(c);
    if (!Array.isArray(input.hashes) || input.hashes.some(hash => typeof hash !== "string")) invalid("invalid_gc_protection");
    return c.json(await gcProtect(db, c.get("client"), input.hashes as string[], id(input.owner)));
  });
  app.post("/v1/sync/image-gc/delete", smallBody, async c => {
    const { db, blobs, setupSecret } = c.env;
    const input = await json(c);
    return c.json(await gcBeginDelete(db, c.get("client"), id(input.copyId), id(input.roundId)));
  });
  app.post("/v1/sync/image-gc/run", smallBody, async c =>
    { const { db, blobs, setupSecret } = c.env; return c.json(await gcRunPrivateJob(db, blobs, c.get("client"), id((await json(c)).jobId))); });
  app.post("/v1/sync/image-gc/restore", smallBody, async c => {
    const { db, blobs, setupSecret } = c.env;
    const input = await json(c);
    if (typeof input.sha256 !== "string" || !hashPattern.test(input.sha256)) invalid("invalid_hash");
    return c.json(await gcRestorePrivate(db, blobs, c.get("client"), input.sha256, input.retain === true));
  });
  app.post("/v1/sync/image-gc/expire", smallBody, async c =>
    { const { db, blobs, setupSecret } = c.env; return c.json(await gcExpirePrivate(db, blobs, c.get("client"), id((await json(c)).jobId))); });
  app.post("/v1/sync/image-gc/public/reserve", smallBody, async c => { const { db, blobs, setupSecret } = c.env; return c.json(await reservePublic(db,c.get("client"),await json(c))); });
  app.post("/v1/sync/image-gc/public/register", limitBody(16 * 1024), async c => { const { db, blobs, setupSecret } = c.env; return c.json(await registerPublic(db,c.get("client"),await json(c))); });
  app.post("/v1/sync/image-gc/public/commit", smallBody, async c => { const { db, blobs, setupSecret } = c.env; return c.json(await commitPublic(db,c.get("client"),await json(c))); });
  app.put("/v1/sync/image-gc/public/backup/:id", limitBody(MAX_BLOB_BYTES), async c => {
    const { db, blobs, setupSecret } = c.env;
    const source=c.req.raw.body; if(!source) invalid("missing_blob");
    return c.json(await backupPublic(db,blobs,c.get("client"),id(c.req.param("id")),source));
  });
  app.get("/v1/sync/image-gc/public/backup/:id", async c => {
    const { db, blobs, setupSecret } = c.env;
    const bytes=await publicBackup(db,blobs,c.get("client"),id(c.req.param("id")));
    c.header("Content-Type","application/octet-stream");return c.body(bytes);
  });
  app.post("/v1/sync/image-gc/public/complete", smallBody, async c => { const { db, blobs, setupSecret } = c.env; return c.json(await completePublic(db,c.get("client"),await json(c))); });
  app.post("/v1/sync/image-gc/public/restored", smallBody, async c => { const { db, blobs, setupSecret } = c.env; return c.json(await restoredPublic(db,c.get("client"),await json(c))); });
  app.post("/v1/sync/image-gc/public/expire",smallBody,async c=>{ const { db, blobs, setupSecret } = c.env; return c.json(await expirePublic(db,blobs,c.get("client"),id((await json(c)).jobId))); });
  app.put("/v1/blobs/:sha256", async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const hash = c.req.param("sha256");
    if (!hashPattern.test(hash)) invalid("invalid_hash");
    const contentLength = c.req.header("Content-Length");
    if (contentLength === undefined) throw new SyncError(411, "length_required");
    const size = queryInteger(contentLength, 0);
    if (size > MAX_BLOB_BYTES) throw new SyncError(413, "blob_too_large");
    const source = c.req.raw.body;
    if (!source) invalid("missing_blob");
    const client = c.get("client");
    const current = await privateLocation(db, hash);
    if (c.req.header("X-Image-Version-Gc") === "1" || current?.managed) {
      await putManagedPrivate(db, blobs, client, hash, size, source);
      return c.body(null, 204);
    }
    await blobs.put(hash, size, source);
    const rows = await query<{ sha256: string }>(db, [
      `INSERT INTO sync_blobs
       SELECT ?, ? FROM sync_identity WHERE instance_id = ? AND epoch = ?
         AND EXISTS (SELECT 1 FROM sync_devices WHERE id = ? AND token_hash = ? AND revoked_at IS NULL)
       ON CONFLICT (sha256) DO UPDATE SET size_bytes = excluded.size_bytes RETURNING sha256`,
      hash, size, client.instanceId, client.epoch, client.deviceId, client.tokenHash,
    ]);
    if (!rows.length) {
      checkIdentity(await identity(db), client);
      throw new SyncError(401, "invalid_device");
    }
    return c.body(null, 204);
  });
  app.get("/v1/blobs/:sha256", async (c) => {
    const { db, blobs, setupSecret } = c.env;
    const hash = c.req.param("sha256");
    if (!hashPattern.test(hash)) invalid("invalid_hash");
    const [object] = await query<{ size_bytes: number }>(db, ["SELECT size_bytes FROM sync_blobs WHERE sha256 = ?", hash]);
    if (!object) throw new SyncError(404, "blob_not_found");
    let location = await privateLocation(db, hash);
    if (location && !["live", "waiting"].includes(location.state)) throw new SyncError(410, "gc_restore_required");
    if (location?.managed && location.created_epoch !== c.get("client").epoch) {
      const old = await blobs.get(location.object_key);
      if (!old) throw new SyncError(503, "blob_unavailable");
      await putManagedPrivate(db, blobs, c.get("client"), hash, location.size_bytes, old);
      location = await privateLocation(db, hash);
    }
    const isHead = c.req.raw.method === "HEAD";
    const body = isHead ? null : await blobs.get(location?.object_key ?? hash);
    if (!isHead && !body) throw new SyncError(503, "blob_unavailable");
    c.header("Content-Type", "application/octet-stream");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Content-Length", String(object.size_bytes));
    return body ? c.body(body) : c.body(null);
  });
  return app;
}

// Route registration and router compilation are shared; services stay request-local.
const router = createRouter();
export function createApp(db: Database, blobs: BlobStore, setupSecret: string | undefined) {
  const services = { db, blobs, setupSecret };
  return {
    fetch: (request: Request) => router.fetch(request, services),
    request: (input: Request | string | URL, init?: RequestInit) => router.request(input, init, services),
  };
}
