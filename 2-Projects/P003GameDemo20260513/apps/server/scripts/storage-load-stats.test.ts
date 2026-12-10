import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
 createSeededRng,
 poissonInterArrivalMs,
 nearestRankPercentile,
 percentile,
 quickselectFloat64,
 blockBootstrapPercentileCI,
 tagQueryPhases,
 summarizeQuerySamples,
} from './storage-load-stats.js';

test('nearest-rank percentile matches floor(n*p) convention and handles edge cases',()=>{
 assert.equal(nearestRankPercentile([],0.95),null);
 assert.equal(percentile([],0.99),null);
 assert.equal(percentile([42],0.99),42);
 assert.equal(percentile([42],0),42);
 // 100 values: 1..100 -> floor(100*0.95)=95 (0-based -> 96), floor(100*0.99)=99 (0-based -> 100)
 const vals=Array.from({length:100},(_,i)=>100-i);
 assert.equal(percentile(vals,0.95),96);
 assert.equal(percentile(vals,0.99),100);
 // 250 values: 1..250 -> floor(250*0.99)=247 (0-based -> 248, the 3rd largest)
 const vals250=Array.from({length:250},(_,i)=>i+1);
 assert.equal(percentile(vals250,0.99),248);
 assert.throws(()=>nearestRankPercentile([1,2],-0.1));
 assert.throws(()=>nearestRankPercentile([1,2],1.1));
});

test('quickselectFloat64 is bit-for-bit identical to full sort across random, sorted, reverse, and duplicate inputs',()=>{
 const rng=createSeededRng(20261210);
 for(const caseValues of [
  Array.from({length:500},()=>rng()*1000),
  Array.from({length:200},(_,i)=>i),
  Array.from({length:200},(_,i)=>200-i),
  Array.from({length:300},(_,i)=>i%5),
  Array.from({length:100},()=>7.5),
 ]){
  const sorted=[...caseValues].sort((a,b)=>a-b);
  for(const p of [0,0.025,0.5,0.95,0.975,0.99,1]){
   const k=Math.min(sorted.length-1,Math.floor(sorted.length*p));
   const buf=Float64Array.from(caseValues);
   assert.equal(quickselectFloat64(buf,buf.length,k),sorted[k]);
  }
 }
});

test('block bootstrap 95% CI is deterministic for the same seed and reflects block-level variance',()=>{
 // 20 blocks: 18 fast blocks (~20ms), 2 slow blocks (~120ms)
 const blocks:number[][]=[];
 for(let b=0;b<20;b++){
  const base=b>=18?120:20;
  blocks.push(Array.from({length:50},(_,i)=>base+(i%10)));
 }
 const ci1=blockBootstrapPercentileCI(blocks,{p:0.99,iterations:2000,seed:17});
 const ci2=blockBootstrapPercentileCI(blocks,{p:0.99,iterations:2000,seed:17});
 assert.deepEqual(ci1,ci2,'same seed must yield identical bootstrap CI');
 assert.equal(ci1.blocks,20);
 assert.equal(ci1.samples,1000);
 assert.equal(ci1.iterations,2000);
 assert.equal(ci1.point_estimate,129);
 assert.ok(ci1.ci_low!==null&&ci1.ci_high!==null);
 assert.ok(ci1.ci_low<=ci1.point_estimate!&&ci1.point_estimate!<=ci1.ci_high,'point estimate within CI');
 assert.ok(ci1.ci_low<100&&ci1.ci_high>=129,'with 2/20 slow blocks, resampling occasionally drops both slow blocks');

 // Homogeneous fast blocks -> narrow CI well below 100ms
 const fastBlocks=Array.from({length:20},()=>Array.from({length:50},(_,i)=>10+i*0.5));
 const fastCi=blockBootstrapPercentileCI(fastBlocks,{p:0.99,iterations:2000,seed:17});
 assert.ok(fastCi.ci_high!==null&&fastCi.ci_high<=35);
 assert.ok(fastCi.ci_low!==null&&fastCi.ci_low>=30);

 // Empty blocks -> null estimates
 const emptyCi=blockBootstrapPercentileCI([[],[]],{p:0.99,iterations:200,seed:17});
 assert.equal(emptyCi.point_estimate,null);
 assert.equal(emptyCi.ci_low,null);
 assert.equal(emptyCi.ci_high,null);
 assert.equal(emptyCi.blocks,0);
 // Single block must return null CI instead of a degenerate zero-width [point, point] interval
 const singleBlockCi=blockBootstrapPercentileCI([[10,20,30,40]],{p:0.95,iterations:200,seed:17});
 assert.equal(singleBlockCi.point_estimate,40);
 assert.equal(singleBlockCi.ci_low,null);
 assert.equal(singleBlockCi.ci_high,null);
 assert.equal(singleBlockCi.blocks,1);
});

