import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,realpathSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {test} from 'node:test';
import {AnalyticsStore} from '../src/analytics/store.js';
import {sha256File} from './storage-base-db.js';

function spawnTsx(script:string,args:string[],env:NodeJS.ProcessEnv){
 const child=spawn(process.execPath,['--experimental-sqlite','--import','tsx',script,...args],{
  cwd:process.cwd(),
  env,
  stdio:['ignore','pipe','pipe'],
 });
 let stdout='',stderr='';
 child.stdout.on('data',d=>{stdout+=String(d);});
 child.stderr.on('data',d=>{stderr+=String(d);});
 const exit=new Promise<{code:number|null;signal:string|null;stdout:string;stderr:string}>(resolve=>{
  child.once('exit',(code,signal)=>resolve({code,signal,stdout,stderr}));
 });
 return {child,exit};
}

test('storage-t5-launch.sh --dry-run validates guardrails and prints SUT/LOADGEN slices',()=>{
 const out=execFileSync('sh',['scripts/storage-t5-launch.sh','--dry-run','--run-id','ci01','--root','/tmp/p003-t5-ci01'],{
  encoding:'utf8',
  env:{...process.env,T5_SOAK_PREFLIGHT:'1',T5_QUERY_MODE:'open',T5_MAX_REJECT_RATIO:'0.05'},
 });
 assert.match(out,/p003-t5-sut-ci01\.slice/);
 assert.match(out,/p003-t5-load-ci01\.slice/);
 assert.match(out,/\/sys\/fs\/cgroup\/p003\.slice\/p003-t5\.slice\/p003-t5-sut\.slice\/p003-t5-sut-ci01\.slice/);
 assert.match(out,/--setenv=T5_SUT_CGROUP=\/p003\.slice\/p003-t5\.slice\/p003-t5-sut\.slice\/p003-t5-sut-ci01\.slice/);
 assert.match(out,/CPUQuota=50%/);
 assert.match(out,/MemoryMax=768M/);
 assert.match(out,/--setenv=T5_LOADGEN=external/);
 assert.match(out,/storage-resource-sampler\.ts/);
 assert.match(out,/storage-ark-producer-cli\.ts/);
 assert.match(out,/storage-capacity-client\.ts/);
 // Reject missing p003-t5- prefix and forbidden /server/data path
 assert.throws(()=>execFileSync('sh',['scripts/storage-t5-launch.sh','--dry-run','--root','/tmp/not-synthetic'],{stdio:'pipe'}));
 assert.throws(()=>execFileSync('sh',['scripts/storage-t5-launch.sh','--dry-run','--root','/tmp/p003-t5-x/server/data'],{stdio:'pipe'}));
});

