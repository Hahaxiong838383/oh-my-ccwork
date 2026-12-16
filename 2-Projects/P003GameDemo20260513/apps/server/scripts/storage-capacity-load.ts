/** T5 synthetic loopback harness; no production identities, credentials or endpoints. */
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,appendFileSync,readFileSync,existsSync,realpathSync,renameSync,statfsSync,statSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createHash,randomBytes} from 'node:crypto';
import {serve} from '@hono/node-server';
import {SignJWT} from 'jose';
import {AnalyticsStore} from '../src/analytics/store.js';
import {installRollupPrefixIndex} from '../src/analytics/rollup-index.js';
import {AnalyticsWriter} from '../src/analytics/writer.js';
import {AnalyticsCheckpointer} from '../src/analytics/checkpointer.js';
import {createAnalyticsApp} from '../src/analytics/index.js';
import {ArkStore} from '../src/ark/store.js';
import {createArkRoutes} from '../src/ark/routes.js';
import {installArkHistoryIndexes} from '../src/ark/history-indexes.js';
import {loadDatabaseCounts} from '../deploy/analytics-smoke-and-load.mjs';
import {createLoadHealthRecorder} from './storage-load-health.js';
import {createStreamingAccounting,analyseRequests,readJsonl} from './storage-load-ledger.js';
import {linuxResources,createResourceRecorder,parseProcCgroupV2,verifyExternalCgroupIsolation} from './storage-load-resources.js';
import {soakPlan} from './storage-soak-schedule.js';
import {startSharedQuery} from './storage-shared-query-client.js';
import {sqlProfiler} from './storage-sql-profile.js';
import {startArkProducer} from './storage-ark-producer.js';
import {prepareBaseDatabase,resolveHarnessPolicy,type BaseDbMetadata} from './storage-base-db.js';
import {summarizeQuerySamples,type QuerySampleRecord} from './storage-load-stats.js';
import {ANALYTICS_WAL_MAX_BYTES,validateWalMaxBytes} from '../src/analytics/sqlite-policy.mjs';

const mode=process.argv[2],root=resolve(process.argv[3]??'');
assert.ok(['run','client'].includes(mode),'run|client');
assert.ok(root.includes('p003-t5-')&&!root.includes('/server/data'),'synthetic directory required');
const configPath=join(root,'config.json');
const sleep=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms));
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const number=(v:string|undefined,fallback:number,min:number,max:number)=>{const n=Number(v??fallback);assert.ok(Number.isSafeInteger(n)&&n>=min&&n<=max,'invalid numeric parameter');return n;};
const writeJsonAtomic=(filePath:string,value:unknown,modeBits=0o600)=>{const tmp=`${filePath}.${process.pid}.tmp`;writeFileSync(tmp,JSON.stringify(value,null,2),{mode:modeBits});renameSync(tmp,filePath);};
const isPidAlive=(pid:number)=>{if(!Number.isSafeInteger(pid)||pid<=0)return false;try{process.kill(pid,0);return true;}catch(e:any){return e?.code==='EPERM';}};

async function waitForJsonFile<T=any>(filePath:string,timeoutMs:number,label:string,checkAlive?:{pid:number;name:string}):Promise<T>{
 const deadline=Date.now()+timeoutMs;
 while(!existsSync(filePath)){
  if(checkAlive&&!isPidAlive(checkAlive.pid))throw new Error(`external ${checkAlive.name} (pid=${checkAlive.pid}) exited before writing ${label}`);
  assert(Date.now()<deadline,`timed out waiting for ${label} (${filePath})`);
  await sleep(100);
 }
 return JSON.parse(readFileSync(filePath,'utf8')) as T;
}