test('poissonInterArrivalMs is deterministic and matches expected mean 1000/rate',()=>{
 const r1=createSeededRng(42),r2=createSeededRng(42);
 const seq1=Array.from({length:5000},()=>poissonInterArrivalMs(r1,2));
 const seq2=Array.from({length:5000},()=>poissonInterArrivalMs(r2,2));
 assert.deepEqual(seq1,seq2);
 assert.ok(seq1.every(x=>Number.isFinite(x)&&x>0));
 const mean=seq1.reduce((a,b)=>a+b,0)/seq1.length;
 // Expected mean for rate=2/s is 500ms; 5000 samples has std error ~7ms.
 assert.ok(mean>460&&mean<540,`expected mean ~500ms, got ${mean}`);
 assert.throws(()=>poissonInterArrivalMs(r1,0));
 assert.throws(()=>poissonInterArrivalMs(r1,-1));
});

test('tagQueryPhases assigns multi-labels for overlapping intervals and idle when disjoint',()=>{
 const windows={
  daily:[{startMs:1000,endMs:5000}],
  maintenance:[{startMs:3000,endMs:6000}],
  archiveOrBackup:[{startMs:4000,endMs:7000}],
 };
 assert.deepEqual(tagQueryPhases({startMs:100,endMs:200},windows),['idle']);
 assert.deepEqual(tagQueryPhases({startMs:1500,endMs:1550},windows),['daily_upload']);
 assert.deepEqual(tagQueryPhases({startMs:3500,endMs:3600},windows),['daily_upload','maintenance_rollup']);
 assert.deepEqual(tagQueryPhases({startMs:4500,endMs:4550},windows),['daily_upload','maintenance_rollup','backup_or_export']);
 assert.deepEqual(tagQueryPhases({startMs:6500,endMs:6600},windows),['backup_or_export']);
 // Boundary touching counts as overlap
 assert.deepEqual(tagQueryPhases({startMs:5000,endMs:5010},windows),['daily_upload','maintenance_rollup','backup_or_export']);
 assert.deepEqual(tagQueryPhases({startMs:7001,endMs:7020},windows),['idle']);
});

test('summarizeQuerySamples computes open-loop scheduled_to_done, cold/post-60s diagnostic, skipped_overload, phases and CI',()=>{
 const base=1_700_000_000_000;
 const samples:any[]=[];
 // 180 seconds = 3 blocks of 60s, 20 samples per block = 60 completed + 2 skipped_overload
 for(let i=0;i<60;i++){
  const t=base+i*3000;
  // First 60s (i < 20) has cold spike up to 140ms; after 60s (i >= 20) is fast 20ms
  const cold=i<20;
  const sendMs=cold?40+i*2:15;
  const schedMs=cold?60+i*4:20;
  samples.push({
   scheduled_at_ms:t,
   sent_at_ms:t+(schedMs-sendMs),
   done_at_ms:t+schedMs,
   ms:schedMs,
   scheduled_to_done_ms:schedMs,
   send_to_done_ms:sendMs,
   skipped_overload:false,
   correct:true,
   status:200,
   body_complete:true,
   receiver_pid:999,
  });
 }
 // Add 2 skipped_overload samples during daily_upload
 samples.push(
  {scheduled_at_ms:base+65_000,sent_at_ms:null,done_at_ms:base+65_001,ms:null,scheduled_to_done_ms:null,send_to_done_ms:null,skipped_overload:true,correct:false,status:null,body_complete:false,receiver_pid:null},
  {scheduled_at_ms:base+70_000,sent_at_ms:null,done_at_ms:base+70_001,ms:null,scheduled_to_done_ms:null,send_to_done_ms:null,skipped_overload:true,correct:false,status:null,body_complete:false,receiver_pid:null},
 );
 const summary=summarizeQuerySamples(samples,{
  mode:'open',
  receiverPid:999,
  runStartMs:base,
  windows:{
   daily:[{startMs:base+60_000,endMs:base+120_000}],
   maintenance:[{startMs:base+90_000,endMs:base+150_000}],
   archiveOrBackup:[],
  },
  bootstrapSeed:17,
  bootstrapIterations:500,
 });
 assert.equal(summary.total_scheduled,62);
 assert.equal(summary.samples,60);
 assert.equal(summary.skipped_overload,2);
 assert.equal(summary.invalid,0);
 // Cold first 60s ARE included in main p99 (i=19 -> 60+19*4=136ms)
 assert.equal(summary.p99_ms,136);
 assert.equal(summary.send_to_done_p99_ms,78);
 // Post-60s diagnostic excludes the cold 60s -> 20ms!
 assert.equal(summary.cold_60s_samples,20);
 assert.equal(summary.cold_60s_p99_ms,136);
 assert.equal(summary.post_60s_samples,40);
 assert.equal(summary.post_60s_p99_ms,20);
 assert.equal(summary.bootstrap.blocks,3);
 assert.ok(summary.p99_ci_high_ms!==null&&summary.p99_ci_high_ms>=136);
 assert.equal(summary.by_phase.daily_upload.skipped_overload,2);
 assert.ok(summary.by_phase.daily_upload.n>0);
 assert.ok(summary.by_phase.maintenance_rollup.n>0);
 assert.ok(summary.by_phase.idle.n>0);
 assert.equal(summary.by_phase.backup_or_export.n,0);
 assert.equal(summary.by_phase.backup_or_export.p99_ms,null);
});
