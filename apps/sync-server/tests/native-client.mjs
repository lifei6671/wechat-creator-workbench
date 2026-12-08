import {restoredPublic as legacyRestoredPublic} from "./legacy-public-restored.mjs";
import {authenticate} from "../dist/auth.js";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp } from "../dist/app.js";
import { openSqlite } from "../dist/adapters/sqlite.js";
import { localFiles } from "../dist/adapters/local-files.js";

const cases = [
  "rejected_public_registration_does_not_block_unrelated_article_sync",
  "r2_upload_ignores_sync_outage_and_registers_safely_after_reopen",
  "sync_reuses_one_gc_feed_and_defers_changed_or_stale_rounds",
  "url_change_between_aliases_preserves_pending_sync",
  "managed_s3_remote_retirement_converges_before_another_device_exports",
  "automatic_private_cleanup_between_devices_restores_an_offline_pending_reference",
  "managed_s3_cleanup_restores_an_inflight_generation_before_external_delivery",
  "image_canvas_projects_renders_and_private_inputs_between_workspaces",
  "multilevel_dependencies_resume_only_after_all_assets_are_repaired",
  "failed_legacy_baseline_refetches_after_versioned_admin_repair",
  "claim_join_and_reconnect_using_real_service",
  "articles_and_private_images_between_workspaces",
  "canvases_between_workspaces",
  "analytics_between_workspaces_after_sync_outage",
  "first_join_merges_two_populated_workspaces",
  "blob_group_receipt_survives_response_loss_and_device_reregistration",
  "recover_only_device_into_fresh_workspace",
  "reinstall_with_same_connection_key_restores_and_continues_two_way_sync",
  "initialization_resumes_after_original_repair_and_keeps_other_devices_waiting",
];
const selected = process.argv[2] ? [process.argv[2]] : cases;
if (selected.some(name => !cases.includes(name))) throw new Error("Unknown native acceptance case");
for (const testName of selected) {
  console.log("Native acceptance: " + testName);
  // A fresh service and keyring identities are exclusive to this native acceptance run.
  const directory = await mkdtemp(join(tmpdir(), "wechat-native-sync-"));
  const setup = randomBytes(32).toString("hex");
  const db = openSqlite(join(directory, "sync.db"));
  const app = createApp(db, await localFiles(join(directory, "blobs")), setup);
  const objects=new Map();
  const gcRequests = [];
  const gcTrace = [];
  let failGcStatus = null, legacyGcFeed = false;
  const uploadStats = { syncRequests: 0, puts: 0, deletes: 0 };
  const registrationAttempts = {};
  let legacyRestoreMode=false, loseLegacyReceipt=false;
  let uploadSyncOffline = 0, uploadLegacyServer = false;
  let pauseRegistrationHash = null, registrationWaiting = false, releaseRegistration;
  let staleCheckpoint = false;
  let analyticsFailure = 0;
  let pauseDelete=false,deleteWaiting=false,releaseDelete,headFailures=0;
  const fetch = async request => {
    const path=new URL(request.url).pathname;
    if (testName === "analytics_between_workspaces_after_sync_outage") {
      if (path === "/__test/analytics-outage") {
        analyticsFailure = Number(new URL(request.url).searchParams.get("status"));
        return new Response(null, { status: 204 });
      }
      if (analyticsFailure && path.startsWith("/v1/")) {
        return Response.json({ error: "test_outage" }, { status: analyticsFailure });
      }
    }
    if(path==='/__test/legacy-public-restoration') {
      legacyRestoreMode=true;loseLegacyReceipt=true;const {jobId}=await request.json();
      await db.batch([["UPDATE image_gc_jobs SET state='retired' WHERE id=?",jobId]]);return new Response(null,{status:204});
    }
    if(path==='/__test/current-public-restoration'){legacyRestoreMode=false;return new Response(null,{status:204});}
    if(legacyRestoreMode&&path.startsWith('/v1/')) {
      if(path==='/v1/meta'){const response=await app.fetch(request);const body=await response.json();delete body.clientPlanning;return Response.json(body);}
      if(path==='/v1/sync/image-gc/public/restored') {
        try {
          const auth=await authenticate(db,request.headers.get('Authorization'));
          const input=await request.json();const client={deviceId:auth.id,tokenHash:auth.tokenHash,instanceId:request.headers.get('X-Sync-Instance'),epoch:request.headers.get('X-Sync-Epoch')};
          const result=await legacyRestoredPublic(db,client,input);
          if(loseLegacyReceipt){loseLegacyReceipt=false;return Response.json({error:'internal_error'},{status:503});}
          return Response.json(result);
        }catch(error){return Response.json({error:error.code??'internal_error'},{status:error.status??500});}
      }
      request=new Request(request);request.headers.set('X-Sync-Planning','1');
    }
    if (testName === "rejected_public_registration_does_not_block_unrelated_article_sync") {
      if (path === "/__test/registration-state") {
        const [articles] = await db.batch([["SELECT entity_id,payload_json FROM sync_entities WHERE entity_type='entry'"]]);
        return Response.json({ attempts: registrationAttempts, articles });
      }
      if (path === "/v1/sync/image-gc/public/register") {
        const input = await request.clone().json(), { copyId } = input;
        registrationAttempts[copyId] = (registrationAttempts[copyId] ?? 0) + 1;
        if (copyId === "00-rejected" && registrationAttempts[copyId] === 1) {
          const seeded = await app.fetch(new Request(request.clone(), { body: JSON.stringify({ ...input, publicUrl: input.publicUrl + "?previous-location" }) }));
          if (!seeded.ok) throw new Error("Could not seed the conflicting registration");
        }
      }
    }
    if (["r2_upload_ignores_sync_outage_and_registers_safely_after_reopen","managed_s3_remote_retirement_converges_before_another_device_exports"].includes(testName)) {
      if (path === "/__test/upload-offline") { uploadSyncOffline = Number(new URL(request.url).searchParams.get("status")??500); uploadStats.syncRequests = 0; return new Response(null, { status: 204 }); }
      if (path === "/__test/upload-online") { uploadSyncOffline = false; return new Response(null, { status: 204 }); }
      if (path === "/__test/upload-legacy") { uploadLegacyServer = true; return new Response(null, { status: 204 }); }
      if (path === "/__test/upload-current") { uploadLegacyServer = false; return new Response(null, { status: 204 }); }
      if (path === "/__test/upload-pause-registration") { pauseRegistrationHash = (await request.json()).sha256; return new Response(null, { status: 204 }); }
      if (path === "/__test/upload-release-registration") { releaseRegistration?.(); return new Response(null, { status: 204 }); }
      if (path === "/__test/upload-stats") return Response.json({ ...uploadStats, objects: objects.size, registrationWaiting });
      if (path.startsWith("/v1/")) {
        uploadStats.syncRequests++;
        if (uploadSyncOffline) return Response.json({ error: "internal_error", detail: "D1 daily read limit" }, { status: uploadSyncOffline });
        if (pauseRegistrationHash && path === "/v1/sync/image-gc/public/register" && (await request.clone().json()).sha256 === pauseRegistrationHash) {
          pauseRegistrationHash = null; registrationWaiting = true;
          await new Promise(resolve => { releaseRegistration = resolve; });
          registrationWaiting = false;
        }
        if (uploadLegacyServer && path === "/v1/meta") {
          const response = await app.fetch(request); const meta = await response.json(); delete meta.imagePublicRegistration;
          return Response.json(meta, { status: response.status });
        }
      }
    }
    if (testName === "sync_reuses_one_gc_feed_and_defers_changed_or_stale_rounds") {
      if (path === "/__test/gc-requests") return Response.json(gcRequests.splice(0));
      if (path === "/__test/gc-trace") return Response.json(gcTrace.splice(0));
      if (path === "/__test/gc-fail") { failGcStatus = Number(new URL(request.url).searchParams.get("status")); return new Response(null, { status: 204 }); }
      if (path === "/__test/gc-legacy") { legacyGcFeed = true; return new Response(null, { status: 204 }); }
      if (path === "/__test/gc-stale-next-checkpoint") { await db.batch([["UPDATE image_gc_state SET revision=revision+1"]]); staleCheckpoint = true; return new Response(null, { status: 204 }); }
      if (path.startsWith("/v1/sync/image-gc")) gcRequests.push(`${request.method} ${path}`);
      if (path === "/v1/sync/image-gc/checkpoint" && staleCheckpoint) {
        staleCheckpoint = false;
        await db.batch([["UPDATE image_gc_state SET revision=revision+1"]]);
      }
    }
    if(testName==="automatic_private_cleanup_between_devices_restores_an_offline_pending_reference"&&path==="/__test/gc-due") {
      await db.batch([["UPDATE image_gc_copies SET due_at=0 WHERE state='waiting'"]]);return new Response(null,{status:204});
    }
    if(["managed_s3_cleanup_restores_an_inflight_generation_before_external_delivery","managed_s3_remote_retirement_converges_before_another_device_exports","r2_upload_ignores_sync_outage_and_registers_safely_after_reopen"].includes(testName)) {
      if(path==="/__test/gc-expiry-queue") {
        const [jobs]=await db.batch([["SELECT j.id,c.source_sha256,c.content_sha256,c.created_epoch FROM image_gc_jobs j JOIN image_gc_copies c ON c.id=j.copy_id WHERE c.backend='private' AND j.state='retired' ORDER BY j.created_at,j.id LIMIT 2"]]);
        if(jobs.length!==2) throw Error("Expected two retired private recovery jobs");
        await db.batch([["UPDATE image_gc_jobs SET expires_at=0 WHERE id IN (?,?)",jobs[0].id,jobs[1].id],
          ["INSERT INTO image_gc_copies(id,backend,scope,object_key,generation,source_sha256,content_sha256,size_bytes,managed,state,created_at,created_epoch) VALUES('pending-public','s3','test','pending-key','pending-generation',?,?,10,1,'unknown',0,?)",jobs[0].source_sha256,jobs[0].content_sha256,jobs[0].created_epoch]]);
        return Response.json(jobs.map(job=>job.id));
      }
      if(path==="/__test/gc-expiry-status") {const [jobs]=await db.batch([["SELECT id,state FROM image_gc_jobs ORDER BY created_at,id"]]);return Response.json(jobs);}
      if(path==="/__test/gc-s3-due") {await db.batch([["UPDATE image_gc_copies SET due_at=0 WHERE state='waiting'"]]);return new Response(null,{status:204});}
      if(path==="/__test/gc-s3-fail-heads") {headFailures=3;return new Response(null,{status:204});}
      if(path==="/__test/gc-s3-pause") {pauseDelete=true;return new Response(null,{status:204});}
      if(path==="/__test/gc-s3-status") return Response.json({deleteWaiting,objects:objects.size});
      if(path==="/__test/gc-s3-release") {releaseDelete?.();return new Response(null,{status:204});}
      if(path.startsWith("/gc-bucket/")) {
        const key=decodeURIComponent(path.slice("/gc-bucket/".length));
        if(request.method==="PUT") {
          uploadStats.puts++;
          const bytes=Buffer.from(await request.arrayBuffer());
          if(request.headers.get("if-none-match")==="*"&&objects.has(key)) {
            return new Response('<Error><Code>PreconditionFailed</Code></Error>',{status:412});
          }
          const headers={"Content-Length":String(bytes.length),ETag:'"'+createHash("sha256").update(bytes).digest("hex")+'"',"Content-Type":request.headers.get("content-type")??"application/octet-stream"};
          for(const [name,value] of request.headers) if(name.startsWith("x-amz-meta-")) headers[name]=value;
          objects.set(key,{bytes,headers});return new Response(null,{status:200,headers:{ETag:headers.ETag}});
        }
        if(request.method==="HEAD"&&headFailures>0){headFailures--;return new Response(null,{status:503});}
        const object=objects.get(key);
        if(!object) return new Response(request.method==="HEAD"?null:'<Error><Code>NoSuchKey</Code></Error>',{status:404});
        if(request.method==="DELETE") {
          uploadStats.deletes++;
          if(request.headers.get("if-match")!==object.headers.ETag) return new Response('<Error><Code>PreconditionFailed</Code></Error>',{status:412});
          if(pauseDelete) {pauseDelete=false;deleteWaiting=true;await new Promise(resolve=>{releaseDelete=resolve;});deleteWaiting=false;}
          objects.delete(key);return new Response(null,{status:204});
        }
        return new Response(request.method==="HEAD"?null:object.bytes,{status:200,headers:object.headers});
      }
    }
    if (testName === "failed_legacy_baseline_refetches_after_versioned_admin_repair"
        && new URL(request.url).pathname === "/__test/legacy-invalid" && request.method === "POST") {
      await db.batch([["UPDATE sync_entities SET payload_json=json_set(payload_json, '$.status', 'inbox') WHERE entity_type='entry' AND entity_id='legacy'"]]);
      return new Response(null, { status: 204 });
    }
    if (testName === "sync_reuses_one_gc_feed_and_defers_changed_or_stale_rounds") {
      const known = request.headers.get("If-None-Match");
      const knownData = request.headers.get("X-Image-Gc-Data-Tag");
      if (legacyGcFeed && path === "/v1/sync/image-gc") {
        request = new Request(request);
        request.headers.delete("If-None-Match");
        request.headers.delete("X-Image-Gc-Data-Tag");
        request.headers.delete("X-Image-Gc-Delta");
      }
      let response;
      if (failGcStatus && path === "/v1/sync/image-gc") {
        response = Response.json({ error: "internal_error" }, { status: failGcStatus });
        failGcStatus = null;
      } else response = await app.fetch(request);
      let dataUnchanged = null;
      let dataDelta = null, returnedCopies = null;
      if (path === "/v1/sync/image-gc" && response.status === 200) {
        const body = await response.clone().json();
        dataUnchanged = body.dataUnchanged ?? false;
        dataDelta = body.dataDelta ?? false;
        returnedCopies = body.copies.length;
        if (legacyGcFeed) {
          delete body.dataTag;
          delete body.expiryTag;
          delete body.dataUnchanged;
          delete body.dataDelta;
          delete body.removedCopies;
          delete body.removedJobs;
          for (const job of body.jobs) delete job.expiryCheck;
          response = Response.json(body, { headers: response.headers });
        }
      }
      if (legacyGcFeed) response.headers.delete("ETag");
      gcTrace.push({ path, method: request.method, known, knownData, dataUnchanged, dataDelta, returnedCopies, status: response.status });
      return response;
    }
    if (testName === "blob_group_receipt_survives_response_loss_and_device_reregistration" && path.startsWith("/v1/blobs/") && request.method === "PUT") {
      if (request.headers.get("X-Image-Version-Gc") === "1") throw new Error("Native body upload incorrectly requested managed image storage");
      const response = await app.fetch(request);
      const [[copies]] = await db.batch([["SELECT count(*) AS n FROM image_gc_copies WHERE source_sha256=?", path.split("/").at(-1)]]);
      if (copies.n !== 0) throw new Error("Native body upload created an image copy");
      return response;
    }
    return app.fetch(request);
  };
  const server = serve({ fetch, hostname: "127.0.0.1", port: 0 });
  try {
    if (!server.listening) await once(server, "listening");
    const child = spawn("cargo", ["test", "--manifest-path", "src-tauri/Cargo.toml", "--locked",
      testName, "--", "--ignored", "--nocapture"], {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      env: { ...process.env, WCB_SYNC_TEST_URL: `http://127.0.0.1:${server.address().port}/`, WCB_SYNC_TEST_SETUP: setup },
      stdio: ["ignore", "inherit", "inherit"],
    });
    const [code] = await once(child, "exit");
    if (code !== 0) process.exitCode = code ?? 1;
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}
