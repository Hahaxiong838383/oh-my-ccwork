// Run against the bundled private brain. Optionally use the compiled Rust test peer for wire evidence.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync,statSync,readFileSync} from 'node:fs';
import {request} from 'node:http';
import {Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {listenVoiceWords} from './voice-words-socket';
import {wordPublications} from './word-publications';

const dir=mkdtempSync(join(tmpdir(),'private-asr-word-check-'));
const file=join(dir,'interaction.json'), credential=join(dir,'console.key'), socket=join(dir,'voice-words.sock');
const key=randomBytes(32).toString('hex'), workerKey=randomBytes(32).toString('hex');
const nativeFetch=globalThis.fetch, listen=Server.prototype.listen;
let brain:Server, socketServer:Awaited<ReturnType<typeof listenVoiceWords>>;
const room=()=> 'pv-'+randomBytes(16).toString('hex');
const id=()=>randomBytes(16).toString('hex');
try {
  writeFileSync(credential,key,{mode:0o600});
  const draft={id:1,version:0,status:'draft' as const,kind:'asr' as const,words:['未发布草稿'],created_at:0,published_at:null,note:'',created_by:'fixture'};
  const panel=wordPublications(file,join(dir,'words-receipt.json'),k=>k==='asr'?draft:null);
  const read=async()=>await (await panel.request('/')).json() as any;
  writeFileSync(file,JSON.stringify({current:{revision:2,at:Date.now(),words:{device_asr:['北京']}},history:[]}));
  Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'voice-words-test',BRAIN_WORKER_KEY:workerKey,
    PERSONAL_PROVIDERS_FILE:join(dir,'providers.json'),BRAIN_CONSOLE_KEY_FILE:credential,
    BRAIN_UPSTREAM_BASE_URL:'https://fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'fixture'});
  socketServer=await listenVoiceWords(dir,credential);
  assert.equal(statSync(socket).mode&0o777,0o600);
  const unauthorized=await new Promise<number>((ok,fail)=>{
    const req=request({socketPath:socket,path:'/recognition',method:'POST'},r=>{r.resume();ok(r.statusCode!);});req.on('error',fail);req.end();
  });
  assert.equal(unauthorized,401);
  await assert.rejects(listenVoiceWords(dir,credential),/already active/);
  globalThis.fetch=async (input,init)=>{
    assert.equal(new URL(String(input)).host,'fixture.invalid');
    const event={model:'fixture',choices:[{delta:{content:'听见了。'},finish_reason:'stop'}]};
    return new Response('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  };
  Server.prototype.listen=function(_port,...args){brain=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));} as typeof listen;
  await import(pathToFileURL(resolve(process.argv[2])).href);while(!brain?.listening)await delay(5);
  const base='http://127.0.0.1:'+(brain.address() as any).port;
  async function say(r:string,q:string,requestId=id()){
    const res=await nativeFetch(base+'/v1/chat/completions?room='+r,{method:'POST',headers:{
      authorization:'Bearer '+workerKey,'content-type':'application/json','x-personal-request-id':requestId},
      body:JSON.stringify({messages:[{role:'user',content:q}],store:true})});
    assert.equal(res.status,200,q);const out:any=await res.json();return {...out,text:out.choices[0].message.content};
  }
  const observed:any[]=[];
  async function wire(revision:number,expected:string[]) {
    const bin=process.env.PRIVATE_ASR_TEST_BIN;if(!bin)return;
    const result=spawnSync(bin,['--exact','stt_volc::tests::private_asr_peer_receives_published_words','--nocapture'],
      {encoding:'utf8',timeout:12000,env:{...process.env,PRIVATE_ASR_TEST_DIR:dir,PERSONAL_STATUS_FILE:join(dir,'worker.json')}});
    assert.equal(result.status,0,result.stderr+result.stdout);
    const match=/^ASR_PEER (.+)$/mu.exec(result.stdout);assert.ok(match);
    const sample=JSON.parse(match[1]);assert.deepEqual(sample,{revision,words:expected});
    const status=await read();assert.equal(status.asrSent.revision,revision);assert.deepEqual(status.asrSent.words,expected);
    observed.push(sample);
  }
  const a=room(),b=room();
  assert.equal((await say(a,'我说的是 LiveKit')).tool,'asr_words');
  assert.equal((await read()).current.revision,2);
  assert.match((await say(b,'以后都按这个识别')).text,/哪个词/u);
  await wire(2,['北京']);
  const add=id();
  const stored=await say(a,'以后都按这个识别',add);
  assert.equal(stored.operation?.verified,true);assert.match(stored.text,/LiveKit/u);
  assert.deepEqual((await read()).current.words,{device_asr:['北京'],asr:['LiveKit']});
  assert.deepEqual((await read()).drafts.asr.words,['未发布草稿']);
  assert.match((await say(a,'以后都按这个识别',add)).text,/LiveKit/u);
  assert.equal((await read()).current.revision,3);
  await wire(3,['LiveKit','北京']);
  assert.notEqual((await say(b,'来福今天在公园玩。')).tool,'asr_words');
  assert.equal((await read()).current.revision,3);
  await say(b,'我说的是 TestApp');await say(b,'现在北京几点');assert.match((await say(b,'以后都按这个识别')).text,/哪个词/u);
  await say(b,'开启临时谈话');await say(b,'我说的是 TempWord');
  assert.match((await say(b,'以后都按这个识别')).text,/临时谈话/u);await say(b,'退出临时谈话');
  const stale=await panel.request('/',{method:'POST',body:JSON.stringify({previous:2,removeRecognition:'LiveKit'})});assert.equal(stale.status,409);
  const removed=await panel.request('/',{method:'POST',body:JSON.stringify({previous:3,removeRecognition:'LiveKit'})});assert.equal(removed.status,200);
  await wire(4,['北京']);
  const replay=await say(a,'以后都按这个识别',add);
  assert.match(replay.text,/不在/u);assert.equal((await read()).current.revision,4);
  const single=await say(b,'我说的是 LiveKit，项目名。以后就按这个识别。');assert.match(single.text,/已有/u);
  await say(b,'从热词表里删除 LiveKit');
  assert.equal((await read()).current.revision,6);assert.deepEqual((await read()).current.words.asr,[]);
  if(process.env.PRIVATE_ASR_TEST_BIN) {
    assert.equal((await read()).asrSent.revision,4,'last transmission must retain its actual revision');
    await wire(6,['北京']);
    const latest=JSON.parse(readFileSync(join(dir,'asr-words-receipt.json'),'utf8'));
    latest.room=room();writeFileSync(join(dir,'asr-words-receipt.json'),JSON.stringify(latest));
    assert.equal((await read()).asrSent,null,'old room must not supply the current wire receipt');
  }
  const bad=await say(a,'把嗯加入识别热词');assert.match(bad.text,/未加入/u);
  assert.equal((await read()).current.revision,6);
  console.log(JSON.stringify({passed:true,oneTurnRevision:2,anotherRoom:'clarified',addRevision:3,deleteRevision:4,
    replayDidNotRestore:true,temporaryWrite:false,unpublishedDraftPreserved:true,wire:observed}));
} finally {
  globalThis.fetch=nativeFetch;Server.prototype.listen=listen;
  for(const service of [brain!,socketServer!]) if(service?.listening) {
    (service as any).closeAllConnections?.();await new Promise<void>(done=>service.close(()=>done()));
  }
  rmSync(dir,{recursive:true,force:true});
}
