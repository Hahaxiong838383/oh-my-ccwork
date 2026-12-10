import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
 parseLinuxResources,
 parseCgroupMemoryStat,
 parseCgroupCpuMax,
 parseCgroupCpuStat,
 parseCgroupMemoryEvents,
 parseCgroupPressure,
 readCgroupV2,
 parseProcCgroupV2,
 verifyExternalCgroupIsolation,
 createResourceRecorder,
 linuxResources,
} from './storage-load-resources.js';

// 1. Extended memory.stat parsing (required + optional cgroup v2 counters)
assert.deepEqual(
 parseCgroupMemoryStat('inactive_file 82\nfile_dirty 7\nfile_writeback 1\nactive_file 900\n'),
 {
  cgroup_anon_bytes:null,
  cgroup_file_bytes:null,
  cgroup_active_file_bytes:900,
  cgroup_inactive_file_bytes:82,
  cgroup_file_dirty_bytes:7,
  cgroup_file_writeback_bytes:1,
  cgroup_pgscan_direct:null,
  cgroup_workingset_refault_file:null,
 },
);
assert.deepEqual(
 parseCgroupMemoryStat('anon 409600\nfile 204800\nactive_file 102400\ninactive_file 81920\nfile_dirty 4096\nfile_writeback 512\npgscan_direct 17\nworkingset_refault_file 9\n'),
 {
  cgroup_anon_bytes:409600,
  cgroup_file_bytes:204800,
  cgroup_active_file_bytes:102400,
  cgroup_inactive_file_bytes:81920,
  cgroup_file_dirty_bytes:4096,
  cgroup_file_writeback_bytes:512,
  cgroup_pgscan_direct:17,
  cgroup_workingset_refault_file:9,
 },
);
for(const bad of [
 'inactive_file 82\nfile_dirty 7',
 'inactive_file -1\nfile_dirty 7\nfile_writeback 1',
 'inactive_file 82\nfile_dirty wat\nfile_writeback 1',
 'inactive_file 82\nfile_dirty 7\nfile_writeback 1\npgscan_direct -2',
])assert.throws(()=>parseCgroupMemoryStat(bad));

// 2. cpu.max, cpu.stat, memory.events, PSI parsing
assert.deepEqual(parseCgroupCpuMax('50000 100000\n'),{cgroup_cpu_quota_usec:50000,cgroup_cpu_period_usec:100000,cgroup_cpu_quota_cores:0.5});
assert.deepEqual(parseCgroupCpuMax('5000 10000\n'),{cgroup_cpu_quota_usec:5000,cgroup_cpu_period_usec:10000,cgroup_cpu_quota_cores:0.5});
assert.deepEqual(parseCgroupCpuMax('max 100000\n'),{cgroup_cpu_quota_usec:null,cgroup_cpu_period_usec:100000,cgroup_cpu_quota_cores:null});
assert.throws(()=>parseCgroupCpuMax('0 100000'));
assert.throws(()=>parseCgroupCpuMax('50000 0'));

assert.deepEqual(
 parseCgroupCpuStat('usage_usec 123456\nuser_usec 100000\nsystem_usec 23456\nnr_periods 500\nnr_throttled 25\nthrottled_usec 900000\n'),
 {cgroup_cpu_usage_usec:123456,cgroup_cpu_nr_periods:500,cgroup_cpu_nr_throttled:25,cgroup_cpu_throttled_usec:900000},
);
assert.deepEqual(
 parseCgroupMemoryEvents('low 1\nhigh 2\nmax 3\noom 4\noom_kill 5\n'),
 {oom:4,oom_kill:5,cgroup_memory_max_events:3,cgroup_memory_events:{low:1,high:2,max:3,oom:4,oom_kill:5}},
);
assert.deepEqual(
 parseCgroupPressure('some avg10=12.34 avg60=5.00 avg300=1.00 total=98765\nfull avg10=0.50 avg60=0.10 avg300=0.00 total=1234\n'),
 {some:{avg10:12.34,total:98765},full:{avg10:0.5,total:1234}},
);
assert.deepEqual(
 parseCgroupPressure('some avg10=3.25 avg60=1.00 avg300=0.50 total=420\n'),
 {some:{avg10:3.25,total:420},full:null},
);

