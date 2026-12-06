import {imageSceneHash} from "./reference-image-canvas.mjs";
// Test-side client: business rules execute in a separate local SQLite database.
// The production coordinator receives only the resulting opaque mutations/declarations.
import Sqlite from "better-sqlite3";
import {readFileSync} from "node:fs";
import {apply as serverApply,checkPush} from "../dist/sync.js";
import {identity} from "../dist/storage.js";
import {operation as clientOperation} from "./reference-client-payload.mjs";
import {operation as envelope} from "../dist/protocol.js";
import {coordination} from "../dist/client-planning.js";
const schema=readFileSync(new URL("../../../src-tauri/migrations/0042_client_sync_planning.sql",import.meta.url),"utf8").split("INSERT INTO sync_plan_graph_state")[0];
export function localPlanner(entities,blobs=[],copies=[],jobs=[],heads=[],pins=[],imports=[]) {
 const local=new Sqlite(":memory:");local.exec(schema);
 const migration=readFileSync(new URL("../../../src-tauri/migrations/0042_client_sync_planning.sql",import.meta.url),"utf8");
 for(const sql of migration.match(/CREATE INDEX sync_plan_(?:asset_hash|category_name|render_output|copy_hash)[^;]+;/g))local.exec(sql);
local.prepare("INSERT INTO sync_plan_graph_state(id,evaluated_at) VALUES(1,?)").run(Date.now());
 for(const [table,rows] of [["sync_plan_entities",entities],["sync_plan_blobs",blobs],["sync_plan_copies",copies],["sync_plan_jobs",jobs],["sync_plan_heads",heads],["sync_plan_protections",pins],["sync_plan_imports",imports]]) for(const row of rows) {
   const keys=Object.keys(row);local.prepare(`${table==='sync_plan_blobs'?'INSERT OR REPLACE':'INSERT'} INTO ${table}(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...Object.values(row));
 }
 return local;
}
export function planOperation(local,input) {
 const pins=new Map(),blobs=new Map();
 for(const [index,m] of input.mutations.entries()) {
   const previous=local.prepare("SELECT * FROM sync_plan_entities WHERE (entity_type,entity_id)=(?,?)").get(m.entityType,m.entityId);
   const payload=m.payload??JSON.parse(previous?.payload_json??'{}');
   const action=m.operation==='delete'&&m.entityType==='entry'&&m.payload?(previous?.deleted_at?'restore':'upsert'):m.operation;
   local.prepare("INSERT INTO sync_plan_pending VALUES(?,?,?,?,?,?,?,?)").run(m.entityType,m.entityId,m.baseRevision,(previous?.revision??0)+1,action,JSON.stringify(payload),m.operation==='delete'?Date.now():null,index);
   if(m.entityType==='asset'&&payload.sha256&&!local.prepare('SELECT 1 FROM sync_plan_imports WHERE asset_id=? AND sha256=?').get(m.entityId,payload.sha256))blobs.set(payload.sha256,payload.bytes??0);
   if(payload.contentBlobHash)blobs.set(payload.contentBlobHash,payload.contentBlobSize);
   if(m.entityType==='entry')for(const p of [JSON.parse(previous?.payload_json??'{}'),payload].filter(p=>p.status==='published')) {
     for(const id of new Set([...(p.assetIds??[]),p.coverAssetId].filter(Boolean))) {
       const asset=input.mutations.find(m=>m.entityType==='asset'&&m.entityId===id)?.payload??JSON.parse(local.prepare("SELECT payload_json FROM sync_plan_entities WHERE entity_type='asset' AND entity_id=?").get(id)?.payload_json??'{}');
       if(asset.sha256)pins.set(`${asset.sha256}:${m.entityId}`,{sha256:asset.sha256,reason:'published',owner:m.entityId});
     }
   }
 }
 const {reason}=local.prepare("SELECT COALESCE(CASE WHEN image_reason='image_asset_immutable' THEN image_reason END,gc_reason,reason,dependency_reason,canvas_reason,image_reason) AS reason FROM sync_plan_validation CROSS JOIN sync_plan_article_dependencies CROSS JOIN sync_plan_canvas_dependencies CROSS JOIN sync_plan_image_dependencies CROSS JOIN sync_plan_image_gc_dependencies").get();
 const versions=input.mutations.map(m=>({entityType:m.entityType,entityId:m.entityId,remoteRevision:local.prepare('SELECT revision FROM sync_plan_entities WHERE (entity_type,entity_id)=(?,?)').get(m.entityType,m.entityId)?.revision??0}));
 if(reason==='category_name_conflict')for(const m of input.mutations.filter(m=>m.entityType==='category'&&m.operation!=='delete'))for(const e of local.prepare("SELECT entity_id,revision FROM sync_plan_entities WHERE entity_type='category' AND deleted_at IS NULL AND payload_json->>'$.parentId' IS ? AND payload_json->>'$.name'=? COLLATE NOCASE").all(m.payload.parentId??null,m.payload.name))if(!input.mutations.some(m=>m.entityType==='category'&&m.entityId===e.entity_id))versions.push({entityType:'category',entityId:e.entity_id,remoteRevision:e.revision});
 local.exec('DELETE FROM sync_plan_pending');
 return {reason,versions,declarations:input.declarations??{pins:[...pins.values()],blobs:[...blobs].map(([sha256,bytes])=>({sha256,bytes}))}};
}
const frozen=new WeakMap();
export async function apply(db,client,cursor,input) {
 const state=await identity(db);
 const clock=await coordination(db,client);
 const [receipt]=await db.batch([["SELECT 1 FROM sync_operations WHERE (epoch,device_id,operation_id)=(?,?,?)",client.epoch,client.deviceId,input.operationId]]);
 const snapshot={expectedHead:clock.head_cursor,gcRevision:clock.revision};
 let cache=frozen.get(db);if(!cache){cache=new Map();frozen.set(db,cache);}const key=client.deviceId+':'+input.operationId;
 if(!input.declarations&&cache.has(key))input.declarations=cache.get(key);
 if(receipt.length){const {gcRevision,...result}=await serverApply(db,client,cursor,input,snapshot);return result;}
 checkPush(state,client,cursor);
 const rows=await db.batch(['sync_entities','sync_blobs','image_gc_copies','image_gc_jobs','image_gc_private_heads','image_gc_protections','image_gc_imports'].map(t=>['SELECT * FROM '+t]));
 const local=localPlanner(...rows);let result;try{result=planOperation(local,input);}finally{local.close();}
 input.declarations=result.declarations;cache.set(key,input.declarations);
 if(result.reason)return {operationId:input.operationId,status:['revision_conflict','category_name_conflict','category_in_use','canvas_in_use','derived_asset_conflict','image_render_immutable'].includes(result.reason)?'conflict':'rejected',reason:result.reason,versions:result.versions};
 const {gcRevision,...receiptResult}=await serverApply(db,client,cursor,input,snapshot);return receiptResult;
}

// Runs outside the HTTP server/Worker. It is a test client, never a server fallback.
export function clientRequests(raw) {
 const seedEntities=new Map(),frozen=new Map();
 const request=async(path,method='GET',headers={},data,attempt=0)=>{
   headers={'X-Sync-Planning':'1',...headers};
   if(path!=='sync/push'||method!=='POST'||!Array.isArray(data?.operations)||data.protocolVersion!==4)return raw(path,method,headers,data);
   const who=headers.Authorization??'';
   const state=await raw('sync/state','GET',headers);
   if(state.status!==200)return raw(path,method,headers,{...data,planning:{expectedHead:0,gcRevision:0}});
   if(!Number.isSafeInteger(data.cursor))return raw(path,method,headers,{...data,planning:{expectedHead:state.body.headCursor,gcRevision:state.body.gcRevision}});
   try {for(const op of data.operations)envelope(op);}catch{return raw(path,method,headers,{...data,planning:{expectedHead:state.body.headCursor,gcRevision:state.body.gcRevision}});}
   let entities=[...seedEntities.values()];
   if(state.body.seedStatus==='ready'){
     entities=[];let after='';
     do {const page=await raw('sync/bootstrap'+after,'GET',headers);if(page.status!==200)return page;
       entities.push(...page.body.entities.map(e=>({entity_type:e.entityType,entity_id:e.entityId,revision:e.remoteRevision,payload_json:JSON.stringify(e.payload),deleted_at:e.deletedAt,updated_at:0})));
       after=page.body.nextAfter?'?afterType='+page.body.nextAfter.entityType+'&afterId='+page.body.nextAfter.entityId:'';
     }while(after);
   }
   let expectedHead=state.body.headCursor,gcRevision=state.body.gcRevision;
   const results=[];
   for(const [index,op] of data.operations.entries()) {
     const key=who+':'+op.operationId;
     // Actual replay is sent to the coordinator with its original declarations.
     if(frozen.has(key))op.declarations=frozen.get(key);
     let result;
     if(!frozen.has(key)) {
       try {clientOperation(op);}catch(error){results.push({index,status:'rejected',reason:error.code,...error.field?{field:error.field}:{}});continue;}
       let invalidScene=false;for(const m of op.mutations)if(m.entityType==='image_render'&&m.payload&&m.payload.sceneHash!==await imageSceneHash(m.payload.scene))invalidScene=true;
       if(invalidScene){results.push({index,status:'rejected',reason:'invalid_image_scene_hash'});continue;}
       const blobs=[];let invalidBody=false;
       for(const m of op.mutations)for(const [hash,size] of [[m.entityType==='asset'?m.payload?.sha256:null,m.payload?.bytes],[m.payload?.contentBlobHash,m.payload?.contentBlobSize]])if(hash){
         const response=await raw('blobs/'+hash,'HEAD',headers);
         if(response.status===200){blobs.push({sha256:hash,size_bytes:size??Number(response.headers.get('content-length'))});
           if(m.payload?.contentBlobHash===hash){const content=await raw('blobs/'+hash,'GET',headers);try{new TextDecoder('utf-8',{fatal:true}).decode(content.body);}catch{invalidBody=true;}}
         }
       }
       if(invalidBody){results.push({index,status:'rejected',reason:'invalid_content_utf8'});continue;}
       const local=localPlanner(entities,blobs);try{result=planOperation(local,op);}finally{local.close();}
       if(result.reason){results.push({index,operationId:op.operationId,status:['revision_conflict','category_name_conflict','category_in_use','canvas_in_use'].includes(result.reason)?'conflict':'rejected',reason:result.reason,versions:result.versions});continue;}
       op.declarations=result.declarations;frozen.set(key,op.declarations);
     }
     const clock=await raw('sync/state','GET',headers);
     if(clock.status!==200)return clock;
     const response=await raw(path,method,headers,{...data,planning:{expectedHead,gcRevision},operations:[op]});
     if(response.status===409&&response.body.error==='snapshot_changed'&&attempt<3){frozen.delete(key);delete op.declarations;return request(path,method,headers,data,attempt+1);}
     if(response.status===409&&response.body.error==='operation_id_reused'){results.push({index,operationId:op.operationId,status:'rejected',reason:'operation_id_reused'});continue;}
     if(response.status!==200)return response;
     const {gcRevision:nextGcRevision,...item}=response.body.results[0];results.push({...item,index});
     expectedHead=Math.max(expectedHead,item.cursor??expectedHead);gcRevision=nextGcRevision??gcRevision;
     if(item.status==='applied')for(const [i,m] of op.mutations.entries()) {
       const old=entities.find(e=>e.entity_type===m.entityType&&e.entity_id===m.entityId);
       const row={entity_type:m.entityType,entity_id:m.entityId,revision:item.versions[i].remoteRevision,payload_json:JSON.stringify(m.payload??JSON.parse(old?.payload_json??'{}')),deleted_at:m.operation==='delete'?Date.now():null,updated_at:0};
       entities=entities.filter(e=>e.entity_type!==m.entityType||e.entity_id!==m.entityId);entities.push(row);seedEntities.set(m.entityType+':'+m.entityId,row);
     }
   }
   return {status:200,body:{results},headers:new Headers(),bytes:JSON.stringify(results).length};
 };
 return request;
}
