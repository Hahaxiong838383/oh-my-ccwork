/** Synthetic device-side HTTP producer. Shared by embedded Worker and external CLI process. */
import assert from 'node:assert/strict';
import {isMainThread,parentPort,workerData} from 'node:worker_threads';
import {readFileSync,appendFileSync,writeFileSync,renameSync,realpathSync} from 'node:fs';
import {join} from 'node:path';

function writeJsonAtomic(filePath,value){
 const tmp=`${filePath}.${process.pid}.tmp`;
 writeFileSync(tmp,JSON.stringify(value),{mode:0o600});
 renameSync(tmp,filePath);
}

export async function runArkProducer(c,hooks={}){
 assert(c.root.includes('/p003-t5-')&&realpathSync(c.root)===c.root);
 assert.match(c.url,/^http:\/\/127\.0\.0\.1:\d+\/t5\/ark\/state$/);
 assert(Number.isSafeInteger(c.brainPid)&&c.brainPid!==process.pid);
 assert(c.tokens.length>0&&c.tokens.length<=1000&&c.durationMs>0&&c.durationMs<=86400000&&c.intervalMs>0);
 const shouldStop=hooks.shouldStop??(()=>false);
 const onRound=hooks.onRound??(()=>{});
 const producerThread=hooks.producerThread??false;
 const resultPath=hooks.resultPath??join(c.root,'ark-producer-result.json');
 const sleep=ms=>new Promise(r=>setTimeout(r,ms));
 const sample=JSON.parse(readFileSync(new URL('../../../docs/ark-brain-20261031/snapshot-v1.example.json',import.meta.url),'utf8'));
 const started=performance.now();let rounds=0;
 try{
  for(let round=0;!shouldStop()&&performance.now()-started<c.durationMs;round++){
   const due=started+round*c.intervalMs;
   while(!shouldStop()&&performance.now()<due)await sleep(Math.min(1000,due-performance.now()));
   if(shouldStop()||performance.now()-started>=c.durationMs)break;
   for(const [actor,token]of c.tokens.entries()){
    const now=Date.now(),snapshot={...sample,snapshot_id:`soak-${c.startedMs}-${actor}-${round}`,boot_id:`soak-${c.startedMs}`,boot_started_at_ms:c.startedMs-1,captured_at_ms:now,sequence:round+1,logical_day:new Date(now+8*3600000).toISOString().slice(0,10),source_mode:'normal',wallets:{family_coin:round+actor,stardust:null},inventory:{'M-CARD-001':actor%4}};
    const began=performance.now();let r,body,brainPid=null,error=null;
    try{r=await fetch(c.url,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(snapshot),signal:AbortSignal.timeout(5000)});body=await r.json();brainPid=Number(r.headers.get('X-T5-Brain-Pid'));}
    catch(e){error=String(e);throw e;}
    finally{appendFileSync(join(c.root,'ark-continuous.jsonl'),JSON.stringify({at_ms:now,actor,round,snapshot_id:snapshot.snapshot_id,status:r?.status??null,body:body??null,error,ms:performance.now()-began,brain_pid:brainPid,receiver_pid:c.receiverPid??process.pid,producer_pid:process.pid,producer_thread:producerThread})+'\n');}
    assert.equal(brainPid,c.brainPid);assert.equal(r.status,200);assert.equal(body.status,'accepted');
   }
   rounds++;onRound(rounds);
  }
  const result={ok:true,rounds,elapsed_ms:performance.now()-started,stopped:Boolean(shouldStop()),producer_pid:process.pid,producer_thread:producerThread};
  writeJsonAtomic(resultPath,result);
  return result;
 }catch(error){
  writeJsonAtomic(resultPath,{ok:false,rounds,error:String(error),producer_pid:process.pid,producer_thread:producerThread});
  throw error;
 }
}

if(!isMainThread&&workerData){
 const stop=new Int32Array(workerData.stop);
 const result=await runArkProducer(workerData,{
  producerThread:true,
  shouldStop:()=>Atomics.load(stop,0)!==0,
  onRound:rounds=>parentPort?.postMessage({type:'round',rounds}),
 });
 parentPort?.postMessage({type:'done',...result});
}
