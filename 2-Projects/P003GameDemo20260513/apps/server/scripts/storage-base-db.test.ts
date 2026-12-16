import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {AnalyticsStore} from '../src/analytics/store.js';
import {prepareBaseDatabase,resolveHarnessPolicy,sha256File} from './storage-base-db.js';
import {soakPlan} from './storage-soak-schedule.js';

test('prepareBaseDatabase copies read-only source, verifies source SHA/size unchanged, and enforces row minimum',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'p003-t5-basedb-'));
 try{
  const src=join(dir,'mature-source.db');
  const store=new AnalyticsStore(src);
  // Switch to DELETE journal mode so source is a cleanly closed single-file DB without -wal
  store.db.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
  for(let i=0;i<5;i++){
   store.db.prepare(
    'INSERT INTO analytics_event VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
   ).run('d'.repeat(64),'evt-'+i,'focus_segment',1794787200000+i,1794787200000+i,'sess',i,'normal','{}','{}','b0','2026-11-16','2026-11-16',0);
   store.db.prepare(
    'INSERT INTO analytics_event_seen VALUES (?,?,?,?)',
   ).run('d'.repeat(64),'a'.repeat(63)+String(i),'b'.repeat(63)+String(i),1794787200000+i);
   store.db.prepare(
    'INSERT INTO analytics_rollup_fact VALUES (?,?,?,?,?,?,?,?,?)',
   ).run('received','2026-11-16','d'.repeat(64),'a'.repeat(63)+String(i),'focus_segment','sess',0,'{}',1794787200000+i);
   store.db.prepare(
    'INSERT INTO analytics_rollup_fact VALUES (?,?,?,?,?,?,?,?,?)',
   ).run('occurred','2026-11-16','d'.repeat(64),'a'.repeat(63)+String(i),'focus_segment','sess',0,'{}',1794787200000+i);
  }
  store.close();
  const origSha=await sha256File(src);
  const origSize=statSync(src).size;

  const target1=join(dir,'run1-analytics.db');
  const info=await prepareBaseDatabase({sourcePath:src,targetPath:target1,minRows:10});
  assert.equal(info.source_bytes,origSize);
  assert.equal(info.source_sha256,origSha);
  assert.equal(info.source_verified_unchanged,true);
  assert.equal(info.copy_verified_sha256,true);
  assert.equal(info.source_analytics_event_rows,5);
  assert.equal(info.source_analytics_seen_rows,5);
  assert.equal(info.source_analytics_rollup_fact_rows,10);
  assert.equal(info.min_rows_table,'analytics_rollup_fact');
  assert.equal(info.min_rows_required,10);
  assert.equal(await sha256File(src),origSha,'source DB must not be modified');
  assert.equal(await sha256File(target1),origSha,'copied DB must match source bit-for-bit');

  // Below minRows (on analytics_rollup_fact) must fail closed
  const target2=join(dir,'run2-analytics.db');
  await assert.rejects(prepareBaseDatabase({sourcePath:src,targetPath:target2,minRows:11}),/analytics_rollup_fact rows.*T5_BASE_DB_MIN_ROWS/);

  // Non-empty -wal alongside source must fail closed
  writeFileSync(src+'-wal',Buffer.from('dirty-wal'));
  const target3=join(dir,'run3-analytics.db');
  await assert.rejects(prepareBaseDatabase({sourcePath:src,targetPath:target3,minRows:1}),/non-empty -wal/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('resolveHarnessPolicy enforces preflight/fullDay mandatory v2 settings and defaults safely for smoke/local',()=>{
 const now=Date.parse('2026-12-10T10:00:00+08:00');
 // Normal / smoke defaults remain backward compatible
 const normal=resolveHarnessPolicy({},null);
 assert.equal(normal.loadgen,'embedded');
 assert.equal(normal.query_mode,'closed');
 assert.equal(normal.max_reject_ratio,null);
 assert.equal(normal.base_db_path,null);

 const smokePlan=soakPlan({T5_SOAK_SMOKE:'1'},now);
 const smoke=resolveHarnessPolicy({T5_SOAK_SMOKE:'1'},smokePlan);
 assert.equal(smoke.loadgen,'embedded');
 assert.equal(smoke.query_mode,'closed');
 assert.equal(smoke.max_reject_ratio,null);

 // Preflight requires external loadgen, open query mode, and explicit T5_MAX_REJECT_RATIO
 const prePlan=soakPlan({T5_SOAK_PREFLIGHT:'1'},now);
 assert.throws(()=>resolveHarnessPolicy({T5_SOAK_PREFLIGHT:'1',T5_QUERY_MODE:'open',T5_MAX_REJECT_RATIO:'0.05'},prePlan),/T5_LOADGEN=external/);
 assert.throws(()=>resolveHarnessPolicy({T5_SOAK_PREFLIGHT:'1',T5_LOADGEN:'external',T5_MAX_REJECT_RATIO:'0.05'},prePlan),/T5_QUERY_MODE=open/);
 assert.throws(()=>resolveHarnessPolicy({T5_SOAK_PREFLIGHT:'1',T5_LOADGEN:'external',T5_QUERY_MODE:'open'},prePlan),/T5_MAX_REJECT_RATIO/);
 const preOk=resolveHarnessPolicy({T5_SOAK_PREFLIGHT:'1',T5_LOADGEN:'external',T5_QUERY_MODE:'open',T5_MAX_REJECT_RATIO:'0.05'},prePlan);
 assert.equal(preOk.loadgen,'external');
 assert.equal(preOk.query_mode,'open');
 assert.equal(preOk.query_rate_per_sec,1);
 assert.equal(preOk.query_max_concurrency,8);
 assert.equal(preOk.max_reject_ratio,0.05);
 assert.equal(preOk.gates.query_min_samples,1000);
 assert.equal(preOk.gates.query_p99_ci_high_max_ms,100);
 assert.equal(preOk.gates.memory_events_max_delta_max,0);
 assert.equal(preOk.gates.memory_events_oom_kill_delta_max,0);

 // fullDay additionally requires T5_BASE_DB and defaults T5_BASE_DB_MIN_ROWS=50_000_000
 const fullPlan=soakPlan({T5_SOAK:'1'},now);
 assert.throws(()=>resolveHarnessPolicy({T5_SOAK:'1',T5_LOADGEN:'external',T5_QUERY_MODE:'open',T5_MAX_REJECT_RATIO:'0.05'},fullPlan),/T5_BASE_DB/);
 const fullOk=resolveHarnessPolicy({T5_SOAK:'1',T5_LOADGEN:'external',T5_QUERY_MODE:'open',T5_MAX_REJECT_RATIO:'0.05',T5_BASE_DB:'/tmp/mature.db'},fullPlan);
 assert.equal(fullOk.base_db_path,'/tmp/mature.db');
 assert.equal(fullOk.base_db_min_rows,50_000_000);
 assert.equal(fullOk.gates.query_min_samples,10000);

 // Invalid reject ratios, concurrency > 8 (ArkRuntime hard cap), and 24h query rate exceeding 250k bound fail closed
 assert.throws(()=>resolveHarnessPolicy({T5_MAX_REJECT_RATIO:'-0.01'},null),/T5_MAX_REJECT_RATIO/);
 assert.throws(()=>resolveHarnessPolicy({T5_MAX_REJECT_RATIO:'1.5'},null),/T5_MAX_REJECT_RATIO/);
 assert.throws(()=>resolveHarnessPolicy({T5_MAX_REJECT_RATIO:''},null),/T5_MAX_REJECT_RATIO/);
 assert.throws(()=>resolveHarnessPolicy({T5_LOADGEN:'bogus'},null),/T5_LOADGEN/);
 assert.throws(()=>resolveHarnessPolicy({T5_QUERY_MODE:'bogus'},null),/T5_QUERY_MODE/);
 assert.throws(()=>resolveHarnessPolicy({T5_QUERY_MAX_CONCURRENCY:'9'},null),/T5_QUERY_MAX_CONCURRENCY/);
 assert.throws(()=>resolveHarnessPolicy({T5_SOAK:'1',T5_LOADGEN:'external',T5_QUERY_MODE:'open',T5_QUERY_RATE_PER_SEC:'3',T5_MAX_REJECT_RATIO:'0.05',T5_BASE_DB:'/tmp/mature.db'},fullPlan),/bounded query evidence limit/);
});
