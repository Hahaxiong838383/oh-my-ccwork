/** Synthetic records and isolated SQLite only; never upload these fixtures. */
import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {RecordsStore} from '../src/ark/records-store.js';
import {LegacyRecordSchema} from '../src/ark/records-legacy.js';

function fixture(t:TestContext){
 const root=mkdtempSync(join(tmpdir(),'ark-multi-scope-'));
 const devicesPath=join(root,'devices.db'),arkPath=join(root,'ark.db');
 const devices=new DatabaseSync(devicesPath),ark=new DatabaseSync(arkPath);
 devices.exec(`CREATE TABLE device_registry(sn TEXT PRIMARY KEY,public_id TEXT,account_id TEXT,parent_account_id TEXT,status TEXT,binding_policy TEXT,binding_version INTEGER);
 CREATE TABLE device_binding_state(sn TEXT PRIMARY KEY,binding_policy TEXT,binding_version INTEGER);
 CREATE TABLE device_credential_revocation(sn TEXT PRIMARY KEY,not_before_sec INTEGER);
 CREATE TABLE ark_device_epoch(sn TEXT PRIMARY KEY,epoch INTEGER);`);
 ark.exec(`CREATE TABLE ark_settings(id INTEGER PRIMARY KEY,enabled INTEGER);INSERT INTO ark_settings VALUES(1,1);
 CREATE TABLE ark_grant(sn TEXT PRIMARY KEY,account_id TEXT,epoch INTEGER,grant_id TEXT,not_before_ms INTEGER);`);
 const scopes=[1,2].map(n=>({sn:`BJP0032606010000999${n}`,public_id:`dev_test_${n}`,account_id:`device-${n}`,parent_account_id:`parent-${n}`,
  binding_version:1,epoch:2,grant_id:`00000000-0000-4000-8000-00000000000${n}`,save_ids:'*' as '*'|string[]}));
 for(const s of scopes){
  devices.prepare('INSERT INTO device_registry VALUES(?,?,?,?,?,?,?)').run(s.sn,s.public_id,s.account_id,s.parent_account_id,'active','ble-key-v1',1);
  devices.prepare('INSERT INTO device_binding_state VALUES(?,?,?)').run(s.sn,'ble-key-v1',1);
  devices.prepare('INSERT INTO ark_device_epoch VALUES(?,?)').run(s.sn,2);
  ark.prepare('INSERT INTO ark_grant VALUES(?,?,?,?,?)').run(s.sn,s.account_id,2,s.grant_id,Date.now());
 }
 const env={ARK_RECORDS_LEGACY_SCOPE_JSON:process.env.ARK_RECORDS_LEGACY_SCOPE_JSON,ARK_RECORDS_MIN_FREE_BYTES:process.env.ARK_RECORDS_MIN_FREE_BYTES};
 process.env.ARK_RECORDS_MIN_FREE_BYTES='1';
 const store=new RecordsStore({arkPath,devicesPath,allowed:sn=>scopes.some(s=>s.sn===sn),
  validAccount:id=>scopes.some(s=>s.account_id===id),validParentAccount:id=>scopes.some(s=>s.parent_account_id===id),secret:()=> 'synthetic-scope-test'});
 t.after(()=>{store.close();devices.close();ark.close();rmSync(root,{recursive:true,force:true});
  for(const [key,value] of Object.entries(env)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
 const credential=(n:number,version=1)=>({sn:scopes[n].sn,iat:Math.floor(Date.now()/1000)-1,exp:Math.floor(Date.now()/1000)+3600,bindingVersion:version});
 const configure=(value:unknown)=>{process.env.ARK_RECORDS_LEGACY_SCOPE_JSON=JSON.stringify(value);};
 const record=(coins:number)=>LegacyRecordSchema.parse({record_id:'same-save:1',save_id:'same-save',sequence:1,occurred_at_ms:Date.now()-86400000,
  logical_day:null,source_mode:'normal',record_kind:'baseline',config_revision:'synthetic',active_ecotank_id:null,
  data:{wallet:{'C-FAMILY-001':coins},inventory:[],history_complete_before_baseline:false}});
 const envelope={save_id:'same-save',coverage_from_ms:Date.now()-86400000,dropped_records:0};
 const upload=(n:number,coins:number)=>store.acceptLegacy(credential(n),store.preflightLegacy(credential(n),'same-save'),envelope,record(coins));
 const page=(n:number)=>store.page(scopes[n].public_id,scopes[n].parent_account_id,{limit:20});
 return {store,devices,ark,scopes,credential,configure,record,envelope,upload,page};
}

test('multiple explicit scopes accept identical save/record IDs for separate owners without crossing reads',t=>{
 const f=fixture(t);f.configure(f.scopes);
 assert.equal(f.upload(0,7),'accepted');assert.equal(f.upload(1,19),'accepted');
 assert.equal((f.page(0).items[0] as any).baseline.wallets.family_coin,7);
 assert.equal((f.page(1).items[0] as any).baseline.wallets.family_coin,19);
 assert.throws(()=>f.store.page(f.scopes[0].public_id,f.scopes[1].parent_account_id,{limit:20}),/not_found/);
 assert.equal(f.store.db.prepare('SELECT count(*) n FROM ark_record_legacy').get()!.n,2);
});

test('expanding an old single scope preserves its stored history, cursor and duplicate ACK',t=>{
 const f=fixture(t);f.configure(f.scopes[0]);
 const record=f.record(7),credential=f.credential(0),key=f.store.preflightLegacy(credential,'same-save');
 assert.equal(f.store.acceptLegacy(credential,key,f.envelope,record),'accepted');
 const newer={...record,record_id:'same-save:2',sequence:2,occurred_at_ms:record.occurred_at_ms+1};
 assert.equal(f.store.acceptLegacy(credential,key,f.envelope,newer),'accepted');
 const before=f.page(0);
 const first=f.store.page(f.scopes[0].public_id,f.scopes[0].parent_account_id,{limit:1});
 assert.equal(first.has_more,true);assert.ok(first.next_cursor);
 f.configure([f.scopes[1],f.scopes[0]]);
 assert.equal(f.store.preflightLegacy(credential,'same-save'),key);
 assert.equal(f.store.acceptLegacy(credential,key,f.envelope,record),'duplicate');
 assert.deepEqual(f.page(0),before);
 const next=f.store.page(f.scopes[0].public_id,f.scopes[0].parent_account_id,{limit:1,cursor:first.next_cursor!});
 assert.deepEqual(next.items.map(r=>r.record_id),['same-save:1']);
 assert.equal(f.store.legacyUploadEnabled(f.scopes[1].sn),true);
});

test('a scope array never enables a missing device or another device save allowlist',t=>{
 const f=fixture(t);f.configure([{...f.scopes[0],save_ids:['first-save']},{...f.scopes[1],save_ids:['same-save']}]);
 assert.throws(()=>f.store.preflightLegacy(f.credential(0),'same-save'),/legacy_scope_not_authorized/);
 assert.equal(f.upload(1,19),'accepted');
 f.configure([f.scopes[0]]);
 assert.equal(f.store.legacyUploadEnabled(f.scopes[1].sn),false);
 assert.throws(()=>f.store.preflightLegacy(f.credential(1),'same-save'),/legacy_scope_not_authorized/);
 assert.deepEqual(f.page(1).items,[]);
});

test('duplicate SN scopes and malformed entries fail closed instead of choosing the first match',t=>{
 const f=fixture(t);
 for(const bad of [[f.scopes[0],f.scopes[0]],[f.scopes[0],{...f.scopes[0],save_ids:['other']}],[f.scopes[0],{...f.scopes[1],grant_id:'invalid'}]]){
  f.configure(bad);assert.throws(()=>f.store.preflightLegacy(f.credential(0),'same-save'),/records_configuration_invalid/);
 }
 assert.equal(f.store.db.prepare('SELECT count(*) n FROM ark_record_legacy').get()!.n,0);
});

test('binding or grant changes invalidate only that device authorization and hide old history',t=>{
 const f=fixture(t);f.configure(f.scopes);f.upload(0,7);f.upload(1,19);
 f.devices.prepare('UPDATE device_registry SET binding_version=2 WHERE sn=?').run(f.scopes[0].sn);
 f.devices.prepare('UPDATE device_binding_state SET binding_version=2 WHERE sn=?').run(f.scopes[0].sn);
 assert.throws(()=>f.store.preflightLegacy(f.credential(0),'same-save'),/invalid_device_credential/);
 assert.throws(()=>f.store.preflightLegacy(f.credential(0,2),'same-save'),/legacy_scope_not_authorized/);
 assert.deepEqual(f.page(0).items,[]);assert.equal(f.page(1).items.length,1);
 f.ark.prepare('UPDATE ark_grant SET grant_id=? WHERE sn=?').run('00000000-0000-4000-8000-000000000003',f.scopes[1].sn);
 assert.equal(f.store.legacyUploadEnabled(f.scopes[1].sn),false);assert.deepEqual(f.page(1).items,[]);
});

test('old legacy backlog remains an explicitly imported baseline, never invented reward income',t=>{
 const f=fixture(t);f.configure(f.scopes);assert.equal(f.upload(1,19),'accepted');
 const row=f.page(1).items[0] as any;
 assert.equal(row.origin_verified,false);assert.deepEqual(row.resource_changes,[]);assert.deepEqual(row.item_changes,[]);
 const d=f.store.dashboard(f.scopes[1].public_id,f.scopes[1].parent_account_id);
 assert.equal(d.yesterday_income.available,false);assert.equal(d.yesterday_income.family_coin,null);
});

test('legacy credentials without a binding version remain confined to their explicit version-zero scope',t=>{
 const f=fixture(t),scope={...f.scopes[0],binding_version:0};f.configure([scope,f.scopes[1]]);
 f.devices.prepare("UPDATE device_registry SET binding_policy='legacy',binding_version=0 WHERE sn=?").run(scope.sn);
 f.devices.prepare("UPDATE device_binding_state SET binding_policy='legacy',binding_version=0 WHERE sn=?").run(scope.sn);
 const {bindingVersion,...credential}=f.credential(0);
 const key=f.store.preflightLegacy(credential,'same-save');
 assert.equal(f.store.acceptLegacy(credential,key,f.envelope,f.record(7)),'accepted');
 assert.equal(f.page(0).items.length,1);
 f.devices.prepare('UPDATE device_registry SET parent_account_id=? WHERE sn=?').run(f.scopes[1].parent_account_id,scope.sn);
 assert.throws(()=>f.store.preflightLegacy(credential,'same-save'),/legacy_scope_not_authorized/);
 assert.deepEqual(f.store.page(scope.public_id,f.scopes[1].parent_account_id,{limit:20}).items,[]);
});
