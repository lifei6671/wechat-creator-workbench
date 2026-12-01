// Isolated local test entrypoint; never imported by the production Worker.
import { d1Database, type D1Binding } from "../src/adapters/d1.js";
import { r2Blobs, type R2Binding } from "../src/adapters/r2.js";
import { gcFeed, gcCheckpoint, gcBeginDelete } from "../src/image-gc.js";
import { putManagedPrivate, gcRunPrivateJob, gcRestorePrivate, gcExpirePrivate, privateLocation } from "../src/image-gc-store.js";
import { reservePublic,registerPublic,commitPublic,backupPublic,completePublic,publicBackup,restoredPublic,expirePublic } from "../src/image-gc-s3.js";
import { SyncError } from "../src/protocol.js";
import { apply, type Client } from "../src/sync.js";
import type { BlobStore, Statement } from "../src/storage.js";
import { createApp } from "../src/app.js";

type Env = { DB: D1Binding; BLOBS: R2Binding; GC_TEST_TOKEN: string };
export default {
  async fetch(request: Request, env: Env) {
    if (request.headers.get("Authorization") !== `Bearer ${env.GC_TEST_TOKEN}`) return new Response(null, { status: 403 });
    const db = d1Database(env.DB), store = r2Blobs(env.BLOBS);
    const action = new URL(request.url).pathname;
    try {
      if (action === "/sql") return Response.json(await db.batch(await request.json() as Statement[]));
      if (action === "/blob-put") {
        const input = await request.json() as { key: string; base64: string; checksum: string };
        const bytes = Uint8Array.from(atob(input.base64), value => value.charCodeAt(0));
        await store.put(input.key, bytes.length, bytes, input.checksum);
        return Response.json({ bytes: bytes.length });
      }
      if (action === "/put") {
        const client = JSON.parse(request.headers.get("X-Test-Client")!) as Client;
        return Response.json(await putManagedPrivate(db, store, client, request.headers.get("X-Test-Hash")!, Number(request.headers.get("Content-Length")), request.body!));
      }
      const input = await request.json() as { client: Client; hash: string; jobId: string; copyId: string; roundId: string; timestamp: number; cursor: number; operation: Parameters<typeof apply>[3] };
      if (action === "/feed-cost" || action === "/register-cost" || action === "/apply-cost" || action === "/http-cost" || action === "/sql-cost" || action === "/expire-cost") {
        const queries: { sql: string; rowsRead: number; rowsWritten: number; durationMs: number }[] = [];
        const io = { heads: 0, gets: 0, puts: 0, removes: 0, readBytes: 0, writtenBytes: 0 };
        const measuredStore: BlobStore = {
          head: key => { io.heads++; return store.head(key); },
          async get(key) {
            io.gets++;
            const source = await store.get(key);
            return source?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
              transform(chunk, controller) { io.readBytes += chunk.byteLength; controller.enqueue(chunk); },
            })) ?? null;
          },
          put(key, size, source, checksum) { io.puts++; io.writtenBytes += size; return store.put(key, size, source, checksum); },
          async remove(key) { io.removes++; await store.remove!(key); },
        };
        const measured = { async batch(statements: Statement[]) {
          const results = await env.DB.batch(statements.map(([sql, ...values]) => env.DB.prepare(sql).bind(...values))) as { results: object[]; meta: { rows_read: number; rows_written: number; duration: number } }[];
          results.forEach((result, index) => queries.push({ sql: statements[index][0], rowsRead: result.meta.rows_read, rowsWritten: result.meta.rows_written, durationMs: result.meta.duration }));
          return results.map(result => result.results);
        } };
        if (action === "/sql-cost") return Response.json({ result: await measured.batch(input as unknown as Statement[]), queries });
        if (action === "/http-cost") {
          const { path, method, headers, body } = input as unknown as { path: string; method: string; headers: Record<string,string>; body?: string };
          const response = await createApp(measured, measuredStore, env.GC_TEST_TOKEN).request(path, { method, headers, body });
          return Response.json({ status: response.status, etag: response.headers.get("ETag"), body: await response.text(), queries, io });
        }
        if (action === "/expire-cost") {
          try { return Response.json({ status: 200, result: await gcExpirePrivate(measured, measuredStore, input.client, input.jobId, input.timestamp), queries, io }); }
          catch (error) {
            if (error instanceof SyncError) return Response.json({ status: error.status, error: error.code, queries, io });
            throw error;
          }
        }
        if (action === "/apply-cost") return Response.json({ result: await apply(measured, input.client, input.cursor, input.operation), queries });
        if (action === "/register-cost") return Response.json({ result: await registerPublic(measured, input.client, input as unknown as Record<string,unknown>), queries });
        return Response.json({ feed: await gcFeed(measured, input.client, input.timestamp, (input as unknown as { etag?: string }).etag), queries });
      }
      if (action === "/public-reserve") return Response.json(await reservePublic(db,input.client,input as unknown as Record<string,unknown>));
      if (action === "/public-commit") return Response.json(await commitPublic(db,input.client,input as unknown as Record<string,unknown>));
      if (action === "/public-backup") {
        const encoded=(input as unknown as {encoded:string}).encoded;
        return Response.json(await backupPublic(db,store,input.client,input.jobId,new Response(Uint8Array.from(atob(encoded),value=>value.charCodeAt(0))).body!));
      }
      if (action === "/public-complete") return Response.json(await completePublic(db,input.client,input as unknown as Record<string,unknown>));
      if (action === "/public-read") return Response.json(Array.from(await publicBackup(db,store,input.client,input.jobId)));
      if (action === "/public-restored") return Response.json(await restoredPublic(db,input.client,input as unknown as Record<string,unknown>));
      if (action === "/public-expire") return Response.json(await expirePublic(db,store,input.client,input.jobId));
      if (action === "/feed") return Response.json(await gcFeed(db, input.client, input.timestamp));
      if (action === "/checkpoint") return Response.json(await gcCheckpoint(db, input.client, input as unknown as Record<string, unknown>));
      if (action === "/begin") return Response.json(await gcBeginDelete(db, input.client, input.copyId, input.roundId, input.timestamp));
      if (action === "/run") return Response.json(await gcRunPrivateJob(db, store, input.client, input.jobId, input.timestamp));
      if (action === "/restore") return Response.json(await gcRestorePrivate(db, store, input.client, input.hash));
      if (action === "/expire") return Response.json(await gcExpirePrivate(db, store, input.client, input.jobId, input.timestamp));
      if (action === "/location") return Response.json(await privateLocation(db, input.hash));
      return new Response(null, { status: 404 });
    } catch (error) {
      if (error instanceof SyncError) return Response.json({ error: error.code }, { status: error.status });
      throw error;
    }
  },
};
