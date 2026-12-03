import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openSqlite} from '../dist/adapters/sqlite.js';
import {diagnoseEntities} from '../dist/diagnostics.js';
for(const kind of ['asset','entry'])test(`diagnostic export pages opaque ${kind} payloads without storage calls`,async t=>{
 const db=openSqlite(':memory:');t.after(()=>db.close());const payload={legacy:true,contentBlobHash:'f'.repeat(64),sha256:'f'.repeat(64)};
 await db.batch(Array.from({length:101},(_,i)=>['INSERT INTO sync_entities VALUES(?,?,7,?,NULL,1)',kind,'record-'+String(i).padStart(3,'0'),JSON.stringify(payload)]));
 const before=await db.batch([['SELECT * FROM sync_entities'],['SELECT * FROM sync_identity'],['SELECT * FROM sync_operations']]);
 const store={async head(){throw Error('storage must not be contacted');},async get(){throw Error('storage must not be contacted');}};
 const page=await diagnoseEntities(db,store,'','');assert.equal(page.validationRequired,true);assert.equal(page.entities.length,100);
 assert.deepEqual(page.entities[0],{entityType:kind,entityId:'record-000',remoteRevision:7,deletedAt:null,payload});
 assert.deepEqual(page.nextAfter,{entityType:kind,entityId:'record-099'});
 const last=await diagnoseEntities(db,store,kind,'record-099');assert.equal(last.entities.length,1);assert.equal(last.nextAfter,null);
 assert.deepEqual(await db.batch([['SELECT * FROM sync_entities'],['SELECT * FROM sync_identity'],['SELECT * FROM sync_operations']]),before);
});

test('diagnostic pages cap payload bytes and preserve the continuation key',async t=>{
 const db=openSqlite(':memory:');t.after(()=>db.close());const payload=JSON.stringify({scene:'中'.repeat(150000)});
 await db.batch(Array.from({length:12},(_,i)=>["INSERT INTO sync_entities VALUES('image_project',?,1,?,NULL,0)",String(i).padStart(3,'0'),payload]));
 let after='',seen=[];do{const p=await diagnoseEntities(db,{},after?'image_project':'',after);assert.ok(Buffer.byteLength(JSON.stringify(p))<=2*1024*1024);seen.push(...p.entities.map(e=>e.entityId));after=p.nextAfter?.entityId??'';}while(after);
 assert.equal(new Set(seen).size,12);
});