// 3. Fake cgroup v2 directory fixture parsing
const fakeDir=mkdtempSync(join(tmpdir(),'p003-t5-cgv2-'));
try{
 const cg=join(fakeDir,'p003-t5-sut-test.slice');
 mkdirSync(cg,{recursive:true});
 writeFileSync(join(cg,'cpu.max'),'50000 100000\n');
 writeFileSync(join(cg,'cpu.stat'),'usage_usec 500000\nnr_periods 200\nnr_throttled 10\nthrottled_usec 250000\n');
 writeFileSync(join(cg,'memory.current'),'536870912\n');
 writeFileSync(join(cg,'memory.max'),'805306368\n');
 writeFileSync(join(cg,'memory.peak'),'600000000\n');
 writeFileSync(join(cg,'memory.events'),'low 0\nhigh 1\nmax 0\noom 0\noom_kill 0\n');
 writeFileSync(join(cg,'memory.stat'),'anon 300000000\nfile 200000000\nactive_file 100000000\ninactive_file 100000000\nfile_dirty 10000000\nfile_writeback 2000000\npgscan_direct 4\nworkingset_refault_file 2\n');
 writeFileSync(join(cg,'cpu.pressure'),'some avg10=2.50 avg60=1.00 avg300=0.50 total=10000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
 writeFileSync(join(cg,'memory.pressure'),'some avg10=1.25 avg60=0.50 avg300=0.10 total=5000\nfull avg10=0.25 avg60=0.10 avg300=0.00 total=1000\n');
 writeFileSync(join(cg,'io.pressure'),'some avg10=4.00 avg60=2.00 avg300=1.00 total=20000\nfull avg10=0.75 avg60=0.20 avg300=0.05 total=3000\n');
 const v2=readCgroupV2(cg,'/p003-t5-sut-test.slice');
 assert.equal(v2.cgroup_version,2);
 assert.equal(v2.cgroup_cpu_quota_usec,50000);
 assert.equal(v2.cgroup_cpu_period_usec,100000);
 assert.equal(v2.cgroup_cpu_quota_cores,0.5);
 assert.equal(v2.cgroup_cpu_nr_periods,200);
 assert.equal(v2.cgroup_cpu_nr_throttled,10);
 assert.equal(v2.cgroup_cpu_throttled_usec,250000);
 assert.equal(v2.cgroup_memory_bytes,536870912);
 assert.equal(v2.cgroup_memory_limit_bytes,805306368);
 assert.equal(v2.cgroup_memory_peak_bytes,600000000);
 assert.equal(v2.cgroup_memory_events.high,1);
 assert.equal(v2.cgroup_anon_bytes,300000000);
 assert.equal(v2.cgroup_pgscan_direct,4);
 assert.equal(v2.cgroup_workingset_refault_file,2);
 assert.equal(v2.cgroup_psi.cpu?.some?.avg10,2.5);
 assert.equal(v2.cgroup_psi.memory?.full?.total,1000);
 assert.equal(v2.cgroup_psi.io?.some?.avg10,4);
}finally{rmSync(fakeDir,{recursive:true,force:true});}

// 4. Cgroup isolation verification (P0-B)
assert.equal(parseProcCgroupV2('0::/p003-t5-sut-r1.slice/sut.service\n'),'/p003-t5-sut-r1.slice/sut.service');
assert.throws(()=>parseProcCgroupV2('1:memory:/docker/x\n'));
const iso=verifyExternalCgroupIsolation({
 selfCgroup:'/p003-t5-sut-r1.slice/p003-t5-sut-r1.service',
 configuredSutCgroup:'/p003-t5-sut-r1.slice',
 peers:[
  {role:'client',pid:101,cgroup:'/p003-t5-load-r1.slice/client.service'},
  {role:'producer',pid:102,cgroup:'/p003-t5-load-r1.slice/ark.service'},
  {role:'sampler',pid:103,cgroup:'/p003-t5-load-r1.slice/sampler.service'},
 ],
});
assert.equal(iso.checked,true);
assert.equal(iso.sut_subtree,'/p003-t5-sut-r1.slice');
assert.equal(iso.peers.every(p=>p.outside_sut),true);
// Client inside same SUT slice MUST fail closed!
assert.throws(()=>verifyExternalCgroupIsolation({
 selfCgroup:'/p003-t5-sut-r1.slice/p003-t5-sut-r1.service',
 configuredSutCgroup:'/p003-t5-sut-r1.slice',
 peers:[{role:'client',pid:101,cgroup:'/p003-t5-sut-r1.slice/client.service'}],
}),/inside SUT cgroup subtree/);
// Nested systemd.slice(5) path with dashes inside RUN_ID resolves leaf SUT slice, not parent slice
const nestedIso=verifyExternalCgroupIsolation({
 selfCgroup:'/p003.slice/p003-t5.slice/p003-t5-sut.slice/p003-t5-sut-2026.slice/p003-t5-sut-2026-12.slice/p003-t5-sut-2026-12-receiver.service',
 peers:[{role:'client',pid:201,cgroup:'/p003.slice/p003-t5.slice/p003-t5-load.slice/p003-t5-load-2026-12.slice/client.service'}],
});
assert.equal(nestedIso.sut_subtree,'/p003.slice/p003-t5.slice/p003-t5-sut.slice/p003-t5-sut-2026.slice/p003-t5-sut-2026-12.slice');
// Root cgroup '/' MUST fail closed!
assert.throws(()=>verifyExternalCgroupIsolation({
 selfCgroup:'/',
 peers:[{role:'client',pid:101,cgroup:'/other.slice'}],
}),/root cgroup/);

// 5. Existing host parser and accelerated counter regressions
const parsed=parseLinuxResources('cpu  10 0 20 70 10 0 0 0 0 0\n','MemTotal: 1000 kB\nMemAvailable: 400 kB\n');
assert.equal(parsed.cpu_total,110);assert.equal(parsed.cpu_idle,80);assert.equal(parsed.mem_available_bytes,409600);
assert.throws(()=>parseLinuxResources('cpu 1 2','MemTotal: 100 kB'));
assert.throws(()=>parseLinuxResources('cpu 1 2 3 4 5 6 7 8','MemTotal: 100 kB'));
const base={supported:true,boot_id:'synthetic',pid:123,cgroup:'/synthetic',mem_available_bytes:400,mem_total_bytes:1000,disk_free_bytes:10*1024**3,oom:0,oom_kill:0,cgroup_memory_max_events:0,cgroup_memory_bytes:400,cgroup_memory_limit_bytes:1000,cgroup_cpu_quota_cores:1,cgroup_cpu_quota_usec:100000,cgroup_cpu_period_usec:100000,cgroup_inactive_file_bytes:0,cgroup_file_dirty_bytes:0,cgroup_file_writeback_bytes:0};
// Accelerated counter test, explicitly not a real-day durability result.
for(const kind of ['good','oom','memory-max-hit','restart','low-memory','high-cpu','disk-low','missing','group-missing','gap','short','period-changed']){
 const r=createResourceRecorder();
 for(let n=0;n<=(kind==='short'?86399:86400);n++){
  if(kind==='gap'&&n>100&&n<120)continue;
  r.record({...base,monotonic_ms:n*1000,cpu_total:n*100,cpu_idle:n*(kind==='high-cpu'?20:80),cgroup_cpu_usage_usec:n*200000,...(kind==='group-missing'?{cgroup_memory_limit_bytes:null}:{}),...(kind==='period-changed'&&n>100?{cgroup_cpu_period_usec:10000,cgroup_cpu_quota_usec:10000}:{}),...(n>=1?{...(kind==='oom'?{oom:1,oom_kill:1}:{}),...(kind==='memory-max-hit'?{cgroup_memory_max_events:1}:{})}:{}),...(n===1?{...(kind==='restart'?{pid:456}:{}),...(kind==='low-memory'?{mem_available_bytes:199}:{}),...(kind==='disk-low'?{disk_free_bytes:1}:{}),...(kind==='missing'?{supported:false}:{})}:{})});
 }
 const summary=r.summary(86400000);
 assert.equal(summary.local_resource_gate,kind==='good',kind);
 if(kind==='memory-max-hit'){assert.equal(summary.memory_events_max_delta,1);assert.equal(summary.memory_events_zero_gate,false);}
 if(kind==='good'){assert.equal(summary.cpu_average_percent,20);assert.equal(summary.cgroup_cpu_average_one_core_percent,20);assert.equal(summary.cgroup_memory_peak_fraction,.4);assert.equal(summary.memory_events_zero_gate,true);assert.equal(r.summary(3600000).complete_24h_evidence,false);}
}
if(process.platform!=='linux')assert.equal(linuxResources('/tmp').supported,false);
const unavailable=createResourceRecorder();unavailable.record({supported:false});assert.equal(unavailable.summary(86400000).cgroup_memory_peak_fraction,null);assert.equal(unavailable.summary(86400000).cgroup_cpu_average_one_core_percent,null);
console.log('PASS resource parser/counters: exact CPU weights, OOM/memory.events.max/restart/gap/short/period/unknown/memory/disk fail closed');

// 6. Quota CPU, memory headroom, dual working set formulas, foreground throttle, over-80s, PSI peaks
for(const kind of ['quota-good','quota-cpu','quota-cpu-boundary','quota-memory','quota-missing','quota-zero','quota-changed','memory-limit-changed']){
 const r=createResourceRecorder();
 for(let n=0;n<=8640;n++)r.record({...base,monotonic_ms:n*10000,cpu_total:n*1000,cpu_idle:n*900,
  cgroup_cpu_usage_usec:n*(kind==='quota-cpu'?4000000:kind==='quota-cpu-boundary'?3500000:1000000),cgroup_cpu_quota_cores:kind==='quota-missing'?null:kind==='quota-zero'?0:.5,
  cgroup_cpu_quota_usec:kind==='quota-missing'?null:kind==='quota-zero'?0:50000,
  ...(kind==='quota-memory'?{cgroup_memory_bytes:801}:{}),
  ...(kind==='quota-good'?{cgroup_memory_bytes:800}:{}),
  ...(kind==='quota-changed'&&n>100?{cgroup_cpu_quota_cores:1,cgroup_cpu_quota_usec:100000}:{}),
  ...(kind==='memory-limit-changed'&&n>100?{cgroup_memory_limit_bytes:2000}:{}),
 });
 const summary=r.summary(86400000);
 assert.equal(summary.local_resource_gate,kind==='quota-good',kind+' quota gate');
 if(kind==='quota-good'){assert.equal(summary.cgroup_cpu_average_quota_percent,20);assert.equal(summary.cgroup_memory_peak_fraction,.8);}
}
console.log('PASS quota CPU, cgroup memory headroom, unknown and changed quota fail closed');

for(const [kind,patch,pass]of [
 ['clean-cache',{cgroup_memory_bytes:999,cgroup_inactive_file_bytes:820},true],
 ['dirty-cache',{cgroup_memory_bytes:999,cgroup_inactive_file_bytes:820,cgroup_file_dirty_bytes:700,cgroup_file_writeback_bytes:100},false],
 ['active-cache-not-reclaimed',{cgroup_memory_bytes:999,cgroup_inactive_file_bytes:0},false],
 ['missing-stat',{cgroup_file_dirty_bytes:undefined},false],
 ['negative-stat',{cgroup_file_writeback_bytes:-1},false],
 ['dirty-exceeds-inactive',{cgroup_memory_bytes:999,cgroup_inactive_file_bytes:20,cgroup_file_dirty_bytes:500},false],
 ['zero-current',{cgroup_memory_bytes:0},true],
 ['headroom-boundary',{cgroup_memory_bytes:999,cgroup_inactive_file_bytes:199},true],
 ['headroom-below-boundary',{cgroup_memory_bytes:999,cgroup_inactive_file_bytes:198},false],
 ['inconsistent-counters-retain-dirty',{cgroup_memory_bytes:999,cgroup_inactive_file_bytes:2000,cgroup_file_dirty_bytes:801},false],
 ['missing-oom',{oom:undefined},false],
 ['missing-max-events',{cgroup_memory_max_events:undefined},false],
]as const){
 const r=createResourceRecorder();
 for(let n=0;n<=8640;n++)r.record({...base,...patch,monotonic_ms:n*10000,cpu_total:n*1000,cpu_idle:n*900,cgroup_cpu_usage_usec:n*1000000});
 const result=r.summary(86400000);assert.equal(result.local_resource_gate,pass,kind);
 if(kind==='clean-cache'){
  assert.equal(result.cgroup_memory_peak_fraction,.999);
  assert.equal(result.cgroup_working_set_peak_fraction,.179);
  assert.equal(result.cgroup_working_set_conservative_peak_fraction,.179);
  assert.equal(result.cgroup_working_set_cadvisor_peak_fraction,.179);
 }
 if(kind==='dirty-cache'){
  // Conservative keeps dirty(700)+writeback(100) as non-reclaimable -> ws=979/1000=0.979; cAdvisor subtracts all inactive_file(820) -> 179/1000=0.179
  assert.equal(result.cgroup_working_set_conservative_peak_fraction,.979);
  assert.equal(result.cgroup_working_set_cadvisor_peak_fraction,.179);
  assert.equal(result.working_set_gate_formula,'ws_conservative');
 }
}

// 7. Foreground throttle ratio, over-80% duration seconds, PSI peaks, memory.peak
const fgRec=createResourceRecorder({foregroundWindow:{startMs:10000,endMs:13000}});
const series=[
 {t:9000,mono:0,wsMem:500,periods:100,throttled:0,tusec:0,cpuSome:1.0,memSome:0.5,ioFull:0.1,peak:520},
 {t:10000,mono:1000,wsMem:850,periods:110,throttled:2,tusec:50000,cpuSome:5.0,memSome:2.0,ioFull:0.2,peak:860},
 {t:11000,mono:2000,wsMem:880,periods:120,throttled:6,tusec:150000,cpuSome:12.5,memSome:3.5,ioFull:1.5,peak:900},
 {t:12000,mono:3000,wsMem:750,periods:130,throttled:8,tusec:200000,cpuSome:4.0,memSome:1.0,ioFull:0.4,peak:900},
 {t:13000,mono:4000,wsMem:700,periods:150,throttled:12,tusec:300000,cpuSome:2.0,memSome:0.5,ioFull:0.1,peak:900},
 {t:14000,mono:5000,wsMem:600,periods:200,throttled:12,tusec:300000,cpuSome:1.0,memSome:0.2,ioFull:0.0,peak:900},
];
for(let i=0;i<series.length;i++){
 const s=series[i];
 fgRec.record({
  ...base,at:s.t,monotonic_ms:s.mono,cpu_total:i*100,cpu_idle:i*80,cgroup_cpu_usage_usec:i*200000,
  cgroup_memory_bytes:s.wsMem,cgroup_memory_peak_bytes:s.peak,
  cgroup_cpu_nr_periods:s.periods,cgroup_cpu_nr_throttled:s.throttled,cgroup_cpu_throttled_usec:s.tusec,
  cgroup_psi:{
   cpu:{some:{avg10:s.cpuSome,total:i*1000},full:{avg10:0,total:0}},
   memory:{some:{avg10:s.memSome,total:i*500},full:{avg10:0.1,total:i*100}},
   io:{some:{avg10:s.ioFull*2,total:i*2000},full:{avg10:s.ioFull,total:i*400}},
  },
 });
}
const fgSum=fgRec.summary(86400000);
// Overall throttle: (12-0)/(200-100) = 0.12
assert.equal(fgSum.cgroup_cpu_throttle_ratio,0.12);
// Foreground [10000..13000]: periods 110->150 (delta 40), throttled 2->12 (delta 10) -> 0.25
assert.equal(fgSum.foreground_cpu_throttle_ratio,0.25);
assert.equal(fgSum.foreground_cpu_nr_periods_delta,40);
assert.equal(fgSum.foreground_cpu_nr_throttled_delta,10);
assert.equal(fgSum.working_set_over_80_seconds,2);
assert.equal(fgSum.working_set_over_80_samples,2);
assert.equal(fgSum.cgroup_memory_peak_bytes_max,900);
assert.equal(fgSum.psi_peaks.cpu_some_avg10_max,12.5);
assert.equal(fgSum.psi_peaks.memory_some_avg10_max,3.5);
assert.equal(fgSum.psi_peaks.io_full_avg10_max,1.5);
assert.equal(fgSum.psi_peaks.cpu_some_total_delta_usec,5000);
assert.equal(fgSum.memory_events_max_delta,0);
assert.equal(fgSum.memory_events_oom_kill_delta,0);
assert.equal(fgSum.memory_events_zero_gate,true);
// 8. Edge guards: single-sample gate refusal, single-sample null throttle ratio, and counter regression (5 -> 0 -> 2)
{
 const single=createResourceRecorder({foregroundWindow:{startMs:1000,endMs:2000}});
 single.record({...base,at:1500,monotonic_ms:0,cpu_total:100,cpu_idle:80,cgroup_cpu_usage_usec:1000,cgroup_cpu_nr_periods:10,cgroup_cpu_nr_throttled:2,cgroup_cpu_throttled_usec:10000});
 const s1=single.summary(600000);
 assert.equal(s1.memory_events_zero_gate,false,'single sample must not pass memory_events_zero_gate');
 assert.equal(s1.cgroup_cpu_throttle_ratio,null,'single sample must report null throttle ratio, not 0');
 assert.equal(s1.foreground_cpu_throttle_ratio,null,'single foreground sample must report null throttle ratio, not 0');

 const reg=createResourceRecorder();
 reg.record({...base,monotonic_ms:0,cpu_total:100,cpu_idle:80,cgroup_cpu_usage_usec:1000,cgroup_memory_max_events:5});
 reg.record({...base,monotonic_ms:1000,cpu_total:200,cpu_idle:160,cgroup_cpu_usage_usec:2000,cgroup_memory_max_events:0});
 reg.record({...base,monotonic_ms:2000,cpu_total:300,cpu_idle:240,cgroup_cpu_usage_usec:3000,cgroup_memory_max_events:2});
 const sr=reg.summary(600000);
 assert.equal(sr.counter_regressed,true);
 assert.equal(sr.identity_changed,true);
 assert.equal(sr.memory_events_zero_gate,false);
}
console.log('PASS P1-C dual working set, foreground throttle, PSI peaks, memory.events zero gate, cgroup v2 fixture & isolation');
