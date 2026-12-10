import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,realpathSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {test} from 'node:test';
import {serve} from '@hono/node-server';
import {ArkStore} from '../src/ark/store.js';
import {unknownHistory} from '../src/ark/contracts.js';
import {startSharedQuery} from './storage-shared-query-client.js';

test('open-loop Poisson query mode runs concurrently with isolated per-query observation and records skipped_overload',async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'p003-t5-open-query-')));
 const secret='c'.repeat(64),now=Date.now();
 const devices=4;
 const ids=Array.from({length:devices},(_,i)=>({sn:'BJP003999999'+String(i+1).padStart(8,'0'),account_id:'t5-synthetic-'+i,epoch:1}));
 writeFileSync(join(root,'config.json'),JSON.stringify({synthetic:true,continuous_ark:true,devices,receiver_pid:process.pid}));
 const ark=new ArkStore(join(root,'ark.db'));
 const sample=JSON.parse(readFileSync(new URL('../../../docs/ark-brain-20261031/snapshot-v1.example.json',import.meta.url),'utf8'));
 for(const [i,id] of ids.entries()){
  ark.authorize(id,now-1000);
  ark.accept(id,{...sample,snapshot_id:'open-snap-'+i,boot_id:'open-boot',boot_started_at_ms:now-2000,captured_at_ms:now,sequence:1,logical_day:'2026-12-10',source_mode:'normal',wallets:{family_coin:10+i,stardust:null},inventory:{'M-CARD-001':i%4}},now);
 }
 ark.close();

 let receiverDelayMs=0;
 let receiverHits=0;
 const receiver=serve({
  hostname:'127.0.0.1',
  port:0,
  fetch:async req=>{
   const url=new URL(req.url);
   if(url.pathname==='/ready')return Response.json({ready:true});
   receiverHits++;
   const started=performance.now();
   if(receiverDelayMs>0)await new Promise(r=>setTimeout(r,receiverDelayMs));
   const res=Response.json(unknownHistory());
   res.headers.set('X-T5-Service-Ms',String(performance.now()-started));
   res.headers.set('X-T5-Receiver-Pid',String(process.pid));
   return res;
  },
 });
 if(!receiver.listening)await once(receiver,'listening');
 let service:Awaited<ReturnType<typeof startSharedQuery>>|undefined;
 try{
  const port=(receiver.address() as any).port;
  service=await startSharedQuery(root,`http://127.0.0.1:${port}`,secret);

  // Case 1: Normal fast open-loop at 20 req/s with concurrency 8 for 550ms
  const started1=await service.startOpen({name:'open-normal',ratePerSec:20,seed:17,maxConcurrency:8});
  assert.equal(started1.exit,0);
  await new Promise(r=>setTimeout(r,550));
  const stopped1=await service.stopOpen();
  assert.equal(stopped1.exit,0,JSON.stringify(stopped1.summary));
  const rows1=readFileSync(join(root,'open-normal.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
  assert.ok(rows1.length>=5,`expected >=5 open-loop samples, got ${rows1.length}`);
  const qids=new Set<string>();
  for(const row of rows1){
   assert.equal(row.mode,'open');
   assert.equal(row.skipped_overload,false);
   assert.equal(row.correct,true);
   assert.equal(row.status,200);
   assert.equal(row.body_complete,true);
   assert.equal(row.receiver_pid,process.pid);
   assert.ok(Number.isSafeInteger(row.scheduled_at_ms)&&Number.isSafeInteger(row.sent_at_ms)&&Number.isSafeInteger(row.done_at_ms));
   assert.ok(row.scheduled_to_done_ms>=0&&row.send_to_done_ms>=0);
   assert.ok(row.scheduled_to_done_ms+1e-6>=row.send_to_done_ms,'scheduled_to_done_ms must be >= send_to_done_ms');
   assert.equal(row.ms,row.scheduled_to_done_ms);
   assert.ok(!qids.has(row.query_id),'duplicate query_id indicates observation cross-talk');
   qids.add(row.query_id);
  }
  assert.ok(receiverHits>=rows1.length);

  // Case 2: Intentional overload (receiver slow 90ms, rate 80 req/s, maxConcurrency=2) -> must record skipped_overload without dropping
  receiverDelayMs=90;
  await service.startOpen({name:'open-overload',ratePerSec:80,seed:99,maxConcurrency:2});
  await new Promise(r=>setTimeout(r,400));
  const stopped2=await service.stopOpen();
  const rows2=readFileSync(join(root,'open-overload.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
  const skipped=rows2.filter(r=>r.skipped_overload===true);
  const completed=rows2.filter(r=>r.skipped_overload===false);
  assert.ok(skipped.length>0,`expected skipped_overload > 0 under overload, got 0 out of ${rows2.length}`);
  assert.ok(completed.length>0,'some queries should still complete');
  assert.equal(stopped2.summary.skipped_overload,skipped.length);
  assert.equal(stopped2.summary.samples,completed.length);
  assert.equal(stopped2.summary.total_scheduled,rows2.length);
  assert.equal(stopped2.exit,1,'overload must yield non-zero exit');
  for(const s of skipped){
   assert.equal(s.sent_at_ms,null);
   assert.equal(s.ms,null);
   assert.ok(Number.isSafeInteger(s.scheduled_at_ms));
  }
 }finally{
  await service?.stop();
  if('closeAllConnections' in receiver)receiver.closeAllConnections();
  await new Promise<void>(r=>receiver.close(()=>r()));
  rmSync(root,{recursive:true,force:true});
 }
});
