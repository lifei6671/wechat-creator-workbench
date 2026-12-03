import {test} from 'node:test';
import assert from 'node:assert/strict';
import {localPlanner} from './reference-client.mjs';
const day=86400000,now=Date.now(),hash=i=>i.toString(16).padStart(64,'0');
const entity=(type,id,payload,deleted_at=null)=>({entity_type:type,entity_id:id,revision:1,payload_json:JSON.stringify(payload),deleted_at,updated_at:0});
function fixture(t,age=40){
 const rows=[entity('asset','source',{sha256:hash(100),sourceKey:null})];
 for(let i=0;i<8;i++){rows.push(entity('asset','output-'+i,{sha256:hash(i),sourceKey:'image-render:render-'+i}));rows.push(entity('image_render','render-'+i,{projectId:'project',outputAssetId:'output-'+i,assetIds:['source'],createdAt:now-age*day+i}));}
 const local=localPlanner(rows);t.after(()=>local.close());local.prepare('UPDATE sync_plan_graph_state SET evaluated_at=?').run(now);return local;
}
const live=local=>new Set(local.prepare('SELECT sha256 FROM sync_plan_live_hashes').all().map(x=>x.sha256));
const origins=(local,h)=>new Set(local.prepare('SELECT origin_copy_id FROM sync_plan_recovery_hashes WHERE sha256=?').all(h).map(x=>x.origin_copy_id));
function copy(local,id,h,state='waiting',backend='private'){
 local.prepare('INSERT INTO sync_plan_copies VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,backend,'scope',id+'-key',id+'-gen',h,h,100,1,state,0,0,'epoch');
}
function backup(local,id,copyId,expires=now+day){
 local.prepare("INSERT INTO sync_plan_jobs(id,copy_id,generation,round_id,executor,state,backup_verified,created_at,expires_at) VALUES(?,?,?,'round','device','retired',1,0,?)").run(id,copyId,copyId+'-gen',expires);
}
test('client retention keeps five latest outputs and ages recent history without cloud writes',t=>{
 const l=fixture(t,29);assert.equal(live(l).size,9);l.prepare('UPDATE sync_plan_graph_state SET evaluated_at=?').run(now+2*day);
 assert.deepEqual([...live(l)].sort(),[hash(100),...Array.from({length:5},(_,i)=>hash(i+3))].sort());
});
test('tombstoned articles and projects retain their undo references',t=>{
 const l=fixture(t);l.prepare('INSERT INTO sync_plan_entities VALUES(?,?,?,?,?,0)').run('entry','deleted',1,JSON.stringify({assetIds:['output-0'],coverAssetId:'output-1'}),now);
 l.prepare('INSERT INTO sync_plan_entities VALUES(?,?,?,?,?,0)').run('image_project','deleted-project',1,JSON.stringify({baseAssetId:'output-2',assetIds:[]}),now);
 for(const i of [0,1,2])assert.ok(live(l).has(hash(i)));
});
test('same-hash original aliases retain transitive render inputs and cycles terminate',t=>{
 const l=fixture(t);l.prepare("UPDATE sync_plan_entities SET payload_json=json_set(payload_json,'$.assetIds',json(?)) WHERE entity_type='image_render' AND entity_id=?").run('["output-1"]','render-0');
 l.prepare("UPDATE sync_plan_entities SET payload_json=json_set(payload_json,'$.assetIds',json(?)) WHERE entity_type='image_render' AND entity_id=?").run('["output-0"]','render-1');
 assert.ok(!live(l).has(hash(0)));l.prepare('INSERT INTO sync_plan_entities VALUES(?,?,1,?,NULL,0)').run('asset','alias',JSON.stringify({sha256:hash(0),sourceKey:null}));
 assert.ok(live(l).has(hash(0)));assert.ok(live(l).has(hash(1)));
 l.prepare("DELETE FROM sync_plan_entities WHERE entity_id='alias'").run();assert.ok(!live(l).has(hash(0)));
});
test('published pins retain delivered outputs and all recursive inputs after article edits',t=>{
 const l=fixture(t);l.prepare("UPDATE sync_plan_entities SET payload_json=json_set(payload_json,'$.assetIds',json_array('output-0')) WHERE entity_type='image_render' AND entity_id='render-1'").run();
 l.prepare("INSERT INTO sync_plan_protections VALUES(?,'published','article',0)").run(hash(1));
 assert.ok(live(l).has(hash(1)));assert.ok(live(l).has(hash(0)));
});
test('own recovery is not a reason to retain itself, while another snapshot protects its inputs',t=>{
 const l=fixture(t);copy(l,'child',hash(0),'retired');backup(l,'child-job','child');
 assert.ok(!live(l).has(hash(0)));assert.deepEqual([...origins(l,hash(0))],['child']);
 l.prepare("UPDATE sync_plan_entities SET payload_json=json_set(payload_json,'$.assetIds',json_array('output-0')) WHERE entity_type='image_render' AND entity_id='render-1'").run();
 copy(l,'parent',hash(1),'waiting');assert.ok(origins(l,hash(0)).has('parent'));
 l.prepare("UPDATE sync_plan_copies SET state='expired' WHERE id='parent'").run();assert.deepEqual([...origins(l,hash(0))],['child']);
 l.prepare('UPDATE sync_plan_graph_state SET evaluated_at=?').run(now+2*day);assert.equal(origins(l,hash(0)).size,0);
});
test('a pending public encoding retains the separate raw private backup',t=>{
 const l=fixture(t);copy(l,'private',hash(0),'retired');backup(l,'private-job','private');copy(l,'public',hash(0),'uploading','s3');
 assert.ok(origins(l,hash(0)).has('public'));assert.ok(live(l).has(hash(0)));
 l.prepare("UPDATE sync_plan_copies SET state='expired' WHERE id='public'").run();assert.deepEqual([...origins(l,hash(0))],['private']);
});
test('an output without matching immutable render provenance stays an original',t=>{
 const l=fixture(t);l.prepare("UPDATE sync_plan_entities SET payload_json=json_set(payload_json,'$.sourceKey','image-render:other') WHERE entity_type='asset' AND entity_id='output-0'").run();
 assert.ok(live(l).has(hash(0)));assert.ok(!l.prepare('SELECT 1 FROM sync_plan_render_assets WHERE asset_id=?').get('output-0'));
});