if(mode==='run'){
 const soak=soakPlan(process.env,Date.now());
 const policy=resolveHarnessPolicy(process.env,soak);
 let runMono=performance.now();
 assert.ok(!existsSync(root),'never reuse or overwrite a run');mkdirSync(root,{recursive:true,mode:0o700});assert.equal(realpathSync(root),root,'resolve parent symlinks first');
 let store:AnalyticsStore|undefined,writer:AnalyticsWriter|undefined,checkpointer:AnalyticsCheckpointer|undefined,ark:ArkStore|undefined;
 let server:ReturnType<typeof serve>|undefined,queryService:Awaited<ReturnType<typeof startSharedQuery>>|undefined;
 let timer:ReturnType<typeof setInterval>|undefined,maintenanceTimer:ReturnType<typeof setInterval>|null=null;
 let firstMaintenance:ReturnType<typeof setTimeout>|undefined,backupTimer:ReturnType<typeof setTimeout>|undefined,backupPromise:Promise<number|null>|undefined;
 let arkProducer:ReturnType<typeof startArkProducer>|null=null,arkPromise:Promise<void>|null=null,archivePromise:Promise<void>|null=null;
 const children=new Set<ReturnType<typeof spawn>>();
 let monitoring=false,soakStop=false;
 try{
 const config:Record<string,any>={
  devices:number(process.env.T5_DEVICES,50,1,1000),
  events:number(process.env.T5_EVENTS,6000,1,60000),
  batch:number(process.env.T5_BATCH,200,1,200),
  seed:number(process.env.T5_SEED,17,1,2147483647),
  deadline_ms:number(process.env.T5_DEADLINE_MS,3600000,1000,172800000),
  maintenance:process.env.T5_MAINTENANCE==='1',
  backup:process.env.T5_BACKUP==='1',
  covering_index:process.env.T5_COVERING_INDEX==='1',
  ark_history_indexes:process.env.T5_ARK_HISTORY_INDEXES==='1',
  rollup_prefix_index:process.env.T5_ROLLUP_PREFIX_INDEX==='1',
  synthetic:true,
  started_ms:Date.now(),
  ...policy,
 };
 const productionScheduling=process.env.T5_DIAGNOSTIC_SCHEDULING==='production';
 if(process.env.T5_DIAGNOSTIC_SCHEDULING!==undefined){
  assert(productionScheduling&&process.platform==='linux'&&(soak?.preflight||soak?.fullDay)&&process.env.T5_PROFILE_SQL==='1','configured scheduling requires a Linux profiled real-cadence run');
  const stat=readFileSync('/proc/self/stat','utf8'),fields=stat.slice(stat.lastIndexOf(')')+2).split(/\s+/);
  assert.equal(Number(fields[16]),0,'match the observed production receiver nice=0');
  assert(existsSync('/usr/bin/ionice')&&existsSync('/usr/bin/nice'));
 }
 Object.assign(config,{scheduling_diagnostic:productionScheduling?'foreground_nice0_background_nice10_be7':null});
 if(soak?.fullDay||soak?.preflight)assert(config.devices===50&&config.events===6000&&config.batch===200&&config.deadline_ms===3600000&&config.maintenance&&config.backup&&config.ark_history_indexes&&config.rollup_prefix_index&&!config.covering_index,'real cadence requires fixed 50x6000 workload, 1h daily deadline and candidate indexes');
 Object.assign(config,{soak,continuous_ark:!!soak,receiver_pid:process.pid});
 writeJsonAtomic(configPath,config);
 process.env.DEVICES_DB_PATH=join(root,'devices.db');
 const subjects=Array.from({length:config.devices},(_,i)=>'BJP003999999'+String(i+1).padStart(8,'0'));
 const identities=subjects.map((sn,i)=>({sn,account_id:'t5-synthetic-'+i,epoch:1}));
 const secret=randomBytes(32).toString('hex'),path=join(root,'analytics.db');
 let baseDbMeta:BaseDbMetadata|null=null;
 if(policy.base_db_path){
  baseDbMeta=await prepareBaseDatabase({sourcePath:policy.base_db_path,targetPath:path,minRows:policy.base_db_min_rows});
 }
 Object.assign(config,{base_db:baseDbMeta});
 writeJsonAtomic(configPath,config);
 store=new AnalyticsStore(path);
 const analyticsStore=store;
 // Experiment on a newly-created or copied synthetic DB only, before any writer starts.
 // No automatic index migration is added to production service startup.
 if(config.covering_index)store.db.exec('CREATE INDEX t5_experiment_cover ON analytics_rollup_fact(dimension,day,device_key,received_at_ms,id_digest,event_name,session_digest,clock_suspicious,semantic_json)');
 if(config.ark_history_indexes)installArkHistoryIndexes(store.db);
 if(config.rollup_prefix_index)installRollupPrefixIndex(store.db);
 // Match startAnalyticsServer's foreground connection; only the separate writer
 // may mutate Analytics. A generic AnalyticsStore defaults to a 64MiB writer cache.
 const genericReaderDiagnostic=process.env.T5_DIAGNOSTIC_GENERIC_READER==='1';
 if(genericReaderDiagnostic)assert(process.env.T5_PROFILE_SQL==='1'&&soak?.preflight,'generic reader allowed only in profiled diagnostic preflight, never full-day acceptance');
 else store.db.exec('PRAGMA query_only=ON; PRAGMA cache_size=-8192; PRAGMA shrink_memory');
 assert.equal(store.db.prepare('PRAGMA query_only').get()!.query_only,genericReaderDiagnostic?0:1);
 assert.equal(store.db.prepare('PRAGMA cache_size').get()!.cache_size,genericReaderDiagnostic?-65536:-8192);
 Object.assign(config,{reader_query_only:!genericReaderDiagnostic,reader_cache_kib:genericReaderDiagnostic?65536:8192,generic_reader_diagnostic:genericReaderDiagnostic});
 const earlyReclaim=process.env.T5_DIAGNOSTIC_WAL_RECLAIM==='64MiB';
 if(process.env.T5_DIAGNOSTIC_WAL_RECLAIM!==undefined)assert(earlyReclaim&&process.env.T5_PROFILE_SQL==='1'&&soak?.preflight,'WAL target experiment requires a profiled diagnostic preflight');
 // Production passes this SAME value to the HTTP gate and checkpointer. Keep
 // the old split-threshold experiment separate; it is not a deployable profile.
 const walMax=validateWalMaxBytes(Number(process.env.ANALYTICS_WAL_MAX_BYTES??ANALYTICS_WAL_MAX_BYTES));
 assert(!earlyReclaim||process.env.ANALYTICS_WAL_MAX_BYTES===undefined,'do not combine diagnostic and production WAL settings');
 const reclaimTarget=earlyReclaim?64*1024**2:walMax;
 Object.assign(config,{checkpoint_reclaim_target_bytes:reclaimTarget,writer_wal_hard_limit_bytes:walMax,production_wal_configuration:!earlyReclaim});
 writeJsonAtomic(configPath,config);
 writer=new AnalyticsWriter(path);checkpointer=new AnalyticsCheckpointer(path,{runExclusive:run=>writer!.withCheckpoint(run),walMaxBytes:reclaimTarget});
 ark=new ArkStore(join(root,'ark.db'),undefined,()=>({enabled:true,limitBytes:8*1024**3,reserveBytes:4.5*1024**3,freeBytes:Number(statfsSync(root).bavail)*Number(statfsSync(root).bsize)}));
 const analyticsWriter=writer,analyticsCheckpointer=checkpointer,arkDbStore=ark;
 // Preserve the original exception/HTTP result; isolate SQLite BUSY from other
 // causes of the deliberately generic public 503 without recording any payload.
 const acceptArk=ark.accept.bind(ark);
 ark.accept=(...args:Parameters<ArkStore['accept']>)=>{try{return acceptArk(...args);}catch(error){
  const e=error as {name?:string;code?:string;errcode?:number};
  appendFileSync(join(root,'ark-accept-errors.jsonl'),JSON.stringify({at_ms:Date.now(),name:e.name??null,code:e.code??null,sqlite_code:e.errcode??null})+'\n');throw error;
 }};
 for(const id of identities)ark.authorize(id,config.started_ms-1000);
 if(soak)ark.db.exec('PRAGMA query_only=ON'); // Only the existing Brain child accepts snapshots.
 writeFileSync(join(root,'control.json'),'{"enabled":true}',{mode:0o600});
 const deadline=Date.now()+30000;while(!writer.ready){assert.ok(Date.now()<deadline,'writer readiness timeout');await sleep(10);}checkpointer.start();
 const reader={arkDeviceKey:hash,readArkAuthorization:(sn:string)=>{const id=identities.find(i=>i.sn===sn),g=id&&ark.grant(id);return id&&g?{...id,not_before_ms:g.not_before_ms}:null;},readCredentialState:()=>({binding:null,revokedThroughSec:null}),acceptsCredential:()=>true,readiness:()=>true,readAnalyticsDeviceContext:(sn:string)=>({deviceKey:hash(sn),active:subjects.includes(sn),uploadEnabled:true,uploadHourCst:23})};
 if(process.env.T5_ARK_SINGLE_WRITER==='1')assert(soak,'single writer requires the persistent Brain topology');
 const minBatchIntervalMs=number(process.env.T5_MIN_BATCH_INTERVAL_MS,0,0,5000);
 Object.assign(config,{min_batch_interval_ms:minBatchIntervalMs});writeJsonAtomic(configPath,config);
 const app=createAnalyticsApp({store:analyticsStore,writer:analyticsWriter,reader,minBatchIntervalMs,walMaxBytes:walMax,authSecret:secret,internalSecret:secret,controlPath:join(root,'control.json'),allowSubjects:subjects,checkpointStatus:()=>analyticsCheckpointer.status()});
 if(!soak)app.route('/t5/ark',createArkRoutes({store:()=>arkDbStore,runtime:()=>({identity:(sn:string)=>identities.find(i=>i.sn===sn)??null} as any),secret:()=>secret,ceiling:()=>subjects,acceptsCredential:()=>true,isAdmin:()=>false}));
 const profile=process.env.T5_PROFILE_SQL==='1'?sqlProfiler([{name:'analytics',db:analyticsStore.db},{name:'ark',db:arkDbStore.db}],sample=>appendFileSync(join(root,'sql-query-profile.jsonl'),JSON.stringify(sample)+'\n')):null;
 server=serve({fetch:async request=>{const respond=async()=>{const start=performance.now(),receivedAt=Date.now(),response=await app.fetch(request);if(new URL(request.url).pathname==='/internal/analytics/ark-summary'){
  const ms=performance.now()-start;response.headers.set('X-T5-Service-Ms',String(ms));response.headers.set('X-T5-Receiver-Pid',String(process.pid));
  appendFileSync(join(root,'shared-reader.jsonl'),JSON.stringify({received_at_ms:receivedAt,done_at_ms:Date.now(),query_id:request.headers.get('X-T5-Query-Id'),ms,status:response.status,receiver_pid:process.pid})+'\n');
 }return response;};return profile&&new URL(request.url).pathname==='/internal/analytics/ark-summary'?profile.run(request.headers.get('X-T5-Query-Id')??'missing',respond):respond();},hostname:'127.0.0.1',port:0});if(!server.listening)await once(server,'listening');
 const httpServer=server;
 const tokens=await Promise.all(subjects.map(sn=>new SignJWT({kind:'p003-device'}).setSubject(sn).setProtectedHeader({alg:'HS256'}).setIssuedAt().setExpirationTime('48h').sign(new TextEncoder().encode(secret))));
 writeJsonAtomic(join(root,'client-private.json'),{url:'http://127.0.0.1:'+(httpServer.address() as any).port,tokens});
 const resources=createResourceRecorder(),maintenance:any[]=[],health=createLoadHealthRecorder(sample=>appendFileSync(join(root,'health.jsonl'),JSON.stringify(sample)+'\n'));let maintaining=false;let maintenanceError:unknown;
 const launch=(args:string[],name:string,env=process.env)=>new Promise<number|null>(done=>{
  const background=productionScheduling&&args.some(a=>['scripts/analytics-rollup.ts','scripts/storage-backup-job.py','scripts/storage-ark-export.py'].includes(a));
  if(process.env.T5_ARK_EXPORT_SQL_PROFILE==='1'&&args.includes('scripts/storage-ark-export.py'))args=[...args.map(a=>a==='scripts/storage-ark-export.py'?'scripts/storage-ark-export-profile.py':a),'--profile',join(root,name+'.sql.json')];
  const command=background?['/usr/bin/ionice','-c','2','-n','7','/usr/bin/nice','-n','10',...args]:args;
  const p=spawn(command[0],command.slice(1),{cwd:process.cwd(),env,stdio:['ignore','pipe','pipe']});children.add(p);
  if(productionScheduling)appendFileSync(join(root,'scheduling-launches.jsonl'),JSON.stringify({at_ms:Date.now(),pid:p.pid,name,background,requested_nice:background?10:0,requested_ioprio:background?'best-effort:7':'inherited'})+'\n');
  p.stdout.on('data',x=>appendFileSync(join(root,name+'.stdout'),x));p.stderr.on('data',x=>appendFileSync(join(root,name+'.stderr'),x));p.once('error',e=>appendFileSync(join(root,name+'.stderr'),e.message));p.once('close',code=>{children.delete(p);done(code);});
 });
 if(soak)queryService=await startSharedQuery(root,'http://127.0.0.1:'+(httpServer.address()as any).port,secret);
 const queryReports:any[]=[];
 const readExternalArkRounds=()=>{
  for(const name of ['ark-producer-result.json','ark-producer-progress.json']){
   const p=join(root,name);
   if(existsSync(p)){try{const d=JSON.parse(readFileSync(p,'utf8'));if(Number.isSafeInteger(d.rounds))arkRounds=Math.max(arkRounds,d.rounds);}catch{}}
  }
  return arkRounds;
 };
 const maintain=async()=>{if(maintaining)return;maintaining=true;const start=Date.now();try{
  if(policy.loadgen==='external')readExternalArkRounds();
  const queryName='mixed-query-'+start;
  const query=soak&&policy.query_mode==='closed'&&arkRounds>0?queryService!.query(queryName).catch(error=>{appendFileSync(join(root,queryName+'.stderr'),String(error));return 1;}):null;
  const code=await launch([process.execPath,'--import','tsx','scripts/analytics-rollup.ts'],'maintenance-'+start,{...process.env,ANALYTICS_DB_PATH:path}),rollupDone=Date.now();
  if(query){const exit=await query;queryReports.push({start,done:Date.now(),name:queryName,exit,result:existsSync(join(root,queryName+'.json'))?JSON.parse(readFileSync(join(root,queryName+'.json'),'utf8')):null});assert.equal(exit,0,'mixed Ark reader failed');}
  const summaries=[];for await(const row of readJsonl(join(root,'maintenance-'+start+'.stdout')))summaries.push(row);assert.equal(summaries.length,1,'one maintenance report required');maintenance.push({start,done:Date.now(),rollup_done:rollupDone,code,report:summaries[0]});
 }catch(error){maintenanceError??=error;maintenance.push({start,done:Date.now(),error:String(error)});}finally{maintaining=false;}};
 let monitorError:unknown;
 const monitor=async()=>{if(monitoring)return;monitoring=true;let sample:any;try{const t=performance.now(),r=await fetch('http://127.0.0.1:'+(server.address() as any).port+'/ready',{signal:AbortSignal.timeout(5000)});sample={at:Date.now(),status:r.status,ms:performance.now()-t,...await r.json()};}catch(e){sample={at:Date.now(),error:String(e)};}finally{try{
  if(policy.loadgen==='embedded'){
   const resource={...linuxResources(root),monotonic_ms:performance.now(),at:Date.now()};
   appendFileSync(join(root,'resources.jsonl'),JSON.stringify(resource)+'\n');
   resources.record(resource);
  }
  health.record(sample);
 }catch(e){monitorError=e;}finally{monitoring=false;}}};
 timer=setInterval(()=>void monitor(),soak?.monitorIntervalMs??1000);maintenanceTimer=config.maintenance?setInterval(()=>void maintain(),soak?.maintenanceIntervalMs??300000):null;
 if(config.maintenance)firstMaintenance=setTimeout(()=>void maintain(),2000);
 if(config.backup&&!soak)backupTimer=setTimeout(()=>{backupPromise=launch(['python3','scripts/storage-backup-job.py','--database',path,'--root',join(root,'spool')],'backup');},5000);
 const before=loadDatabaseCounts(analyticsStore.db);
 let arkRounds=0,dailyStarted=0,dailyFinished=0,firstAckMs=0,backupEligible=false,archiving=false,soakError:unknown;
 let cgroupIsolation:Record<string,unknown>|null=null;
 let externalClientPid=0,externalProducerPid=0,externalSamplerPid=0;
 let openQueryStart:{exit:number;started_at_ms:number;file:string}|null=null;
 let openQueryStop:{exit:number;summary:any}|null=null;
 const archiveReports:any[]=[];
 // Same test endpoints and existing exporter/Backup API. No production timer is installed.
 async function archiveCycle(){
  while(archiving)await sleep(20);archiving=true;try{
  const began=Date.now(),exportExit=await launch(['python3','scripts/storage-ark-export.py',...(process.env.T5_ARK_SINGLE_WRITER==='1'?['--require-owner']:[]),'--db',join(root,'ark.db'),'--root',join(root,'spool')],'ark-export-'+began,process.env.T5_ARK_SINGLE_WRITER==='1'?{...process.env,ARK_ARCHIVE_CONTROL_URL:queryService!.arkControlUrl,ARK_ARCHIVE_CONTROL_SECRET:secret}:process.env);
  assert.equal(exportExit,0,'Ark export failed');
  let backupExit:number|null=null,backupReport:any=null,backupStarted:number|null=null,backupFinished:number|null=null;
  if(config.backup&&dailyStarted&&backupEligible){backupStarted=Date.now();backupExit=await launch(['python3','scripts/storage-backup-job.py','--database',path,'--root',join(root,'spool')],'backup-'+began);backupFinished=Date.now();assert.equal(backupExit,0,'daily backup job failed');backupReport=JSON.parse(readFileSync(join(root,'backup-'+began+'.stdout'),'utf8'));}
  const report={began,done:Date.now(),exportExit,backupExit,backupReport,backupStarted,backupFinished};archiveReports.push(report);appendFileSync(join(root,'archive-cycles.jsonl'),JSON.stringify(report)+'\n');
  }finally{archiving=false;}
 }
 async function archiveLoop(){
  while(!soakStop&&performance.now()-runMono<soak!.durationMs){await archiveCycle();const next=performance.now()+soak!.maintenanceIntervalMs;while(!soakStop&&performance.now()<next&&performance.now()-runMono<soak!.durationMs)await sleep(1000);}
 }
 await monitor();runMono=performance.now();
 arkProducer=soak&&policy.loadgen==='embedded'?startArkProducer({root,url:queryService!.arkUrl,brainPid:queryService!.brainPid,tokens,startedMs:config.started_ms,durationMs:soak.durationMs,intervalMs:soak.arkIntervalMs},n=>{arkRounds=n;}):null;
 arkPromise=arkProducer?.promise.catch(e=>{soakError??=e;})??null;
 archivePromise=soak?archiveLoop().catch(e=>{soakError??=e;}):null;
 const assertExternalPeersAlive=(opts:{checkClient?:boolean}={})=>{
  if(policy.loadgen!=='external')return;
  if(externalSamplerPid&&!existsSync(join(root,'sampler-done.json'))&&!isPidAlive(externalSamplerPid))throw new Error(`external resource-sampler (pid=${externalSamplerPid}) exited unexpectedly`);
  if(soak&&externalProducerPid){
   const prodResPath=join(root,'ark-producer-result.json');
   if(existsSync(prodResPath)){
    const r=JSON.parse(readFileSync(prodResPath,'utf8'));
    if(!r.ok)throw new Error('external Ark producer failed: '+String(r.error??'unknown'));
   }else if(!isPidAlive(externalProducerPid)){
    throw new Error(`external ark-producer-cli (pid=${externalProducerPid}) exited unexpectedly`);
   }
  }
  if(opts.checkClient&&externalClientPid&&!existsSync(join(root,'client-result.json'))&&!isPidAlive(externalClientPid))throw new Error(`external capacity-client (pid=${externalClientPid}) exited unexpectedly`);
 };
  if(policy.loadgen==='external'){
   const selfCgroup=process.platform==='linux'?parseProcCgroupV2(readFileSync('/proc/self/cgroup','utf8')):null;
   const loadgenRequest={
    version:1,
    loadgen:'external',
    root,
    receiver_pid:process.pid,
    receiver_cgroup:selfCgroup,
    sut_slice:policy.sut_slice,
    sut_cgroup:policy.sut_cgroup,
    url:'http://127.0.0.1:'+(server.address() as any).port,
    tokens_file:join(root,'client-private.json'),
    started_ms:config.started_ms,
    daily_delay_ms:soak?.dailyDelayMs??0,
    daily_start_signal_file:join(root,'daily-start.json'),
    duration_ms:soak?.durationMs??config.deadline_ms,
    continuous_ark:Boolean(soak),
    ark:soak?{
     url:queryService!.arkUrl,
     brain_pid:queryService!.brainPid,
     interval_ms:soak.arkIntervalMs,
     duration_ms:soak.durationMs,
     ready_file:join(root,'ark-producer-ready.json'),
     stop_file:join(root,'ark-producer-stop.json'),
     progress_file:join(root,'ark-producer-progress.json'),
     result_file:join(root,'ark-producer-result.json'),
    }:null,
    client:{ready_file:join(root,'client-ready.json'),result_file:join(root,'client-result.json')},
    sampler:{ready_file:join(root,'sampler-ready.json'),stop_file:join(root,'sampler-stop.json'),done_file:join(root,'sampler-done.json'),output_file:join(root,'resources.jsonl'),interval_ms:1000},
   };
   writeJsonAtomic(join(root,'loadgen-request.json'),loadgenRequest);
   const readyTimeoutMs=number(process.env.T5_EXTERNAL_READY_TIMEOUT_MS,60000,1000,600000);
   const clientReady=await waitForJsonFile<{pid:number}>(join(root,'client-ready.json'),readyTimeoutMs,'client-ready.json');
   externalClientPid=clientReady.pid;
   assert(Number.isSafeInteger(externalClientPid)&&externalClientPid>0&&externalClientPid!==process.pid,'valid external client pid required');
   const samplerReady=await waitForJsonFile<{pid:number}>(join(root,'sampler-ready.json'),readyTimeoutMs,'sampler-ready.json');
   externalSamplerPid=samplerReady.pid;
   assert(Number.isSafeInteger(externalSamplerPid)&&externalSamplerPid>0&&externalSamplerPid!==process.pid,'valid external sampler pid required');
   if(soak){
    const producerReady=await waitForJsonFile<{pid:number}>(join(root,'ark-producer-ready.json'),readyTimeoutMs,'ark-producer-ready.json');
    externalProducerPid=producerReady.pid;
    assert(Number.isSafeInteger(externalProducerPid)&&externalProducerPid>0&&externalProducerPid!==process.pid,'valid external Ark producer pid required');
   }
   if(process.platform==='linux'){
    const peers=[
     {role:'client',pid:externalClientPid,cgroup:parseProcCgroupV2(readFileSync(`/proc/${externalClientPid}/cgroup`,'utf8'))},
     {role:'sampler',pid:externalSamplerPid,cgroup:parseProcCgroupV2(readFileSync(`/proc/${externalSamplerPid}/cgroup`,'utf8'))},
     ...(soak?[{role:'producer',pid:externalProducerPid,cgroup:parseProcCgroupV2(readFileSync(`/proc/${externalProducerPid}/cgroup`,'utf8'))}]:[]),
    ];
    cgroupIsolation=verifyExternalCgroupIsolation({selfCgroup:selfCgroup!,configuredSutCgroup:policy.sut_cgroup,peers});
   }else{
    assert(!(soak?.preflight||soak?.fullDay),'preflight and fullDay require Linux cgroup v2 isolation verification');
    cgroupIsolation={checked:false,platform:process.platform,reason:'non-linux_no_proc_cgroup',sut_pid:process.pid,client_pid:externalClientPid,producer_pid:externalProducerPid||null,sampler_pid:externalSamplerPid};
   }
   Object.assign(config,{cgroup_isolation:cgroupIsolation});
   writeJsonAtomic(configPath,config);
  }

  if(soak&&policy.query_mode==='open'){
   // Wait until round 0 of Ark snapshots lands so preview() validates against real snapshots from sample 0.
   const round0Deadline=Date.now()+60000;
   while(arkRounds<1){
    if(policy.loadgen==='external'){
     readExternalArkRounds();
     if(existsSync(join(root,'ark-producer-result.json'))){
      const r=JSON.parse(readFileSync(join(root,'ark-producer-result.json'),'utf8'));
      if(!r.ok)throw new Error('external Ark producer failed before round 0: '+String(r.error));
      if(Number.isSafeInteger(r.rounds))arkRounds=Math.max(arkRounds,r.rounds);
     }
     if(arkRounds<1&&!isPidAlive(externalProducerPid))throw new Error('external Ark producer exited before completing round 0');
    }
    if(soakError)throw soakError;
    if(monitorError)throw monitorError;
    assert(Date.now()<round0Deadline,'timed out waiting for Ark producer round 0 before starting open-loop queries');
    await sleep(50);
   }
   openQueryStart=await queryService!.startOpen({
    name:'open-query',
    ratePerSec:policy.query_rate_per_sec,
    seed:config.seed,
    maxConcurrency:policy.query_max_concurrency,
   });
   assert.equal(openQueryStart.exit,0,'failed to start open-loop query session');
  }

  if(soak)while(performance.now()-runMono<soak.dailyDelayMs){if(soakError)throw soakError;if(monitorError)throw monitorError;assertExternalPeersAlive({checkClient:true});await sleep(1000);}
  dailyStarted=Date.now();
  let clientEnded=false;
  let clientTaskError:unknown=null;
  let clientTask:Promise<number|null>;
  if(policy.loadgen==='embedded'){
   resources.markForegroundStart();
   clientTask=launch([process.execPath,'--import','tsx','scripts/storage-capacity-client.ts',root],'client').finally(()=>{clientEnded=true;});
  }else{
   writeJsonAtomic(join(root,'daily-start.json'),{daily_started_ms:dailyStarted});
   const clientResultFile=join(root,'client-result.json');
   clientTask=(async()=>{
    try{
     const r=await waitForJsonFile<{failures?:unknown[]}>(clientResultFile,config.deadline_ms+120000,'client-result.json',{pid:externalClientPid,name:'capacity-client'});
     return Array.isArray(r.failures)&&r.failures.length>0?1:0;
    }catch(e){
     clientTaskError=e;
     return 1;
    }finally{clientEnded=true;}
   })();
  }
  if(soak){
   const completedFile=join(root,'completed.jsonl');
   while(!(existsSync(completedFile)&&statSync(completedFile).size>0)&&!clientEnded){if(soakError)throw soakError;assertExternalPeersAlive();await sleep(50);}
   if(clientTaskError)throw clientTaskError;
   assert(existsSync(completedFile)&&statSync(completedFile).size>0,'daily never produced a real ACK');firstAckMs=Date.now();backupEligible=true;
   // Bind overlap to actual work, not the random phase of the five-minute timers.
   while(maintaining)await sleep(20);await Promise.all([maintain(),archiveCycle()]);
  }
  const code=await clientTask;dailyFinished=Date.now();
  if(clientTaskError)throw clientTaskError;
  if(policy.loadgen==='embedded')resources.markForegroundEnd();
  if(soak){
   while(performance.now()-runMono<soak.durationMs){if(soakError)throw soakError;if(monitorError)throw monitorError;assertExternalPeersAlive();await sleep(1000);}
   soakStop=true;
   if(policy.loadgen==='embedded'){
    arkProducer?.stop();await arkPromise;
   }else{
    writeJsonAtomic(join(root,'ark-producer-stop.json'),{stop_at_ms:Date.now()});
    const arkRes=await waitForJsonFile<{ok:boolean;rounds:number;error?:string}>(join(root,'ark-producer-result.json'),60000,'ark-producer-result.json',{pid:externalProducerPid,name:'ark-producer-cli'});
    assert.equal(arkRes.ok,true,'external Ark producer failed: '+String(arkRes.error??'unknown'));
    arkRounds=arkRes.rounds;
   }
   await archivePromise;if(soakError)throw soakError;
   await archiveCycle();
   if(soak.fullDay){
    const drainDeadline=performance.now()+3600000;
    while(Number(ark.db.prepare('SELECT pending_records FROM ark_archive_stats').get()!.pending_records)>0||!archiveReports.some(r=>r.backupReport?.last_offsite_backup_ms)){
     assert(performance.now()<drainDeadline,'real-day NAS drain deadline exceeded; no synthetic ACK');
     if(monitorError)throw monitorError;await sleep(30000);await archiveCycle();
    }
    const completed=ark.db.prepare("SELECT SUM(record_count) n FROM ark_archive_batch WHERE state='complete'").get();assert.equal(Number(completed!.n),arkRounds*config.devices,'source receipt accounting');
   }
  }
  if(openQueryStart){
   openQueryStop=await queryService!.stopOpen();
  }
  if(firstMaintenance)clearTimeout(firstMaintenance);if(backupTimer)clearTimeout(backupTimer);if(maintenanceTimer)clearInterval(maintenanceTimer);
  while(maintaining)await sleep(100);if(config.maintenance)await maintain();
  const backupCode=backupPromise?await backupPromise:null;
  clearInterval(timer);while(monitoring)await sleep(10);await monitor();if(monitorError)throw monitorError;
  if(policy.loadgen==='external'){
   writeJsonAtomic(join(root,'sampler-stop.json'),{stop_at_ms:Date.now()});
   const samplerDeadline=Date.now()+15000;
   while(!existsSync(join(root,'sampler-done.json'))&&isPidAlive(externalSamplerPid)&&Date.now()<samplerDeadline)await sleep(100);
  }
  if(!existsSync(join(root,'client-result.json'))){writeFileSync(join(root,'FAILURE.json'),JSON.stringify({stage:'client',exit:code,stderr_file:'client.stderr'}));throw new Error('client failed before result; inspect client.stderr');}
  const client=JSON.parse(readFileSync(join(root,'client-result.json'),'utf8'));assert.equal(client.evidence_version,3,'streamed client evidence required');
  const accounting=createStreamingAccounting({...config,prefix:client.prefix} as any);
  for await(const b of readJsonl(join(root,'completed.jsonl')))accounting.record(b);
  const prunedEvents=maintenance.reduce((sum,m)=>sum+Number(m.report?.pruned?.events??0),0);
  const integrity=accounting.report(store.db,before,client.failures,{prunedEvents});
  const requests=await analyseRequests(join(root,'requests.jsonl'),join(root,'request-analysis.db'),config as any);
  let firstRequest=Infinity,lastRequest=0;
  for await(const request of readJsonl(join(root,'requests.jsonl'))){
   assert(Number.isSafeInteger(request.sent_at_ms)&&Number.isSafeInteger(request.finished_at_ms));
   firstRequest=Math.min(firstRequest,request.sent_at_ms);lastRequest=Math.max(lastRequest,request.finished_at_ms);
  }
  let resourceSummary:ReturnType<typeof resources.summary>;
  if(policy.loadgen==='external'){
   assert(existsSync(join(root,'resources.jsonl')),'external resource sampler output resources.jsonl missing');
   const extRec=createResourceRecorder({
    foregroundWindow:{startMs:Number.isFinite(firstRequest)?firstRequest:dailyStarted,endMs:lastRequest||dailyFinished},
   });
   for await(const row of readJsonl(join(root,'resources.jsonl')))extRec.record(row);
   resourceSummary=extRec.summary(86400000);
  }else{
   resourceSummary=resources.summary(86400000);
  }
  const evidenceConsistent=requests.attempts===client.attempts&&requests.successes===client.completed_batches&&accounting.totals().batches===client.completed_batches;
  const arkRows=identities.map((id,i)=>{const current=ark.current(id);return {actor:i,correct:current?.snapshot.wallets.family_coin===(soak?arkRounds-1+i:100+i)&&current?.snapshot.inventory['M-CARD-001']===i%4&&(!soak||current?.snapshot.wallets.stardust===null),source_mode:current?.snapshot.source_mode};});
  const dirty=Number(store.db.prepare('SELECT count(*) n FROM analytics_dirty_day').get()!.n);
  const ackRejectGate=policy.max_reject_ratio===null?null:requests.reject_ratio<=policy.max_reject_ratio;
  const ackE2eGate=Boolean(requests.successes&&requests.e2e_p95!==null&&requests.e2e_p95<=500&&requests.e2e_p99!==null&&requests.e2e_p99<=2000);
  const result={
   stage:'T5_INCREMENTAL_LOAD_NOT_FULL_ACCEPTANCE',
   evidence_version:4,
   synthetic:true,
   config,
   cgroup_isolation:cgroupIsolation,
   node:process.version,
   platform:process.platform,
   client_exit:code,
   integrity,
   ark:arkRows,
   maintenance,
   maintenance_error:maintenanceError?String(maintenanceError):null,
   backup_exit:backupCode,
   checkpoint:checkpointer.status(),
   dirty_days:dirty,
   acks:requests,
   ack_gates:{e2e_latency_gate:ackE2eGate,reject_ratio_gate:ackRejectGate,max_reject_ratio:policy.max_reject_ratio},
   evidence_consistent:evidenceConsistent,
   health:health.recent(),
   health_summary:health.summary(),
   resources:resourceSummary,
   duration_ms:client.duration_ms,
  };
  writeFileSync(join(root,'RESULT.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify({root,complete:integrity.complete,acks:{attempts:requests.attempts,successes:requests.successes,reject_ratio:requests.reject_ratio,e2e_p95:requests.e2e_p95,e2e_p99:requests.e2e_p99,attempt_success_p95:requests.attempt_success_p95,attempt_success_p99:requests.attempt_success_p99,actor_drain_max_ms:requests.actor_drain_max_ms,actor_drain_p95_ms:requests.actor_drain_p95_ms},ark_correct:arkRows.filter(x=>x.correct).length,seconds:client.duration_ms/1000}));
  if(soak){
   const querySamples:QuerySampleRecord[]=[];
   const pushCompact=(row:any,cycleName?:string)=>{
    assert(querySamples.length<250000,'bounded query evidence');
    querySamples.push({
     scheduled_at_ms:row.scheduled_at_ms??row.sent_at_ms??row.at_ms??null,
     sent_at_ms:row.sent_at_ms??null,
     done_at_ms:row.done_at_ms??row.at_ms??null,
     at_ms:row.at_ms??null,
     ms:row.ms??null,
     scheduled_to_done_ms:row.scheduled_to_done_ms??row.ms??null,
     send_to_done_ms:row.send_to_done_ms??row.ms??null,
     skipped_overload:Boolean(row.skipped_overload),
     correct:Boolean(row.correct),
     status:row.status??null,
     body_complete:Boolean(row.body_complete),
     receiver_pid:row.receiver_pid??null,
     cycle:cycleName??row.cycle??null,
    });
   };
   if(policy.query_mode==='open'){
    const openFile=join(root,'open-query.jsonl');
    if(existsSync(openFile))for await(const row of readJsonl(openFile))pushCompact(row);
   }else{
    for(const report of queryReports)if(existsSync(join(root,report.name+'.jsonl')))for await(const row of readJsonl(join(root,report.name+'.jsonl')))pushCompact(row,report.name);
   }
   const phaseWindows={
    daily:Number.isFinite(firstRequest)&&lastRequest>=firstRequest?[{startMs:firstRequest,endMs:lastRequest}]:[],
    maintenance:maintenance.filter(m=>!m.error).map(m=>({startMs:m.report?.work_started_at_ms??m.start,endMs:m.report?.work_finished_at_ms??m.rollup_done??m.done})),
    archiveOrBackup:archiveReports.map(a=>({startMs:a.began,endMs:a.done})),
   };
   const queryStats=summarizeQuerySamples(querySamples,{
    mode:policy.query_mode,
    receiverPid:process.pid,
    runStartMs:openQueryStart?.started_at_ms??config.started_ms,
    windows:phaseWindows,
    bootstrapSeed:config.seed,
    bootstrapIterations:policy.query_bootstrap_iterations,
   });
   const closedCycleSpan=queryReports.length>1?queryReports.at(-1).start-queryReports[0].start:0;
   const maxQueryGap=queryReports.slice(1).reduce((m,r,i)=>Math.max(m,r.start-queryReports[i].start),0);
   const receiverRows:any[]=[];if(existsSync(join(root,'shared-reader.jsonl')))for await(const row of readJsonl(join(root,'shared-reader.jsonl')))receiverRows.push(row);
   const queryOverlap=receiverRows.some(q=>maintenance.some(m=>m.report?.work_started_at_ms<=q.done_at_ms&&m.report?.work_finished_at_ms>=q.received_at_ms));
   const queryEvidence={
    ...queryStats,
    cycles:policy.query_mode==='closed'?queryReports.length:queryStats.bootstrap.blocks,
    failed_cycles:policy.query_mode==='closed'?queryReports.filter(r=>r.exit!==0).length:(openQueryStop&&openQueryStop.exit!==0?1:0),
    span_ms:policy.query_mode==='open'?queryStats.span_ms:closedCycleSpan,
    max_cycle_gap_ms:policy.query_mode==='closed'?maxQueryGap:null,
    receiver_requests:receiverRows.length,
    query_overlapped_maintenance:queryOverlap,
    scope:policy.query_mode==='open'
     ?'persistent ArkRuntime (open-loop Poisson) -> SAME Analytics receiver HTTP handling uploads; changing per-device assets'
     :'persistent ArkRuntime -> SAME Analytics receiver HTTP handling uploads; changing per-device assets',
   };
   writeFileSync(join(root,'SOAK-QUERY-RESULT.json'),JSON.stringify(queryEvidence,null,2));
   assert(queryEvidence.failed_cycles===0,'all query cycles and open-loop query sessions must complete without errors');
   if(policy.query_mode==='open'&&openQueryStop?.summary)assert.equal(openQueryStop.summary.total_scheduled,queryEvidence.total_scheduled,'open-loop query accounting mismatch');
   assert(queryEvidence.receiver_requests===queryEvidence.samples,'every completed measured query must hit the actual ingestion receiver');
   if(soak.fullDay){
    assert(queryEvidence.samples>=10000&&queryEvidence.invalid===0&&queryEvidence.skipped_overload===0&&queryEvidence.p99_ci_high_ms!==null&&queryEvidence.p99_ci_high_ms<=100&&queryEvidence.span_ms>=86400000-600000,'full-day Ark query coverage and 95% CI upper bound <=100ms required');
   }else if(soak.preflight){
    assert(queryEvidence.samples>=1000&&queryEvidence.invalid===0&&queryEvidence.skipped_overload===0&&queryEvidence.p99_ci_high_ms!==null&&queryEvidence.p99_ci_high_ms<=100&&queryEvidence.span_ms>=540000,'real-cadence preflight query >=1000 samples and 95% CI upper bound <=100ms required');
   }else{
    assert(queryEvidence.samples>0&&queryEvidence.invalid===0,'smoke requires actual Ark queries');
   }
   const evidence={
    full_day_requested:soak.fullDay,
    elapsed_ms:performance.now()-runMono,
    plan:soak,
    loadgen:policy.loadgen,
    query_mode:policy.query_mode,
    cgroup_isolation:cgroupIsolation,
    base_db:baseDbMeta,
    daily_started_ms:dailyStarted,
    daily_finished_ms:dailyFinished,
    first_ack_ms:firstAckMs,
    first_request_ms:firstRequest,
    last_request_ms:lastRequest,
    ark_rounds:arkRounds,
    ark_accepted:arkRounds*config.devices,
    archive_cycles:archiveReports,
    archive_stats:ark.db.prepare('SELECT * FROM ark_archive_stats').get(),
    maintenance_overlapped_daily:maintenance.some(m=>m.start<=lastRequest&&m.rollup_done>=firstRequest),
    backup_overlapped_daily:archiveReports.some(m=>m.backupReport?.state==='published'&&m.backupStarted<=lastRequest&&m.backupFinished>=firstRequest),
    memory_events_zero_gate:result.resources.memory_events_zero_gate,
    resource_gate:result.resources.local_resource_gate,
    full_t5_pass:false,
   };
   writeFileSync(join(root,'SOAK-RESULT.json'),JSON.stringify(evidence,null,2));assert(arkRounds>0);
   if(soak.fullDay||soak.preflight){
    assert(result.resources.memory_events_zero_gate,'cgroup memory.events max and oom_kill delta must be 0');
    assert(evidence.maintenance_overlapped_daily&&evidence.backup_overlapped_daily&&queryOverlap,'actual mixed overlap required');
   }
   if(soak.fullDay){assert(evidence.elapsed_ms>=86400000);assert(result.resources.local_resource_gate,'real-day resource gate failed');}
  }
  assert.equal(code,0);assert.ok(integrity.complete);assert.ok(arkRows.every(x=>x.correct));assert.ok(evidenceConsistent&&requests.all_actors_finished,'request evidence completeness');
  assert.ok(ackE2eGate,'ACK e2e latency gate (e2e_p95<=500 && e2e_p99<=2000)');
  if(policy.max_reject_ratio!==null)assert.ok(ackRejectGate,`ACK reject ratio gate (${requests.reject_ratio} <= ${policy.max_reject_ratio})`);
  if(config.maintenance){assert.equal(maintenanceError,undefined,'maintenance evidence failed');assert.ok(maintenance.every(r=>r.code===0&&!r.report?.rollup_error&&!r.report?.prune_error),'maintenance process failed');assert.equal(dirty,0);}if(config.backup&&!soak)assert.equal(backupCode,0,'backup must really run');
 }catch(error){
  writeFileSync(join(root,'FAILURE.json'),JSON.stringify({stage:'run',error:String(error),synthetic:true}));
  if(policy.loadgen==='external'){
   try{writeJsonAtomic(join(root,'ark-producer-stop.json'),{stop_at_ms:Date.now(),reason:'failure'});}catch{}
   try{writeJsonAtomic(join(root,'sampler-stop.json'),{stop_at_ms:Date.now(),reason:'failure'});}catch{}
  }
  throw error;
 }finally{
  if(timer)clearInterval(timer);if(maintenanceTimer)clearInterval(maintenanceTimer);if(firstMaintenance)clearTimeout(firstMaintenance);if(backupTimer)clearTimeout(backupTimer);
  soakStop=true;arkProducer?.stop();if(arkPromise)await arkPromise;if(archivePromise)await archivePromise;
  while(monitoring)await sleep(10);
  try{await queryService?.stop();}catch(error){writeFileSync(join(root,'QUERY-STOP-FAILURE.json'),JSON.stringify({error:String(error)}));process.exitCode=1;}
  for(const p of children)p.kill('SIGTERM');
  if(server){if('closeAllConnections' in server)server.closeAllConnections();await new Promise<void>(r=>server!.close(()=>r()));}
  if(writer)await writer.close();
  if(checkpointer)await checkpointer.stop();
  ark?.close();store?.close();
 }
}else{
 await (await import('./storage-capacity-client.js')).runCapacityClient(root);
}
