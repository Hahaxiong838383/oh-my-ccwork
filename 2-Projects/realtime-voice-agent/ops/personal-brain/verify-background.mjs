// Run the real private HTTP routes and SQLite search ledger. Only the public web provider is a fixture.
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const dir=mkdtempSync(join(tmpdir(),'xiaoke-background-'));
const key=randomBytes(32).toString('hex'), worker=randomUUID();
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'background-test',BRAIN_WORKER_KEY:key,
  BRAIN_CPA_WEB_SEARCH:'1',BRAIN_UPSTREAM_BASE_URL:'https://bg-fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'mock-chat'});
const realFetch=globalThis.fetch, listen=Server.prototype.listen;
const calls=[],late=new Map();
let service;
Server.prototype.listen=function(port,...args){service=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
globalThis.fetch=async (url,init)=>{
  const target=new URL(url);
  assert.equal(target.host,'bg-fixture.invalid');
  const input=JSON.parse(init.body).input;
  assert.equal(target.pathname,'/v1/responses');
  calls.push(input);
  if(input.includes('光谱')) await sleep(15_000);
  if(/延迟|超时/.test(input)) await new Promise(resolve=>late.set(input,resolve));
  const urlStr='https://example.org/research/'+encodeURIComponent(input);
  return Response.json({status:'completed',output:[{type:'web_search_call',status:'completed',action:{type:'search'}},
    {type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:input+'的资料已核实。',annotations:[
      {type:'url_citation',title:input+'研究原文',url:urlStr}]}]}]});
};
try{
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while(!service.listening) await sleep(5);
  const base='http://127.0.0.1:'+service.address().port+'/v1';
  const room=()=> 'pv-'+randomBytes(16).toString('hex');
  const post=async (r,path,data,auth=key,headers={})=>{
    const resp=await realFetch(base+path,{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json','x-personal-session':r,...headers},body:JSON.stringify(data)});
    return {status:resp.status,body:await resp.json()};
  };
  const ask=async(r,text,store=true,headers={})=>{
    const res=await post(r,'/chat/completions',{messages:[{role:'user',content:text}],store},key,headers);
    assert.equal(res.status,200);
    return {text:res.body.choices[0].message.content,sources:res.body.sources,tool:res.body.tool};
  };
  const start=async(r,text,store=true,headers={})=>{
    const res=await ask(r,'后台查'+text,store,headers);
    assert.match(res.text,/任务号/);
    return res.text.replace(/[^0-9]/g,'');
  };
  const rpc=async(r,op,body={})=>(await post(r,'/background',{worker,op,...body})).body;
  const take=async r=>(await rpc(r,'take')).delivery;
  const waitFor=async(check,limit=3000)=>{
    const start=Date.now();
    for(;;){const v=await check();if(v)return v;if(Date.now()-start>=limit)throw Error('wait exceeded '+limit);await sleep(35);}
  };
  // The Worker retires an enrolled room on ordinary hangup as well as on handoff.
  const oldRoom=room(),newRoom=room();
  const floor=async (r,op)=> (await post(r,'/handoff',{op})).body.state;
  assert.equal(await floor(oldRoom,'open'),'open');
  const firstQuery='海洋延迟资料', secondQuery='森林延迟资料';
  const sea=await start(oldRoom,firstQuery),forest=await start(oldRoom,secondQuery);
  assert.notEqual(sea,forest);
  await waitFor(()=>late.has(firstQuery));
  assert.equal(await floor(oldRoom,'retire'),'retired');
  assert.equal((await post(oldRoom,'/background',{worker,op:'take'})).status,409);
  assert.equal(await floor(newRoom,'open'),'open');
  assert.match((await ask(newRoom,'领取后台任务')).text,/没有找到/);
  // Explicitly move just the queued job. The old room has no remaining right to speak.
  const pending=await ask(newRoom,'领取后台任务'+forest);
  assert.match(pending.text,/还在查/);
  late.get(firstQuery)();
  await waitFor(()=>late.has(secondQuery));
  assert.equal(await take(newRoom),null);
  late.get(secondQuery)();
  const selected=await waitFor(()=>take(newRoom));
  assert.equal(selected.id,forest);
  assert.equal(selected.sources[0].title,secondQuery+'研究原文');
  assert.equal((await rpc(newRoom,'receipt',{id:forest,token:selected.token,outcome:'completed'})).ok,true);
  assert.equal(await take(newRoom),null);
  const remaining=await ask(newRoom,'领取后台任务'+sea);
  assert.equal(remaining.sources[0].title,firstQuery+'研究原文');
  assert.match((await ask(newRoom,'领取后台任务'+sea)).text,/已经交付/);
  console.log('PASS actual room retirement: old room fenced, running and queued jobs survive, only explicitly requested result delivered');

  const playingRoom=room();
  assert.equal(await floor(playingRoom,'open'),'open');
  const audible=await start(playingRoom,'松树观察资料');
  const playing=await waitFor(()=>take(playingRoom));
  assert.equal(playing.id,audible);
  await post(playingRoom,'/background',{worker:randomUUID(),op:'disconnect'});
  assert.match((await ask(newRoom,'领取后台任务'+audible)).text,/已交给原通话/);
  const privateJob=await start(playingRoom,'临时海鸟观察资料',false);
  assert.equal(await floor(playingRoom,'retire'),'retired');
  assert.equal(await take(newRoom),null);
  assert.equal((await post(playingRoom,'/background',{worker,op:'receipt',id:audible,token:playing.token,outcome:'completed'})).status,409);
  assert.match((await ask(newRoom,'领取后台任务'+privateJob)).text,/没有找到/);
  assert.equal((await ask(newRoom,'领取后台任务'+audible)).sources[0].title,'松树观察资料研究原文');
  console.log('PASS retired room: unrelated Worker cannot release active playback, stale receipt fenced, temporary result unavailable');

  const r=room(),next=room(),cancel=room(),slow=room();
  assert.equal((await post(r,'/background',{worker,op:'take'},'wrong')).status,401);
  assert.equal((await post('company-room','/background',{worker,op:'take'})).status,400);
  const t=performance.now(), id=await start(r,'海洋光谱资料',true,{'x-personal-request-id':'bg-case-retry'});
  assert.equal(await start(r,'海洋光谱资料',true,{'x-personal-request-id':'bg-case-retry'}),id);
  const clock=await ask(r,'现在几点了？'),clockMs=Math.round(performance.now()-t);
  assert.equal(clock.tool,'clock');assert.ok(clockMs<5000);
  assert.equal(await take(r),null);assert.equal(await take(next),null);
  const result=await waitFor(()=>take(r),18000),readyMs=Math.round(performance.now()-t);
  assert.ok(readyMs>=15000);assert.equal(result.id,id);assert.match(result.sources[0].url,/example.org\/research/);
  assert.equal((await rpc(next,'receipt',{id,token:result.token,outcome:'completed'})).ok,false);
  assert.equal((await rpc(r,'receipt',{id,token:result.token,outcome:'deferred'})).ok,true);
  const afterGap=await take(r);assert.equal(afterGap.id,id);assert.notEqual(afterGap.token,result.token);
  assert.equal((await rpc(r,'receipt',{id,token:result.token,outcome:'completed'})).ok,false);
  assert.equal((await rpc(r,'receipt',{id,token:afterGap.token,outcome:'completed'})).ok,true);
  assert.equal(await take(r),null);assert.equal(calls.filter(x=>x==='海洋光谱资料').length,1);
  console.log('PASS 15s web fixture, clock first '+clockMs+'ms, first result '+readyMs+'ms, defer/reclaim once, cited URL, stale token rejected');

  const cancelled=await start(cancel,'候鸟延迟资料');
  await waitFor(()=>late.has('候鸟延迟资料'));
  assert.match((await ask(cancel,'取消后台任务'+cancelled)).text,/已取消/);
  late.get('候鸟延迟资料')();await sleep(250);
  assert.equal(await take(cancel),null);
  console.log('PASS cancellation before deliberately late successful provider response, zero delivery');
  const a=await start(r,'白鹭观察资料'),b=await start(r,'朱鹮观察资料');
  assert.notEqual(a,b);
  await sleep(350);
  assert.equal(await take(next),null);
  assert.match((await ask(next,'领取后台任务')).text,/没有找到/);
  const collected=await ask(next,'领取后台任务'+b);
  assert.ok(collected.sources[0].title.includes('朱鹮'));
  assert.equal((await take(r)).id,a);assert.equal(await take(r),null);
  assert.match((await ask(next,'领取后台任务'+b)).text,/已经交付/);
  const temp=await start(cancel,'海鸟观察资料',false);
  assert.match((await ask(next,'领取后台任务'+temp)).text,/没有找到/);
  await rpc(cancel,'disconnect');
  assert.equal(await take(cancel),null);
  const priv=room();await ask(priv,'关闭外部搜索');
  const before=calls.length;assert.match((await ask(priv,'后台查江豚观察资料')).text,/关闭/);
  assert.equal(calls.length,before);
  console.log('PASS explicit cross-call collection by id, second job isolated, temporary and no-web boundaries');
  const expired=await start(slow,'湿地超时资料');
  const failed=await waitFor(()=>take(slow),22500);
  assert.equal(failed.id,expired);assert.match(failed.text,/超时|没能/);assert.equal(failed.sources.length,0);
  late.get('湿地超时资料')?.();await sleep(200);
  assert.equal(await take(slow),null);
  console.log('PASS deadline reports failure with zero citations and no second delivery');
}finally{
  for(const resolve of late.values())resolve();
  globalThis.fetch=realFetch;Server.prototype.listen=listen;
  if(service?.listening){service.closeAllConnections();await new Promise(r=>service.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
