/** Single-writer contract: RecordsStore shares ArkStore's DB handle, RO-attaches devices,
 * uses deferred read snapshots, and yields via retryArkBusy with busy_timeout=0 on writes. */
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {serve} from '@hono/node-server';
import {SignJWT} from 'jose';
import {ArkStore} from '../src/ark/store.js';
import {RecordsStore} from '../src/ark/records-store.js';
import {createRecordsDeviceRoutes} from '../src/ark/records-routes.js';
import {createArkArchiveControl} from '../src/ark/archive-control.js';

const busy=()=>Object.assign(new Error('database is locked'),{code:'ERR_SQLITE_ERROR',errcode:5});

function fixture(t:TestContext){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'ark-single-writer-')));
 const devicesPath=join(root,'devices.db'),arkPath=join(root,'ark.db'),secret='single-writer-test-secret-0123456789abcdef';
 const devices=new DatabaseSync(devicesPath);
 devices.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE device_registry(sn TEXT PRIMARY KEY,public_id TEXT,account_id TEXT,parent_account_id TEXT,status TEXT,binding_policy TEXT,binding_version INTEGER);
  CREATE TABLE device_binding_state(sn TEXT PRIMARY KEY,binding_policy TEXT,binding_version INTEGER);
  CREATE TABLE device_credential_revocation(sn TEXT PRIMARY KEY,not_before_sec INTEGER);
  CREATE TABLE ark_device_epoch(sn TEXT PRIMARY KEY,epoch INTEGER);`);
 const sn='BJP00326060100008881',publicId='dev_sw_1',accountId='device-sw-1',parentId='parent-sw-1';
 devices.prepare('INSERT INTO device_registry VALUES(?,?,?,?,?,?,?)').run(sn,publicId,accountId,parentId,'active','ble-key-v1',1);
 devices.prepare('INSERT INTO device_binding_state VALUES(?,?,?)').run(sn,'ble-key-v1',1);
 devices.prepare('INSERT INTO ark_device_epoch VALUES(?,?)').run(sn,1);
 const now=Date.now();
 const ark=new ArkStore(arkPath,undefined,()=>({enabled:true,limitBytes:1e9,reserveBytes:0,freeBytes:1e12}));
 const identity={sn,account_id:accountId,epoch:1};
 ark.authorize(identity,now-60000);
 const grant=ark.grant(identity)!;
 const env={ARK_RECORDS_MIN_FREE_BYTES:process.env.ARK_RECORDS_MIN_FREE_BYTES};
 process.env.ARK_RECORDS_MIN_FREE_BYTES='1';
 const records=new RecordsStore({arkDb:ark.db,arkPath,devicesPath,allowed:x=>x===sn,validAccount:id=>id===accountId,validParentAccount:id=>id===parentId,secret:()=>secret});
 t.after(()=>{
  records.close();
  ark.close();
  devices.close();
  rmSync(root,{recursive:true,force:true});
  if(env.ARK_RECORDS_MIN_FREE_BYTES===undefined)delete process.env.ARK_RECORDS_MIN_FREE_BYTES;
  else process.env.ARK_RECORDS_MIN_FREE_BYTES=env.ARK_RECORDS_MIN_FREE_BYTES;
 });
 const sampleSnapshot=JSON.parse(readFileSync(new URL('../../../docs/ark-brain-20261031/snapshot-v1.example.json',import.meta.url),'utf8'));
 const snapshot=(seq:number)=>({...sampleSnapshot,snapshot_id:'sw-snap-'+seq,boot_id:'sw-boot',boot_started_at_ms:now-5000,captured_at_ms:now+seq,sequence:seq,wallets:{family_coin:10+seq,stardust:null},inventory:{'M-CARD-001':1}});
 const businessRecord=(seq:number)=>({
  record_id:'rec-sw-'+seq,save_id:'save-sw-1',sequence:seq,
  origin_grant_id:grant.grant_id,origin_epoch:1,
  occurred_at_ms:now+seq,time_quality:'reported' as const,
  logical_day:new Date(now+8*3600000).toISOString().slice(0,10),
  source_mode:'normal' as const,reason:'reward_claim' as const,
  business_source_id:'src-sw-'+seq,tank_id:null,stage_id:null,
  resource_changes:[{resource_id:'family_coin' as const,delta:5,before:seq*5,after:(seq+1)*5}],
  item_changes:[],
 });
 const credential=(iatOffset=-2)=>({sn,iat:Math.floor(Date.now()/1000)+iatOffset,exp:Math.floor(Date.now()/1000)+3600,bindingVersion:1});
 return {root,arkPath,devicesPath,secret,devices,ark,records,sn,publicId,accountId,parentId,identity,grant,now,snapshot,businessRecord,credential};
}

test('RecordsStore shares ArkStore DB handle, rejects mismatched arkPath, and close does not close shared handle',t=>{
 const f=fixture(t);
 assert.strictEqual(f.records.db,f.ark.db,'RecordsStore must reuse the single ArkStore connection');
 assert.throws(()=>new RecordsStore({arkDb:f.ark.db,arkPath:join(f.root,'other.db'),devicesPath:f.devicesPath,allowed:()=>true,validAccount:()=>true,secret:()=>f.secret}),/ark_db_path_mismatch/);
 f.records.close();
 assert.equal(f.ark.tryAccept(f.identity,f.snapshot(1),f.now+1).status,'accepted');
});

test('RO-attached devices.db never blocks ArkStore or RecordsStore BEGIN IMMEDIATE when devices.db is write-locked',t=>{
 const f=fixture(t);
 f.devices.exec('BEGIN IMMEDIATE');
 try{
  assert.equal(f.ark.tryAccept(f.identity,f.snapshot(1),f.now+1).status,'accepted');
  const expected=f.records.tryPreflight(f.credential(),[{origin_grant_id:f.grant.grant_id,origin_epoch:1}]);
  assert.equal(f.records.tryAccept(f.credential(),expected,f.businessRecord(1)),'accepted');
 }finally{
  if(f.devices.isTransaction)f.devices.exec('ROLLBACK');
 }
});

test('authorizedRead uses deferred read snapshot so external Ark write lock does not block parent reads',t=>{
 const f=fixture(t);
 const expected=f.records.tryPreflight(f.credential(),[{origin_grant_id:f.grant.grant_id,origin_epoch:1}]);
 assert.equal(f.records.tryAccept(f.credential(),expected,f.businessRecord(1)),'accepted');
 const locker=new DatabaseSync(f.arkPath);
 try{
  locker.exec('BEGIN IMMEDIATE');
  const page=f.records.page(f.publicId,f.parentId,{limit:10});
  assert.equal(page.items.length,1);
  const dash=f.records.dashboard(f.publicId,f.parentId);
  assert.equal(dash.recent_activity.items.length,1);
 }finally{
  if(locker.isTransaction)locker.exec('ROLLBACK');
  locker.close();
 }
});

test('snapshot writes, record writes, and archive control interleave on the single connection without BUSY',async t=>{
 const f=fixture(t);
 const token='a'.repeat(64);
 const control=createArkArchiveControl({store:()=>f.ark,secret:()=>token,enabled:()=>true});
 const server=serve({fetch:control.fetch,hostname:'127.0.0.1',port:0});
 if(!server.listening)await once(server,'listening');
 const url='http://127.0.0.1:'+(server.address() as any).port;
 t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
 for(let i=1;i<=5;i++){
  assert.equal(f.ark.tryAccept(f.identity,f.snapshot(i),f.now+i).status,'accepted');
  const expected=f.records.tryPreflight(f.credential(),[{origin_grant_id:f.grant.grant_id,origin_epoch:1}]);
  assert.equal(f.records.tryAccept(f.credential(),expected,f.businessRecord(i)),'accepted');
 }
 const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Ark-Archive-Token':token},body:JSON.stringify({database:f.arkPath,command:{op:'claim',archive_id:'b'.repeat(32),now:f.now+100}})});
 assert.equal(r.status,200);
 assert.equal((await r.json()).result,'b'.repeat(32));
 assert.equal(Number(f.ark.db.prepare('SELECT count(*) n FROM ark_record').get()!.n),5);
 assert.equal(Number(f.ark.db.prepare('SELECT count(*) n FROM ark_archive_batch').get()!.n),1);
 // Archive control also uses busy_timeout=0 and returns 503 immediately on external lock without blocking.
 assert.equal(f.ark.tryAccept(f.identity,f.snapshot(6),f.now+6).status,'accepted');
 const locker=new DatabaseSync(f.arkPath);
 try{
  locker.exec('BEGIN IMMEDIATE');
  const t0=performance.now();
  const blocked=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','X-Ark-Archive-Token':token},body:JSON.stringify({database:f.arkPath,command:{op:'claim',archive_id:'c'.repeat(32),now:f.now+101}})});
  const elapsed=performance.now()-t0;
  assert.equal(blocked.status,503);
  assert.ok(elapsed<200,`archive control should not synchronously block: ${elapsed}ms`);
  assert.equal(f.ark.db.prepare('PRAGMA busy_timeout').get()!.timeout,15);
 }finally{
  if(locker.isTransaction)locker.exec('ROLLBACK');
  locker.close();
 }
});

test('records HTTP routes use busy_timeout=0 + retryArkBusy, recheck credentials on retry, and surface 403',async t=>{
 const f=fixture(t);
 const route=createRecordsDeviceRoutes({store:()=>f.records,secret:()=>f.secret});
 const server=serve({fetch:route.fetch,hostname:'127.0.0.1',port:0});
 if(!server.listening)await once(server,'listening');
 const base='http://127.0.0.1:'+(server.address() as any).port;
 t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));});
 const token=await new SignJWT({kind:'p003-device',binding_version:1}).setSubject(f.sn).setProtectedHeader({alg:'HS256'}).setIssuedAt(Math.floor(Date.now()/1000)-2).setExpirationTime('5m').sign(new TextEncoder().encode(f.secret));

 // 1. context retries transient BUSY with busy_timeout=0 and restores timeout
 let ctxCalls=0;
 const origCtx=f.records.context.bind(f.records);
 f.records.context=(...a)=>{ctxCalls++;assert.equal(f.ark.db.prepare('PRAGMA busy_timeout').get()!.timeout,0);if(ctxCalls===1)throw busy();return origCtx(...a);};
 const cr=await fetch(base+'/records/context',{headers:{authorization:'Bearer '+token}});
 assert.equal(cr.status,200);assert.equal(ctxCalls,2);
 assert.equal(f.ark.db.prepare('PRAGMA busy_timeout').get()!.timeout,15);

 // 2. batch retries transient BUSY on accept with busy_timeout=0, preserves single rate hit & single insert
 let acceptCalls=0;
 const origAccept=f.records.accept.bind(f.records);
 f.records.accept=(...a)=>{acceptCalls++;assert.equal(f.ark.db.prepare('PRAGMA busy_timeout').get()!.timeout,0);if(acceptCalls===1)throw busy();return origAccept(...a);};
 const br=await fetch(base+'/records:batch',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({schema_version:1,batch_id:'batch-sw-1',records:[f.businessRecord(1)]})});
 assert.equal(br.status,200);
 const bj=await br.json();
 assert.deepEqual(bj.data.accepted_record_ids,['rec-sw-1']);
 assert.equal(acceptCalls,2);
 assert.equal(f.ark.db.prepare('PRAGMA busy_timeout').get()!.timeout,15);

 // 3. grant change during retry window surfaces 403 (never swallowed into 503)
 let grantCalls=0;
 f.records.accept=(...a)=>{grantCalls++;if(grantCalls===1){f.ark.db.prepare('UPDATE ark_grant SET grant_id=? WHERE sn=?').run('00000000-0000-4000-8000-000000000099',f.sn);throw busy();}return origAccept(...a);};
 const gr=await fetch(base+'/records:batch',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({schema_version:1,batch_id:'batch-sw-grant',records:[f.businessRecord(2)]})});
 assert.equal(gr.status,403);
 assert.equal(grantCalls,2);

 // 4. credential revocation during retry window rejects with 401 before second accept
 f.ark.db.prepare('UPDATE ark_grant SET grant_id=? WHERE sn=?').run(f.grant.grant_id,f.sn);
 let revCalls=0;
 f.records.accept=(...a)=>{revCalls++;if(revCalls===1){f.devices.prepare('INSERT OR REPLACE INTO device_credential_revocation VALUES(?,?)').run(f.sn,Math.floor(Date.now()/1000)+10);throw busy();}return origAccept(...a);};
 const rr=await fetch(base+'/records:batch',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({schema_version:1,batch_id:'batch-sw-2',records:[f.businessRecord(3)]})});
 assert.equal(rr.status,401);
 assert.equal(revCalls,1);
});

test('recordsStore() singleton shares arkStore() DB handle in production wiring',async t=>{
 const root=mkdtempSync(join(tmpdir(),'ark-sw-wire-'));
 const prev={ARK_DB_PATH:process.env.ARK_DB_PATH,DEVICES_DB_PATH:process.env.DEVICES_DB_PATH,CONFIG_DB_PATH:process.env.CONFIG_DB_PATH,ACCOUNTS_DB_PATH:process.env.ACCOUNTS_DB_PATH};
 Object.assign(process.env,{ARK_DB_PATH:join(root,'ark.db'),DEVICES_DB_PATH:join(root,'devices.db'),CONFIG_DB_PATH:join(root,'config.db'),ACCOUNTS_DB_PATH:join(root,'accounts.db')});
 t.after(()=>{
  for(const [k,v] of Object.entries(prev)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
  rmSync(root,{recursive:true,force:true});
 });
 const [{arkStore},{recordsStore}]=await Promise.all([import('../src/ark/service.js'),import('../src/ark/records-service.js')]);
 assert.strictEqual(recordsStore().db,arkStore().db,'production recordsStore() must share arkStore().db');
});