test('end-to-end v2 harness smoke: external loadgen + open-loop Poisson query + base DB copy + e2e ACK ledger',async()=>{
 const parentDir=realpathSync(mkdtempSync(join(tmpdir(),'p003-t5-v2-smoke-parent-')));
 const runRoot=join(parentDir,'p003-t5-v2-run');
 const baseDb=join(parentDir,'base-mature.db');
 const procs:Array<ReturnType<typeof spawnTsx>>=[];
 try{
  // Build tiny cleanly-closed base DB with 4 pre-existing rows (2 recent + 2 expired >14d to verify TTL prune conservation)
  const nowMs=Date.now();
  const init=new AnalyticsStore(baseDb);
  init.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
  for(let i=0;i<4;i++){
   const ts=i<2?nowMs-3600_000+i:nowMs-20*86400_000+i;
   const day=new Date(ts+8*3600_000).toISOString().slice(0,10);
   init.db.prepare('INSERT INTO analytics_event VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    'a'.repeat(64),'mature-evt-'+i,'focus_segment',ts,ts,'sess',i,'normal','{}','{}','b0',day,day,0,
   );
   init.db.prepare('INSERT INTO analytics_rollup_fact VALUES (?,?,?,?,?,?,?,?,?)').run(
    'received',day,'a'.repeat(64),'b'.repeat(63)+String(i),'focus_segment','sess',0,'{}',ts,
   );
  }
  init.close();
  const baseShaBefore=await sha256File(baseDb);

  const sutEnv:NodeJS.ProcessEnv={
   ...process.env,
   T5_SOAK_SMOKE:'1',
   T5_LOADGEN:'external',
   T5_QUERY_MODE:'open',
   T5_QUERY_RATE_PER_SEC:'4',
   T5_QUERY_MAX_CONCURRENCY:'8',
   T5_QUERY_BOOTSTRAP_ITERATIONS:'500',
   T5_MAX_REJECT_RATIO:'0.5',
   T5_BASE_DB:baseDb,
   T5_BASE_DB_MIN_ROWS:'4',
   T5_DEVICES:'1',
   T5_EVENTS:'4',
   T5_BATCH:'2',
   T5_SEED:'17',
   T5_MAINTENANCE:'1',
   T5_BACKUP:'1',
   T5_ARK_HISTORY_INDEXES:'1',
   T5_ROLLUP_PREFIX_INDEX:'1',
   T5_ARK_SINGLE_WRITER:'1',
   T5_EXTERNAL_READY_TIMEOUT_MS:'30000',
  };

  // Start SUT and all 3 external LOADGEN processes concurrently (just like storage-t5-launch.sh)
  const sut=spawnTsx('scripts/storage-capacity-load.ts',['run',runRoot],sutEnv);
  const sampler=spawnTsx('scripts/storage-resource-sampler.ts',['--cgroup','/sys/fs/cgroup/p003-t5-sut-smoke.slice','--out',join(runRoot,'resources.jsonl'),'--root',runRoot,'--interval-ms','500'],process.env);
  const arkCli=spawnTsx('scripts/storage-ark-producer-cli.ts',[runRoot],process.env);
  const client=spawnTsx('scripts/storage-capacity-client.ts',[runRoot],process.env);
  procs.push(sut,sampler,arkCli,client);

  const [sutRes,samplerRes,arkRes,clientRes]=await Promise.all([sut.exit,sampler.exit,arkCli.exit,client.exit]);
  assert.equal(sutRes.code,0,`SUT failed:\nSTDOUT: ${sutRes.stdout}\nSTDERR: ${sutRes.stderr}`);
  assert.equal(samplerRes.code,0,`sampler failed: ${samplerRes.stderr}`);
  assert.equal(arkRes.code,0,`ark-producer-cli failed: ${arkRes.stderr}`);
  assert.equal(clientRes.code,0,`capacity-client failed: ${clientRes.stderr}`);

  // Verify base DB source was untouched
  assert.equal(await sha256File(baseDb),baseShaBefore);

  // Verify config.json, RESULT.json, SOAK-QUERY-RESULT.json, SOAK-RESULT.json
  const cfg=JSON.parse(readFileSync(join(runRoot,'config.json'),'utf8'));
  assert.equal(cfg.loadgen,'external');
  assert.equal(cfg.query_mode,'open');
  assert.equal(cfg.max_reject_ratio,0.5);
  assert.equal(cfg.base_db.source_analytics_event_rows,4);
  assert.equal(cfg.base_db.source_analytics_rollup_fact_rows,4);
  assert.equal(cfg.base_db.min_rows_table,'analytics_rollup_fact');
  assert.equal(cfg.base_db.source_verified_unchanged,true);
  assert.ok(cfg.cgroup_isolation);

  const res=JSON.parse(readFileSync(join(runRoot,'RESULT.json'),'utf8'));
  assert.equal(res.evidence_version,4);
  assert.equal(res.integrity.complete,true);
  assert.equal(res.integrity.database_before.events,4);
  assert.equal(res.integrity.database_run_events,4);
  assert.equal(res.integrity.database_delta.seen,4);
  assert.equal(res.integrity.pruned_events_accounted,2);
  assert.equal(res.integrity.database_delta.events,2);
  assert.equal(res.dirty_days,0);
  assert.equal(res.acks.successes,2);
  assert.equal(res.acks.reject_ratio,0);
  assert.ok(typeof res.acks.e2e_p95==='number'&&res.acks.e2e_p95>=0);
  assert.ok(typeof res.acks.e2e_p99==='number'&&res.acks.e2e_p99>=0);
  assert.ok(typeof res.acks.attempt_success_p95==='number');
  assert.ok(typeof res.acks.actor_drain_max_ms==='number');
  assert.equal(res.ack_gates.e2e_latency_gate,true);
  assert.equal(res.ack_gates.reject_ratio_gate,true);
  assert.equal(res.resources.working_set_gate_formula,'ws_conservative');
  assert.ok(res.resources.samples>=2,'external sampler must have produced resource samples');

  const qRes=JSON.parse(readFileSync(join(runRoot,'SOAK-QUERY-RESULT.json'),'utf8'));
  assert.equal(qRes.mode,'open');
  assert.ok(qRes.samples>=10,`expected >=10 open-loop queries in 17s smoke at 4/s, got ${qRes.samples}`);
  assert.equal(qRes.invalid,0);
  assert.equal(qRes.skipped_overload,0);
  assert.equal(qRes.receiver_requests,qRes.samples);
  assert.ok(typeof qRes.p99_ms==='number');
  if(qRes.bootstrap.blocks>=2){
   assert.ok(typeof qRes.p99_ci_low_ms==='number');
   assert.ok(typeof qRes.p99_ci_high_ms==='number');
  }else{
   assert.equal(qRes.p99_ci_low_ms,null);
   assert.equal(qRes.p99_ci_high_ms,null);
  }
  assert.ok(typeof qRes.send_to_done_p99_ms==='number');
  assert.equal(qRes.bootstrap.iterations,500);
  assert.ok(qRes.by_phase.daily_upload&&qRes.by_phase.maintenance_rollup&&qRes.by_phase.backup_or_export&&qRes.by_phase.idle);

  assert.ok(existsSync(join(runRoot,'SOAK-RESULT.json')));
  const soakRes=JSON.parse(readFileSync(join(runRoot,'SOAK-RESULT.json'),'utf8'));
  assert.equal(soakRes.loadgen,'external');
  assert.equal(soakRes.query_mode,'open');
  assert.ok(soakRes.ark_rounds>=1);
 }finally{
  for(const p of procs)try{p.child.kill('SIGTERM');}catch{}
  rmSync(parentDir,{recursive:true,force:true});
 }
});
