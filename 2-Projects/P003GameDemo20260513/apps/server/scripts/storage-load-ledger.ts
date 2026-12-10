import assert from 'node:assert/strict';
import {createReadStream,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {loadDatabaseCounts} from '../deploy/analytics-smoke-and-load.mjs';

type Shape={devices:number;events:number;batch:number};
type Spec=Shape&{prefix:string};
function shape(s:Shape){assert(Number.isSafeInteger(s.devices)&&s.devices>0&&s.devices<=1000);assert(Number.isSafeInteger(s.events)&&s.events>0&&s.events<=60000);assert(Number.isSafeInteger(s.batch)&&s.batch>0&&s.batch<=200);}
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
export const deviceKeyForActor=(actor:number)=>digest('BJP003999999'+String(actor+1).padStart(8,'0'));

/** Bounded decoder: do not let corrupt evidence force a whole-file allocation. */
export async function* readJsonl(path:string,maxLineBytes=256*1024):AsyncGenerator<any>{
 let pending='';
 for await(const chunk of createReadStream(path,{encoding:'utf8',highWaterMark:64*1024})){
  pending+=chunk;let at:number;
  while((at=pending.indexOf('\n'))!==-1){const line=pending.slice(0,at);pending=pending.slice(at+1);assert(Buffer.byteLength(line)<=maxLineBytes,'JSONL line limit');assert(line.length>0,'empty JSONL line');yield JSON.parse(line);}
  assert(Buffer.byteLength(pending)<=maxLineBytes,'JSONL line limit');
 }
 assert(pending.length===0,'truncated JSONL evidence');
}

/** O(device count) memory. Exact ID universe follows the generator's canonical IDs. */
export function createStreamingAccounting(s:Spec){
 shape(s);assert.match(s.prefix,/^load-[A-Za-z0-9-]+$/);
 const next=Array(s.devices).fill(0);let accepted=0,duplicated=0,batches=0;
 const totals=()=>({batches,events_accepted:accepted,events_duplicated:duplicated,events_acknowledged:accepted+duplicated,unique_acknowledged_events:next.reduce((a,b)=>a+b,0)});
 return {totals,record(row:{actor:number;offset:number;ack:any}){
  const {actor,offset,ack}=row;assert(Number.isInteger(actor)&&actor>=0&&actor<s.devices,'invalid actor');
  assert(offset===next[actor]&&offset<s.events,'batch order or already acknowledged');
  assert.equal(ack.ok,true);assert.deepEqual(ack.rejected,[],'load ACK rejected');
  const n=Math.min(s.batch,s.events-offset),expected=Array.from({length:n},(_,i)=>s.prefix+'-'+actor+'-'+(offset+i));
  assert(Array.isArray(ack.accepted_event_ids)&&Array.isArray(ack.duplicated_event_ids),'ACK arrays');
  const ids=[...ack.accepted_event_ids,...ack.duplicated_event_ids];
  assert.deepEqual([...ids].sort(),expected.sort(),'ACK partition must exactly match batch');
  assert.equal(new Set(ids).size,n,'ACK partition disjoint');
  next[actor]+=n;accepted+=ack.accepted_event_ids.length;duplicated+=ack.duplicated_event_ids.length;batches++;
 },report(db:DatabaseSync,before:Record<string,number>,failures:unknown[],opts?:{prunedEvents?:number}){
  const expectedEvents=s.devices*s.events,expectedBatches=s.devices*Math.ceil(s.events/s.batch);
  const prunedEvents=opts?.prunedEvents??0;
  assert(Number.isSafeInteger(prunedEvents)&&prunedEvents>=0,'invalid prunedEvents');
  db.exec('BEGIN');try{
   const after:Record<string,number>=loadDatabaseCounts(db),delta=Object.fromEntries(Object.keys(after).map(k=>[k,after[k]-before[k]]));
   const seen=db.prepare('SELECT 1 present FROM analytics_event_seen WHERE device_key=? AND id_digest=?');
   const keys=Array.from({length:s.devices},(_,i)=>deviceKeyForActor(i));let rows=0,valid=0,seenMatches=0;
   for(const row of db.prepare('SELECT device_key,client_event_id FROM analytics_event WHERE client_event_id GLOB ?').iterate(s.prefix+'-*')){
    rows++;const id=String(row.client_event_id),parts=id.slice(s.prefix.length+1).split('-'),actor=Number(parts[0]),index=Number(parts[1]);
    const canonical=parts.length===2&&Number.isInteger(actor)&&actor>=0&&actor<s.devices&&Number.isInteger(index)&&index>=0&&index<s.events&&id===s.prefix+'-'+actor+'-'+index&&row.device_key===keys[actor];
    if(canonical)valid++;
    if(seen.get(row.device_key,digest(id)))seenMatches++;
   }
   // PK(device_key,id), canonical actor→device key, exact count and ID bounds
   // prove the full unique universe without retaining an event-sized JS Set.
   // When T5_BASE_DB starts with pre-existing rows older than TTL, maintenance pruning
   // may legitimately remove up to prunedEvents pre-existing rows while analytics_event_seen
   // delta remains exact and all current-run rows remain present.
   const eventsDeltaOk=prunedEvents===0
    ?delta.events===expectedEvents
    :(before.events>0&&delta.events<=expectedEvents&&delta.events+prunedEvents>=expectedEvents);
   const exact=rows===expectedEvents&&valid===expectedEvents&&seenMatches===expectedEvents&&eventsDeltaOk&&delta.seen===expectedEvents;
   return {...totals(),expected_events:expectedEvents,expected_batches:expectedBatches,pruned_events_accounted:prunedEvents,counts:after,database_before:before,database_delta:delta,database_run_events:rows,database_canonical_matches:valid,database_seen_matches:seenMatches,database_integrity:exact,complete:exact&&batches===expectedBatches&&next.every(x=>x===s.events)&&accepted+duplicated===expectedEvents&&failures.length===0};
  }finally{db.exec('COMMIT');}
 }};
}

/** Exact percentiles from a separate derived SQLite file, after the load ends. */
export async function analyseRequests(path:string,derivedPath:string,s:Shape){
 shape(s);assert(!existsSync(derivedPath),'never overwrite request analysis');
 const db=new DatabaseSync(derivedPath),next=Array(s.devices).fill(0),tries=Array(s.devices).fill(0);
 const firstSent:(number|null)[]=Array(s.devices).fill(null),lastAckFinished:(number|null)[]=Array(s.devices).fill(null);
 let attempts=0,successes=0;const statuses:Record<string,number>={};
 try{
  db.exec('PRAGMA cache_size=-2048; PRAGMA temp_store=FILE; CREATE TABLE latency(attempt_ms REAL NOT NULL, e2e_ms REAL NOT NULL); BEGIN');
  const insert=db.prepare('INSERT INTO latency(attempt_ms,e2e_ms) VALUES(?,?)');
  for await(const r of readJsonl(path)){
   assert(Number.isInteger(r.actor)&&r.actor>=0&&r.actor<s.devices,'request actor');
   assert(r.offset===next[r.actor]&&r.offset<s.events&&r.attempt===tries[r.actor],'request order');
   assert(Number.isInteger(r.status)&&r.status>=0&&r.status<=599,'request status');
   assert(Number.isFinite(r.ms)&&r.ms>=0,'request latency');
   assert(Number.isFinite(r.batch_elapsed_ms)&&r.batch_elapsed_ms>=0,'request batch_elapsed_ms');
   assert(Number.isFinite(r.sent_at_ms)&&r.sent_at_ms>=0&&Number.isFinite(r.finished_at_ms)&&r.finished_at_ms>=0,'request timestamps');
   if(firstSent[r.actor]===null||r.sent_at_ms<firstSent[r.actor]!)firstSent[r.actor]=r.sent_at_ms;
   attempts++;statuses[r.status]=(statuses[r.status]??0)+1;
   if(r.status===200){
    insert.run(r.ms,r.batch_elapsed_ms);
    lastAckFinished[r.actor]=r.finished_at_ms;
    successes++;next[r.actor]+=Math.min(s.batch,s.events-r.offset);tries[r.actor]=0;
   }else tries[r.actor]++;
  }
  db.exec('COMMIT; CREATE INDEX latency_attempt_order ON latency(attempt_ms); CREATE INDEX latency_e2e_order ON latency(e2e_ms)');
  const rank=(n:number,p:number)=>Math.min(n-1,Math.floor(n*p));
  const qE2e=(p:number)=>successes?Number(db.prepare('SELECT e2e_ms FROM latency ORDER BY e2e_ms LIMIT 1 OFFSET ?').get(rank(successes,p))!.e2e_ms):null;
  const qAttempt=(p:number)=>successes?Number(db.prepare('SELECT attempt_ms FROM latency ORDER BY attempt_ms LIMIT 1 OFFSET ?').get(rank(successes,p))!.attempt_ms):null;
  const actorDrainPerActor=Array.from({length:s.devices},(_,a)=>firstSent[a]!==null&&lastAckFinished[a]!==null?Math.max(0,lastAckFinished[a]!-firstSent[a]!):null);
  const validDrains=actorDrainPerActor.filter((v):v is number=>v!==null).sort((a,b)=>a-b);
  const actorDrainMaxMs=validDrains.length?validDrains[validDrains.length-1]:null;
  const actorDrainP95Ms=validDrains.length?validDrains[rank(validDrains.length,.95)]:null;
  const rejectRatio=attempts>0?(attempts-successes)/attempts:0;
  return {
   attempts,
   successes,
   reject_ratio:rejectRatio,
   statuses,
   e2e_p95:qE2e(.95),
   e2e_p99:qE2e(.99),
   attempt_success_p95:qAttempt(.95),
   attempt_success_p99:qAttempt(.99),
   actor_drain_max_ms:actorDrainMaxMs,
   actor_drain_p95_ms:actorDrainP95Ms,
   actor_drain_count:validDrains.length,
   actor_drain_ms:actorDrainPerActor,
   all_actors_finished:next.every(x=>x===s.events),
   raw_file:'requests.jsonl',
   method:'exact disk ORDER BY, floor(n*p), e2e=batch_elapsed_ms on 200 (includes retries and backoff), attempt_success=single-attempt ms on 200 (diagnostic only), no exclusions from attempt counts',
  };
 }finally{db.close();}
}
