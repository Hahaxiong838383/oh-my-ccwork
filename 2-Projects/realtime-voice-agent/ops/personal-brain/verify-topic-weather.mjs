// Exercise the bundled private service, a real weather source, and a controlled ordinary chat model.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const dir=mkdtempSync(join(tmpdir(),'private-topic-weather-')),key=randomBytes(32).toString('hex');
const headers={authorization:'Bearer '+key,'content-type':'application/json'};
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'topic-weather',BRAIN_WORKER_KEY:key,
  BRAIN_UPSTREAM_BASE_URL:'https://chat-fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'fixture'});
const listen=Server.prototype.listen,realFetch=globalThis.fetch;
let service;const chat=[],web=[];
Server.prototype.listen=function(port,...args){service=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
globalThis.fetch=async (input,init)=>{
  const url=new URL(input);
  if(url.host!=='chat-fixture.invalid'){
    web.push(url.hostname);
    return realFetch(input,init);
  }
  const req=JSON.parse(init.body),q=req.messages.at(-1).content;
  chat.push(q);
  const reply=q.includes('展开详细讲')?'植物依靠叶绿体中的色素吸收光。光反应把能量转给下一步反应。':
    q.includes('植物')?'植物依靠叶片吸收光能。要展开讲吗？':'听起来很放松。';
  const event=(delta,finish_reason)=>'data: '+JSON.stringify({model:'fixture',choices:[{delta,finish_reason}]})+'\n\n';
  return new Response(event({content:reply},null)+event({},'stop')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
};
try{
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while(!service.listening)await delay(5);
  const room=()=> 'pv-'+randomBytes(16).toString('hex');
  const ask=async(r,q,store=true)=>{
    const res=await realFetch('http://127.0.0.1:'+service.address().port+'/v1/chat/completions',{method:'POST',headers:{...headers,'x-personal-session':r},body:JSON.stringify({messages:[{role:'user',content:q}],store})});
    assert.equal(res.status,200,q);const a=await res.json();return {...a,text:a.choices[0].message.content};
  };
  const pauseUrl = 'http://127.0.0.1:'+service.address().port+'/v1/pause-window';
  const pause = async r => {
    const response = await realFetch(pauseUrl,{headers:{...headers,'x-personal-session':r}});
    assert.equal(response.status,200);
    return (await response.json()).pauseWindowMs;
  };
  const speakingRoom = room(), nextCall = room();
  assert.equal((await realFetch(pauseUrl)).status,401);
  assert.equal((await realFetch(pauseUrl,{headers})).status,400);
  assert.equal(await pause(speakingRoom),900);
  assert.equal((await ask(speakingRoom,'多等我一下')).tool,'dialogue_settings');
  assert.equal(await pause(nextCall),2200);
  await ask(nextCall,'开启临时谈话');
  assert.equal(await pause(nextCall),900);
  await ask(nextCall,'退出临时谈话');
  assert.equal(await pause(nextCall),2200);
  await ask(speakingRoom,'恢复默认等待');
  assert.equal(await pause(nextCall),900);
  console.log('PASS authenticated Worker pause setting 900 -> 2200 across calls, separate temporary room and reset to 900');
  const topic=room();
  assert.match((await ask(topic,'讲讲植物怎么吸收阳光')).text,/要展开讲吗/);
  assert.match((await ask(topic,'好')).text,/光反应/);
  assert.ok(chat.at(-1).includes('植物'));
  const facts=new DatabaseSync(join(dir,'profile.sqlite'),{readOnly:true});
  const count=()=>facts.prepare('SELECT COUNT(*) AS n FROM personal_memory_fact').get().n;
  const m=room();const before=count();
  assert.match((await ask(m,'帮我记一下')).text,/具体|哪件|什么/);
  await ask(m,'换个话题');await ask(m,'好');assert.equal(count(),before);
  const fresh=room(),priorWeb=web.length;
  assert.match((await ask(fresh,'北京呢')).text,/北京.+天气.+时间.+？/);
  await ask(room(),'好');assert.equal(count(),before);assert.equal(web.length,priorWeb);
  await ask(m,'记住，理发约定是周二');await ask(m,'记住，吃饭约定是周三');
  const pending=await ask(m,'改周四');assert.match(pending.text,/理发约定/);assert.match(pending.text,/吃饭约定/);
  await ask(m,'换个话题');await ask(m,'好');await ask(m,'理发那个');
  const checked=room();assert.match((await ask(checked,'我的理发约定是什么？')).text,/周二/);
  assert.match((await ask(checked,'我的吃饭约定是什么？')).text,/周三/);
  facts.close();
  console.log('PASS same-room expansion elaborates on selected subject, memory clarification + topic switch + yes writes zero; fresh Beijing/yes do not inherit action');

  const scene=room(),prev=web.length;
  await ask(scene,'雨后散步很舒服');assert.equal(web.length,prev);
  const explicit=await ask(scene,'那北京明天会下雨吗');
  assert.equal(explicit.dialogue?.weatherRequest?.place,'北京');
  assert.ok(explicit.sources?.length && web.length>prev);
  const w=room(),now=Date.now();
  for(const [q,place,dayOffset] of [['北京明天天气','北京',1],['上海呢','上海',1],['后天呢','上海',2]]){
    const got=await ask(w,q);
    assert.deepEqual(got.dialogue?.weatherRequest,{place,day_offset:dayOffset,metric:'forecast'},q+' '+got.text);
    assert.ok(got.sources?.length,q+' missing forecast: '+got.text);
    assert.ok(got.text.includes(place));
    const expected=new Date(now+8*3600000+dayOffset*86400000).toISOString().slice(0,10);
    assert.equal(got.dialogue?.resolvedDate?.isoDate,expected);
    console.log('PASS weather',q,place,expected,got.sources[0].url);
  }
  const db=new DatabaseSync(join(dir,'search.sqlite'),{readOnly:true});
  const tmp=room();await ask(tmp,'上海明天的天气',false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM tasks WHERE session=?').get(tmp).n,0);
  await ask(tmp,'关闭外部搜索');const cnt=web.length;
  await ask(tmp,'请查深圳明天的天气');assert.equal(web.length,cnt);
  await ask(tmp,'恢复外部搜索');assert.ok((await ask(tmp,'请查深圳明天的天气')).sources?.length);
  assert.ok(web.length>cnt);db.close();
  process.env.BRAIN_TEST_NOW_MS=String(Date.parse('2026-12-10T01:00:00Z'));
  assert.match((await ask(room(),'北京今天几号')).text,/12月10日/);
  assert.match((await ask(room(),'纽约今天几号')).text,/12月9日/);
  delete process.env.BRAIN_TEST_NOW_MS;
  console.log('PASS scenery zero weather egress, explicit rain receives forecast, temporary room has zero persisted tasks, privacy switch blocks weather egress');
}finally{
  globalThis.fetch=realFetch;Server.prototype.listen=listen;
  if(service?.listening){service.closeAllConnections();await new Promise(r=>service.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
