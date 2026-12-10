/** Test-only persistent Brain reader. Uses the SAME HTTP receiver as the load. Supports closed-loop and open-loop Poisson queries. */
import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {readFileSync,writeFileSync,appendFileSync,existsSync,realpathSync,statfsSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {once} from 'node:events';
import {serve} from '@hono/node-server';
import {Hono} from 'hono';
import {createArkArchiveControl} from '../src/ark/archive-control.js';
import {createSeededRng,poissonInterArrivalMs} from './storage-load-stats.js';

type QueryObservation = {
 query_id: string;
 status: number | null;
 body_complete: boolean;
 headers_ms: number | null;
 body_ms: number | null;
 service_ms: number | null;
 receiver_pid: number | null;
};

type OpenLoopSession = {
 name: string;
 stopping: boolean;
 wake: () => void;
 done: Promise<{ exit: number; summary: Record<string, unknown> }>;
};

const root=resolve(process.argv[2]??'');
assert(root.includes('/p003-t5-')&&!root.includes('/server/data')&&realpathSync(root)===root);
const config=JSON.parse(readFileSync(join(root,'config.json'),'utf8'));assert(config.synthetic&&config.continuous_ark);
for(const domain of ['ACCOUNTS','DEVICES','PROFILE','CONFIG','CONVERSATION','FEEDBACK','ARK'])process.env[domain+'_DB_PATH']=join(root,domain.toLowerCase()+'.db');
const [{ArkStore},{ArkRuntime},{warmArkHistory},{createArkRoutes}]=await Promise.all([import('../src/ark/store.js'),import('../src/ark/runtime.js'),import('../src/ark/warmup.js'),import('../src/ark/routes.js')]);
// Open once before the producer starts, like the persistent production service.
const ark=new ArkStore(join(root,'ark.db'),undefined,()=>({enabled:true,limitBytes:8*1024**3,reserveBytes:4.5*1024**3,freeBytes:Number(statfsSync(root).bavail)*Number(statfsSync(root).bsize)}));
const accept=ark.accept.bind(ark);ark.accept=(...args)=>{try{return accept(...args);}catch(error){
 const e=error as {name?:string;code?:string;errcode?:number};
 appendFileSync(join(root,'ark-accept-errors.jsonl'),JSON.stringify({at_ms:Date.now(),pid:process.pid,name:e.name??null,code:e.code??null,sqlite_code:e.errcode??null})+'\n');throw error;
}};
const ids=Array.from({length:config.devices},(_,i)=>({sn:'BJP003999999'+String(i+1).padStart(8,'0'),account_id:'t5-synthetic-'+i,epoch:1}));
const observationStore=new AsyncLocalStorage<QueryObservation>();
let runtime:InstanceType<typeof ArkRuntime>|undefined,busy=false,server:ReturnType<typeof serve>|undefined,openSession:OpenLoopSession|undefined;

async function executeQuery(actor:number,queryId:string){
 const id=ids[actor];
 const obs:QueryObservation={query_id:queryId,status:null,body_complete:false,headers_ms:null,body_ms:null,service_ms:null,receiver_pid:null};
 const before=ark.current(id)?.snapshot;
 const sentAtMs=Date.now(),sentMono=performance.now();
 const answer=await observationStore.run(obs,()=>runtime!.preview(id.sn));
 const doneMono=performance.now(),doneAtMs=Date.now();
 const after=ark.current(id)?.snapshot;
 const sendToDoneMs=Math.max(0,doneMono-sentMono);
 const coin=answer.facts_v1?.assets.family_coin,card=answer.facts_v1?.assets.makeup_card,star=answer.facts_v1?.assets.stardust;
 const correct=answer.facts_v1?.subject===id.sn&&[before,after].some(s=>s&&coin?.value===s.wallets.family_coin&&coin?.occurred_at_ms===s.captured_at_ms)&&star===null&&card?.value===actor%4;
 const ok=obs.status===200&&obs.body_complete&&obs.receiver_pid===config.receiver_pid;
 return {obs,before,after,sentAtMs,sentMono,doneAtMs,doneMono,sendToDoneMs,coin,card,star,correct,ok};
}

async function cycle(name:string){
 assert.match(name,/^[a-z0-9-]{1,60}$/);assert(runtime);
 const file=join(root,name+'.jsonl'),resultFile=join(root,name+'.json');assert(!existsSync(file)&&!existsSync(resultFile));
 writeFileSync(file,'',{flag:'wx',mode:0o600});const samples:number[]=[];let invalid=0,transport=0;
 for(let actor=0;actor<ids.length;actor++){
  const q=await executeQuery(actor,name+'-'+actor);
  invalid+=q.correct?0:1;transport+=q.ok?0:1;samples.push(q.sendToDoneMs);
  appendFileSync(file,JSON.stringify({
   mode:'closed',cycle:name,scheduled_at_ms:q.sentAtMs,sent_at_ms:q.sentAtMs,done_at_ms:q.doneAtMs,at_ms:q.doneAtMs,
   actor,ms:q.sendToDoneMs,scheduled_to_done_ms:q.sendToDoneMs,send_to_done_ms:q.sendToDoneMs,skipped_overload:false,
   correct:q.correct,before_snapshot_id:q.before?.snapshot_id,after_snapshot_id:q.after?.snapshot_id,
   coin_observed:q.coin,card_observed:q.card,stardust_observed:q.star,
   expected_coins:[q.before,q.after].filter(Boolean).map(s=>({value:s!.wallets.family_coin,at_ms:s!.captured_at_ms})),
   ...q.obs,
  })+'\n');
  await new Promise(r=>setTimeout(r,50));
 }
 samples.sort((a,b)=>a-b);const pct=(p:number)=>samples[Math.min(samples.length-1,Math.floor(samples.length*p))];
 const result={synthetic:true,mode:'closed',topology:'persistent Brain client -> same Analytics HTTP receiver handling ingestion',pid:process.pid,receiver_pid:config.receiver_pid,devices:ids.length,samples:samples.length,p95_ms:pct(.95),p99_ms:pct(.99),invalid_facts:invalid,history_transport_failures:transport,pass:invalid===0&&transport===0&&pct(.99)<=100};
 writeFileSync(resultFile,JSON.stringify(result,null,2));
 // Parent aggregates every sample and enforces the unchanged global P99 gate.
 return invalid===0&&transport===0?0:1;
}

function startOpenLoop(opts:{name:string;ratePerSec:number;seed:number;maxConcurrency:number}){
 assert.match(opts.name,/^[a-z0-9-]{1,60}$/);
 assert(runtime,'query runtime not configured');
 assert(!openSession,'open-loop query session already active');
 assert(Number.isFinite(opts.ratePerSec)&&opts.ratePerSec>0&&opts.ratePerSec<=500,'invalid open-loop rate');
 assert(Number.isSafeInteger(opts.seed),'invalid open-loop seed');
 assert(Number.isSafeInteger(opts.maxConcurrency)&&opts.maxConcurrency>=1&&opts.maxConcurrency<=8,'invalid maxConcurrency (1..8)');
 const file=join(root,opts.name+'.jsonl'),resultFile=join(root,opts.name+'.json');
 assert(!existsSync(file)&&!existsSync(resultFile),'never overwrite open-loop query file');
 writeFileSync(file,'',{flag:'wx',mode:0o600});

 const arrivalRng=createSeededRng(opts.seed);
 const actorRng=createSeededRng((opts.seed^0x517cc1b7)>>>0);
 let deck:number[]=[];
 const nextActor=()=>{
  if(deck.length===0){
   deck=Array.from({length:ids.length},(_,i)=>i);
   for(let i=deck.length-1;i>0;i--){const j=Math.floor(actorRng()*(i+1));const tmp=deck[i];deck[i]=deck[j];deck[j]=tmp;}
  }
  return deck.pop()!;
 };

 const startWallMs=Date.now(),startMono=performance.now();
 let wakeResolve:(()=>void)|null=null;
 let sleepTimer:ReturnType<typeof setTimeout>|null=null;
 const session:OpenLoopSession={
  name:opts.name,
  stopping:false,
  wake:()=>{
   if(sleepTimer){clearTimeout(sleepTimer);sleepTimer=null;}
   const fn=wakeResolve;wakeResolve=null;fn?.();
  },
  done:Promise.resolve({exit:0,summary:{}}),
 };

 const sleepInterruptible=(ms:number)=>new Promise<void>(resolve=>{
  if(session.stopping||ms<=0){resolve();return;}
  wakeResolve=resolve;
  sleepTimer=setTimeout(()=>{sleepTimer=null;wakeResolve=null;resolve();},ms);
 });

 session.done=(async()=>{
  const inFlightSet=new Set<Promise<void>>();
  let seq=0,inFlight=0,completed=0,skippedOverload=0,invalid=0,transport=0;
  let nextScheduledMono=startMono;

  while(!session.stopping){
   nextScheduledMono+=poissonInterArrivalMs(arrivalRng,opts.ratePerSec);
   while(!session.stopping){
    const remaining=nextScheduledMono-performance.now();
    if(remaining<=0)break;
    await sleepInterruptible(Math.min(50,remaining));
   }
   if(session.stopping)break;

   const thisSeq=seq++;
   const thisScheduledMono=nextScheduledMono;
   const scheduledAtMs=Math.round(startWallMs+(thisScheduledMono-startMono));
   const actor=nextActor();
   const queryId=`${opts.name}-${thisSeq}`;

   if(inFlight>=opts.maxConcurrency){
    skippedOverload++;
    const now=Date.now();
    appendFileSync(file,JSON.stringify({
     mode:'open',query_id:queryId,seq:thisSeq,actor,
     scheduled_at_ms:scheduledAtMs,sent_at_ms:null,done_at_ms:now,at_ms:now,
     ms:null,scheduled_to_done_ms:null,send_to_done_ms:null,queue_delay_ms:null,
     skipped_overload:true,correct:false,status:null,body_complete:false,
     headers_ms:null,body_ms:null,service_ms:null,receiver_pid:null,
    })+'\n');
    continue;
   }

   inFlight++;
   const task=(async()=>{
    const q=await executeQuery(actor,queryId);
    const scheduledToDoneMs=Math.max(0,q.doneMono-thisScheduledMono);
    const queueDelayMs=Math.max(0,q.sentMono-thisScheduledMono);
    if(!q.correct)invalid++;
    if(!q.ok)transport++;
    completed++;
    appendFileSync(file,JSON.stringify({
     mode:'open',seq:thisSeq,actor,
     scheduled_at_ms:scheduledAtMs,sent_at_ms:q.sentAtMs,done_at_ms:q.doneAtMs,at_ms:q.doneAtMs,
     ms:scheduledToDoneMs,scheduled_to_done_ms:scheduledToDoneMs,send_to_done_ms:q.sendToDoneMs,queue_delay_ms:queueDelayMs,
     skipped_overload:false,correct:q.correct,before_snapshot_id:q.before?.snapshot_id,after_snapshot_id:q.after?.snapshot_id,
     coin_observed:q.coin,card_observed:q.card,stardust_observed:q.star,
     expected_coins:[q.before,q.after].filter(Boolean).map(s=>({value:s!.wallets.family_coin,at_ms:s!.captured_at_ms})),
     ...q.obs,
    })+'\n');
   })().catch(error=>{
    invalid++;transport++;completed++;
    const now=Date.now();
    appendFileSync(file,JSON.stringify({
     mode:'open',query_id:queryId,seq:thisSeq,actor,
     scheduled_at_ms:scheduledAtMs,sent_at_ms:null,done_at_ms:now,at_ms:now,
     ms:null,scheduled_to_done_ms:null,send_to_done_ms:null,queue_delay_ms:null,
     skipped_overload:false,correct:false,status:null,body_complete:false,
     headers_ms:null,body_ms:null,service_ms:null,receiver_pid:null,
     error:String(error),
    })+'\n');
    appendFileSync(join(root,'open-query-errors.jsonl'),JSON.stringify({at_ms:now,query_id:queryId,error:String(error)})+'\n');
   }).finally(()=>{inFlight--;inFlightSet.delete(task);});
   inFlightSet.add(task);
  }

  await Promise.allSettled([...inFlightSet]);
  const summary={
   synthetic:true,
   mode:'open',
   name:opts.name,
   topology:'persistent Brain client (open-loop Poisson) -> same Analytics HTTP receiver handling ingestion',
   pid:process.pid,
   receiver_pid:config.receiver_pid,
   devices:ids.length,
   rate_per_sec:opts.ratePerSec,
   max_concurrency:opts.maxConcurrency,
   seed:opts.seed,
   started_at_ms:startWallMs,
   stopped_at_ms:Date.now(),
   total_scheduled:seq,
   samples:completed,
   skipped_overload:skippedOverload,
   invalid_facts:invalid,
   history_transport_failures:transport,
   file:opts.name+'.jsonl',
  };
  writeFileSync(resultFile,JSON.stringify(summary,null,2));
  return {exit:invalid===0&&transport===0&&skippedOverload===0?0:1,summary};
 })();

 openSession=session;
 return {started_at_ms:startWallMs,file:opts.name+'.jsonl'};
}

async function stopOpenLoop(){
 if(!openSession)return {exit:0,summary:null};
 const current=openSession;
 current.stopping=true;
 current.wake();
 const res=await current.done;
 openSession=undefined;
 return res;
}

process.on('message',async(message:any)=>{
 const id=message?.id;
 if(busy){process.send?.({id,error:'query_service_busy'});return;}
 busy=true;
 try{
  if(message.type==='configure'){
   assert(!runtime);assert.match(message.url,/^http:\/\/127\.0\.0\.1:\d+$/);assert.match(message.secret,/^[a-f0-9]{64}$/);
   const started=performance.now(),warmup=await warmArkHistory({internalUrl:message.url,internalSecret:message.secret});
   writeFileSync(join(root,'shared-query.startup.json'),JSON.stringify({warmup,ms:performance.now()-started,pid:process.pid,receiver_pid:config.receiver_pid,scope:'one existing production startup budget, no discarded device sample'}));
   runtime=new ArkRuntime({workerAccountId:'synthetic-service',store:ark,readIdentity:sn=>ids.find(i=>i.sn===sn)??null,validAccount:()=>true,internalUrl:message.url,internalSecret:message.secret,fetchImpl:async(input,init)=>{
    const target=observationStore.getStore(),start=performance.now(),headers=new Headers(init?.headers);
    if(target)headers.set('X-T5-Query-Id',target.query_id);
    const r=await fetch(input,{...init,headers});
    if(target){target.status=r.status;target.headers_ms=performance.now()-start;target.service_ms=Number(r.headers.get('X-T5-Service-Ms'));target.receiver_pid=Number(r.headers.get('X-T5-Receiver-Pid'));}
    if(!r.body)return r;
    return new Response(r.body.pipeThrough(new TransformStream({transform(chunk,controller){controller.enqueue(chunk);},flush(){if(target){target.body_complete=true;target.body_ms=performance.now()-start;}}})),{status:r.status,headers:r.headers});
   }});
   // The production Brain owns Ark POST/current; Analytics owns raw history.
   // Reuse this existing child so the test has the same two event loops and
   // counts all of them against the original shared resource budget.
   const app=new Hono();app.route('/internal/ark-archive',createArkArchiveControl({store:()=>ark,secret:()=>message.secret,enabled:()=>process.env.T5_ARK_SINGLE_WRITER==='1'}));app.route('/t5/ark',createArkRoutes({store:()=>ark,runtime:()=>runtime!,secret:()=>message.secret,ceiling:()=>ids.map(i=>i.sn),acceptsCredential:()=>true,isAdmin:()=>false}));
   server=serve({hostname:'127.0.0.1',port:0,fetch:async(request,env)=>{const r=await app.fetch(request,env);r.headers.set('X-T5-Brain-Pid',String(process.pid));return r;}});
   if(!server.listening)await once(server,'listening');
   const arkUrl='http://127.0.0.1:'+(server.address()as any).port+'/t5/ark/state';
   writeFileSync(join(root,'brain-topology.json'),JSON.stringify({brain_pid:process.pid,receiver_pid:config.receiver_pid,ark_url:arkUrl,scope:'same-existing-child-same-test-cgroup'}));
   process.send?.({id,exit:0,brain_pid:process.pid,ark_url:arkUrl,ark_control_url:new URL('/internal/ark-archive',arkUrl).href});
  }else if(message.type==='query'){
   assert(!openSession,'cannot run closed-loop cycle while open-loop query session is active');
   process.send?.({id,exit:await cycle(message.name)});
  }else if(message.type==='start_open'){
   const info=startOpenLoop({name:message.name,ratePerSec:message.ratePerSec,seed:message.seed,maxConcurrency:message.maxConcurrency});
   process.send?.({id,exit:0,...info});
  }else if(message.type==='stop_open'){
   const res=await stopOpenLoop();
   process.send?.({id,...res});
  }else if(message.type==='stop'){
   await stopOpenLoop();
   if(server){if('closeAllConnections' in server)server.closeAllConnections();await new Promise<void>(r=>server!.close(()=>r()));}
   ark.close();process.send?.({id,exit:0});process.disconnect?.();
  }else throw Error('invalid_query_message');
 }catch(error){process.send?.({id,error:String(error)});}finally{busy=false;}
});
process.send?.({id:'boot',exit:0});
