import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {runResourceSampler} from './storage-resource-sampler.js';
import {createResourceRecorder} from './storage-load-resources.js';

test('independent resource sampler reads fake cgroup v2 directory on interval and stops cleanly on stop file',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'p003-t5-sampler-test-'));
 try{
  const cg=join(dir,'fake-cgroup','p003-t5-sut-demo.slice');
  mkdirSync(cg,{recursive:true});
  let tick=0;
  const writeState=(t:number)=>{
   writeFileSync(join(cg,'cpu.max'),'50000 100000\n');
   writeFileSync(join(cg,'cpu.stat'),`usage_usec ${t*100000}\nnr_periods ${100+t*10}\nnr_throttled ${t*2}\nthrottled_usec ${t*50000}\n`);
   writeFileSync(join(cg,'memory.current'),`${400_000_000+t*10_000_000}\n`);
   writeFileSync(join(cg,'memory.max'),'805306368\n');
   writeFileSync(join(cg,'memory.peak'),`${450_000_000+t*10_000_000}\n`);
   writeFileSync(join(cg,'memory.events'),'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n');
   writeFileSync(join(cg,'memory.stat'),'anon 250000000\nfile 150000000\nactive_file 50000000\ninactive_file 100000000\nfile_dirty 4096\nfile_writeback 0\npgscan_direct 0\nworkingset_refault_file 0\n');
   writeFileSync(join(cg,'cpu.pressure'),`some avg10=${(1+t*0.5).toFixed(2)} avg60=0.50 avg300=0.10 total=${t*1000}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`);
   writeFileSync(join(cg,'memory.pressure'),`some avg10=0.50 avg60=0.10 avg300=0.00 total=${t*200}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`);
   writeFileSync(join(cg,'io.pressure'),`some avg10=0.25 avg60=0.10 avg300=0.00 total=${t*300}\nfull avg10=0.05 avg60=0.00 avg300=0.00 total=${t*50}\n`);
  };
  writeState(0);

  const outFile=join(dir,'resources.jsonl');
  const readyFile=join(dir,'sampler-ready.json');
  const stopFile=join(dir,'sampler-stop.json');
  const doneFile=join(dir,'sampler-done.json');

  const fakeReadFile=(p:string)=>{
   if(p==='/proc/stat'){
    const t=tick;
    return `cpu  ${100+t*20} 0 ${50+t*10} ${850+t*70} 0 0 0 0 0 0\n`;
   }
   if(p==='/proc/meminfo')return 'MemTotal: 4000000 kB\nMemAvailable: 2000000 kB\n';
   if(p==='/proc/sys/kernel/random/boot_id')return 'boot-test-uuid\n';
   return readFileSync(p,'utf8');
  };

  const stopper=setInterval(()=>{
   tick++;
   writeState(tick);
   if(tick>=3){
    clearInterval(stopper);
    writeFileSync(stopFile,JSON.stringify({stop_at_ms:Date.now()}));
   }
  },60);

  const summary=await runResourceSampler({
   cgroupDir:cg,
   cgroupLabel:'/p003-t5-sut-demo.slice',
   outFile,
   diskPath:dir,
   intervalMs:50,
   readyFile,
   stopFile,
   doneFile,
   receiverPid:4242,
   forceLinuxMock:{
    readFile:fakeReadFile,
    statfs:()=>({bavail:10_000_000,bsize:4096}),
   },
  });
  clearInterval(stopper);

  assert.equal(summary.ok,true);
  assert.ok(summary.samples>=3,`expected >=3 samples, got ${summary.samples}`);
  assert.ok(existsSync(readyFile));
  assert.ok(existsSync(doneFile));
  const ready=JSON.parse(readFileSync(readyFile,'utf8'));
  assert.equal(ready.pid,process.pid);
  assert.equal(ready.cgroup_label,'/p003-t5-sut-demo.slice');

  const lines=readFileSync(outFile,'utf8').trim().split('\n').map(l=>JSON.parse(l));
  assert.equal(lines.length,summary.samples);
  const rec=createResourceRecorder();
  for(const row of lines){
   assert.equal(row.supported,true);
   assert.equal(row.cgroup,'/p003-t5-sut-demo.slice');
   assert.equal(row.pid,4242);
   assert.equal(row.sampler_pid,process.pid);
   assert.equal(row.cgroup_cpu_quota_usec,50000);
   assert.equal(row.cgroup_cpu_period_usec,100000);
   rec.record(row);
  }
  const agg=rec.summary(86400000);
  assert.equal(agg.samples,lines.length);
  assert.equal(agg.memory_events_max_delta,0);
  assert.equal(agg.memory_events_zero_gate,true);
  assert.ok(agg.cgroup_cpu_throttle_ratio!==null&&agg.cgroup_cpu_throttle_ratio>0);
  assert.ok(agg.cgroup_memory_peak_bytes_max!==null&&agg.cgroup_memory_peak_bytes_max>=450_000_000);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('resource sampler handles cgroup ENOENT race cleanly and still writes sampler-done.json',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'p003-t5-sampler-enoent-'));
 try{
  const outFile=join(dir,'resources.jsonl'),doneFile=join(dir,'sampler-done.json');
  const summary=await runResourceSampler({
   cgroupDir:join(dir,'vanished.slice'),
   cgroupLabel:'/vanished.slice',
   outFile,
   doneFile,
   diskPath:dir,
   once:true,
   waitLoadgenRequest:false,
   forceLinuxMock:{
    readFile:()=>{const e=new Error('ENOENT') as NodeJS.ErrnoException;e.code='ENOENT';throw e;},
    statfs:()=>({bavail:1000,bsize:4096}),
   },
  });
  assert.equal(summary.ok,true);
  assert.equal(summary.samples,1);
  assert.ok(existsSync(doneFile));
  const row=JSON.parse(readFileSync(outFile,'utf8').trim());
  assert.equal(row.supported,false);
  assert.match(row.reason,/ENOENT/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
