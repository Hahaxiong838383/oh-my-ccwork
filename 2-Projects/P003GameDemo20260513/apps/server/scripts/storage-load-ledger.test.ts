import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AnalyticsStore} from '../src/analytics/store.js';
import {validateAnalyticsBatch} from '../src/analytics/contracts.js';
import {settleAnalyticsBatch} from '../src/analytics/ingest.js';
import {loadDatabaseCounts} from '../deploy/analytics-smoke-and-load.mjs';
import {createStreamingAccounting,analyseRequests,readJsonl,deviceKeyForActor} from './storage-load-ledger.js';
const dir=mkdtempSync(join(tmpdir(),'p003-t5-ledger-')),stamp=Date.now();let number=0;
function fixture(){const store=new AnalyticsStore(join(dir,'db-'+number+++'.db')),before=loadDatabaseCounts(store.db);const spec={prefix:'load-t5-ledger',devices:2,events:3,batch:2};return {store,before,spec,accounting:createStreamingAccounting(spec)};}
function settle(store:AnalyticsStore,prefix:string,actor:number,offset:number,length:number){return settleAnalyticsBatch(store,{deviceKey:deviceKeyForActor(actor),active:true,uploadEnabled:true,uploadHourCst:0},validateAnalyticsBatch({schema_version:1,batch_id:prefix+'-'+actor+'-'+offset,sent_at_ms:stamp,client:{},events:Array.from({length},(_,i)=>({schema_version:1,client_event_id:prefix+'-'+actor+'-'+(offset+i),event_name:'app.session_started',occurred_at_ms:stamp,session_id:'synthetic',sequence:offset+i,priority:'normal',context:{},properties:{platform:'Android',entry_mode:'launcher'}}))}),'ledger-test');}
try{
 for(const mutation of ['none','wrong-id','wrong-owner','seen-missing','extra-row','actor-failure']){
  const {store,before,spec,accounting}=fixture();try{
   // A committed but lost ACK returns only duplicate IDs on replay.
   settle(store,spec.prefix,0,0,2);
   for(const [actor,offset,length] of [[0,0,2],[1,0,2],[0,2,1],[1,2,1]]){
    const ack=settle(store,spec.prefix,actor,offset,length);accounting.record({actor,offset,ack});
    assert.throws(()=>accounting.record({actor,offset,ack}),/order|already/);
   }
   if(mutation==='wrong-id')store.db.prepare('UPDATE analytics_event SET client_event_id=? WHERE client_event_id=?').run(spec.prefix+'-0-03',spec.prefix+'-0-2');
   if(mutation==='wrong-owner')store.db.prepare('UPDATE analytics_event SET device_key=? WHERE client_event_id=?').run('foreign-device',spec.prefix+'-0-2');
   if(mutation==='seen-missing')store.db.prepare('DELETE FROM analytics_event_seen WHERE device_key=?').run(deviceKeyForActor(0));
   if(mutation==='extra-row')settle(store,'load-extra',0,0,1);
   const r=accounting.report(store.db,before,mutation==='actor-failure'?[{}]:[]);assert.equal(r.complete,mutation==='none',mutation);
   if(mutation==='none'){assert.equal(r.events_accepted,4);assert.equal(r.events_duplicated,2);assert.equal(r.database_seen_matches,6);}
  }finally{store.close();}
 }
 const a=createStreamingAccounting({prefix:'load-test',devices:1,events:2,batch:2});
 assert.throws(()=>a.record({actor:0,offset:0,ack:{ok:true,rejected:[],accepted_event_ids:['load-test-0-0'],duplicated_event_ids:[]}}),/partition/);
 assert.equal(a.totals().batches,0);assert.throws(()=>a.record({actor:1,offset:0,ack:{}}),/actor/);
 // Pre-existing mature DB rows pruned by TTL maintenance preserve exact current-run & seen integrity
 {
  const store=new AnalyticsStore(join(dir,'db-pruned.db'));
  try{
   for(let i=0;i<2;i++)store.db.prepare('INSERT INTO analytics_event VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('e'.repeat(64),'old-'+i,'focus_segment',1000+i,1000+i,'old',i,'normal','{}','{}','b0','2026-01-01','2026-01-01',0);
   const before=loadDatabaseCounts(store.db);
   const spec={prefix:'load-t5-pruned',devices:1,events:2,batch:2};
   const acc=createStreamingAccounting(spec);
   acc.record({actor:0,offset:0,ack:settle(store,spec.prefix,0,0,2)});
   store.db.prepare("DELETE FROM analytics_event WHERE client_event_id LIKE 'old-%'").run();
   assert.equal(acc.report(store.db,before,[],{prunedEvents:0}).complete,false,'unaccounted prune must fail');
   assert.equal(acc.report(store.db,before,[],{prunedEvents:2}).complete,true,'accounted TTL prune on base DB passes');
   // Rogue extra row still fails via delta.seen
   settle(store,'load-rogue',0,0,1);
   assert.equal(acc.report(store.db,before,[],{prunedEvents:2}).complete,false,'rogue extra row still caught when pruning');
  }finally{store.close();}
 }
 const requests=join(dir,'requests.jsonl');writeFileSync(requests,[
  {actor:0,offset:0,attempt:0,status:503,ms:2,batch_elapsed_ms:2,sent_at_ms:1000,finished_at_ms:1002},
  {actor:0,offset:0,attempt:1,status:200,ms:10.25,batch_elapsed_ms:812.25,sent_at_ms:1802,finished_at_ms:1812},
  {actor:0,offset:2,attempt:0,status:200,ms:99.75,batch_elapsed_ms:99.75,sent_at_ms:3812,finished_at_ms:3912},
 ].map(x=>JSON.stringify(x)).join('\n')+'\n');
 const r=await analyseRequests(requests,join(dir,'latency.db'),{devices:1,events:3,batch:2});
 assert.equal(r.attempts,3);assert.equal(r.successes,2);assert.equal(r.statuses['503'],1);assert.equal(r.statuses['200'],2);
 assert.equal(r.reject_ratio,1/3);
 assert.equal(r.attempt_success_p95,99.75);assert.equal(r.attempt_success_p99,99.75);
 assert.equal(r.e2e_p95,812.25);assert.equal(r.e2e_p99,812.25);
 assert.equal((r as any).p95,undefined,'legacy ambiguous p95 must be replaced by e2e_p95 / attempt_success_p95');
 assert.equal((r as any).p99,undefined,'legacy ambiguous p99 must be replaced by e2e_p99 / attempt_success_p99');
 assert.equal(r.actor_drain_max_ms,2912);assert.equal(r.actor_drain_p95_ms,2912);assert.deepEqual(r.actor_drain_ms,[2912]);
 // Multi-actor drain duration p95/max and high reject ratio (429/503 retries)
 const multiReq=join(dir,'multi-requests.jsonl');
 const multiLines:any[]=[];
 for(let actor=0;actor<25;actor++){
  const base=10000+actor*10,drain=(actor+1)*1000;
  // actor 0..23: 1 retry (429) then 200; actor 24: 2 retries (429, 503) then 200
  multiLines.push({actor,offset:0,attempt:0,status:429,ms:5,batch_elapsed_ms:5,sent_at_ms:base,finished_at_ms:base+5});
  if(actor===24){
   multiLines.push({actor,offset:0,attempt:1,status:503,ms:8,batch_elapsed_ms:500,sent_at_ms:base+492,finished_at_ms:base+500});
   multiLines.push({actor,offset:0,attempt:2,status:200,ms:15,batch_elapsed_ms:drain,sent_at_ms:base+drain-15,finished_at_ms:base+drain});
  }else{
   multiLines.push({actor,offset:0,attempt:1,status:200,ms:12,batch_elapsed_ms:drain,sent_at_ms:base+drain-12,finished_at_ms:base+drain});
  }
 }
 writeFileSync(multiReq,multiLines.map(x=>JSON.stringify(x)).join('\n')+'\n');
 const mr=await analyseRequests(multiReq,join(dir,'multi-latency.db'),{devices:25,events:2,batch:2});
 assert.equal(mr.attempts,51);assert.equal(mr.successes,25);assert.equal(mr.statuses['429'],25);assert.equal(mr.statuses['503'],1);
 assert.equal(mr.reject_ratio,26/51);
 // floor(25*0.95)=23 (0-based -> 24th smallest), floor(25*0.99)=24 (max)
 assert.equal(mr.attempt_success_p95,12);assert.equal(mr.attempt_success_p99,15);
 assert.equal(mr.e2e_p95,24000);assert.equal(mr.e2e_p99,25000);
 assert.equal(mr.actor_drain_p95_ms,24000);assert.equal(mr.actor_drain_max_ms,25000);assert.equal(mr.actor_drain_count,25);
 assert.equal(mr.all_actors_finished,true);
 // Missing batch_elapsed_ms or timestamps must fail closed
 const missingE2e=join(dir,'missing-e2e.jsonl');writeFileSync(missingE2e,JSON.stringify({actor:0,offset:0,attempt:0,status:200,ms:5,sent_at_ms:1000,finished_at_ms:1005})+'\n');
 await assert.rejects(analyseRequests(missingE2e,join(dir,'missing-e2e.db'),{devices:1,events:2,batch:2}),/batch_elapsed_ms/);
 const missingTs=join(dir,'missing-ts.jsonl');writeFileSync(missingTs,JSON.stringify({actor:0,offset:0,attempt:0,status:200,ms:5,batch_elapsed_ms:5})+'\n');
 await assert.rejects(analyseRequests(missingTs,join(dir,'missing-ts.db'),{devices:1,events:2,batch:2}),/timestamps/);
 const bad=join(dir,'bad.jsonl');writeFileSync(bad,'{"actor":');await assert.rejects(async()=>{for await(const _ of readJsonl(bad)){}},/JSON/);
 writeFileSync(bad,'x'.repeat(300000)+'\n');await assert.rejects(async()=>{for await(const _ of readJsonl(bad)){}},/line limit/);
 writeFileSync(bad,JSON.stringify({actor:0,offset:2,attempt:0,status:200,ms:2,batch_elapsed_ms:2,sent_at_ms:1000,finished_at_ms:1002})+'\n');await assert.rejects(analyseRequests(bad,join(dir,'bad-latency.db'),{devices:1,events:3,batch:2}),/order/);
 console.log('PASS streaming ledger: exact IDs/device/seen/delta, lost ACK, non-full batches, bounded lines, corrupt evidence and retry order, exact disk e2e+attempt percentiles, reject ratio and actor drain');
}finally{rmSync(dir,{recursive:true,force:true});}
