// Verify the production bundle's authenticated HTTP paths using private temporary storage.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {setTimeout as wait} from 'node:timers/promises';

const dir=mkdtempSync(join(tmpdir(),'whitebox-')), owner='whitebox-owner';
const key=randomBytes(32).toString('hex'),worker=randomBytes(32).toString('hex');
const keys=join(dir,'console.key');writeFileSync(keys,key,{mode:0o600});
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:owner,BRAIN_WORKER_KEY:worker,BRAIN_CONSOLE_KEY_FILE:keys,
  BRAIN_UPSTREAM_BASE_URL:'https://whitebox.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'fixture'});
const listen=Server.prototype.listen, fetchLocal=globalThis.fetch;
let server,chat,strictMode=false,failSelected=false;
const requests=[];
Server.prototype.listen=function(_port,...args){server=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
globalThis.fetch=async(input,init)=>{
  const host=new URL(input).hostname;
  const body=JSON.parse(init.body);
  if(host==='home-hub'){
    assert.equal(new URL(input).pathname,'/api/v1/services/switch/turn_off');
    assert.equal(body.entity_id,'switch.fixture');
    return Response.json({entity_id:body.entity_id,status:'confirmed_cloud',requested:0,after:0,
      readback_attempts:1,tx_id:'fixture-tx'});
  }
  if (strictMode && body.stream) {
    requests.push({host,model:body.model});
    if (host==='api.deepseek.com' && failSelected) return new Response(null,{status:503});
  } else if (!strictMode) assert.equal(host,'whitebox.invalid');
  if(body.stream===false)return Response.json({choices:[{message:{content:'{}'}}]});
  if (body.messages.at(-1)?.content.includes('验收彩虹')) await wait(250);
  const data=JSON.stringify({model:strictMode?'reported-alias':'whitebox-fixture',choices:[{delta:{content:'从前，一朵小浪花找到了灯塔。'},finish_reason:'stop'}]});
  return new Response('data: '+data+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
};
try {
  await import(pathToFileURL(resolve(process.argv[2])).href);while(!server.listening)await wait(5);
  const base='http://127.0.0.1:'+server.address().port;
  const first='pv-'+randomBytes(16).toString('hex'),next='pv-'+randomBytes(16).toString('hex');
  async function say(room,text,turn,byHeader=false){
    const r=await fetchLocal(base+'/v1/chat/completions?room='+room,{method:'POST',headers:{authorization:'Bearer '+worker,
      'content-type':'application/json','x-personal-turn':String(turn),...(byHeader?{'x-personal-session':room}:{})},
      body:JSON.stringify({store:true,messages:[{role:'user',content:text}]})});
    assert.equal(r.status,200);return (await r.json()).choices[0].message.content;
  }
  async function white(room,query=''){
    const r=await fetchLocal(base+'/internal/console/whitebox/'+room+query,{headers:{authorization:'Bearer '+key}});
    assert.equal(r.status,200);return r.json();
  }
  const wHeads={authorization:'Bearer '+worker};
  assert.equal((await fetchLocal(base+'/v1/cue-phrases')).status,401);
  const cfgURL=base+'/internal/console/cue-scenes', manage={authorization:'Bearer '+key,'Content-Type':'application/json'};
  const lib=await (await fetchLocal(cfgURL,{headers:manage})).json();
  const custom={id:'rainbow',name:'彩虹',keywords:['验收彩虹'],phrases:['我来聊一聊彩虹。'],waitMs:100,enabled:true};
  const filler=Array.from({length:18},(_,i)=>({id:'fixture'+i,name:'临时'+i,keywords:['临时'+i],enabled:false,
    waitMs:350,phrases:Array(12).fill('测试一下超出旧限制的请求体。')}));
  const payload=JSON.stringify({...lib,scenes:[...lib.scenes,...filler,custom]});
  assert(Buffer.byteLength(payload)>8192);
  const changed=await fetchLocal(cfgURL,{method:'PUT',headers:manage,body:payload});assert.equal(changed.status,200);
  assert.equal((await fetchLocal(cfgURL,{method:'PUT',headers:manage,body:payload})).status,409);
  const warm=await (await fetchLocal(base+'/v1/cue-phrases',{headers:wHeads})).json();
  assert.equal(warm.revision,lib.revision+1);assert(warm.phrases.includes(custom.phrases[0]));assert(!warm.phrases.includes(filler[0].phrases[0]));
  const room='pv-'+randomBytes(16).toString('hex');
  const stream=await fetchLocal(base+'/v1/chat/completions?room='+room,{method:'POST',headers:{...wHeads,'x-personal-turn':'11','content-type':'application/json'},
    body:JSON.stringify({stream:true,store:true,messages:[{role:'user',content:'我们聊聊验收彩虹吧。'}]})});
  assert.equal(stream.status,200);assert((await stream.text()).includes(custom.phrases[0]));
  const seen=(await white(room)).turns[0];
  assert.equal(seen.voiceTurn,11);
  assert.deepEqual([seen.cue.sceneId,seen.cue.keyword,seen.cue.phrase,seen.cue.trigger,seen.cue.revision],
    ['rainbow','验收彩虹',custom.phrases[0],'keyword',warm.revision]);
  assert(!seen.reply.text.includes(custom.phrases[0]));
  const missing=await fetchLocal(base+'/internal/console/whitebox/other',{headers:{authorization:'Bearer '+key}});assert.equal(missing.status,404);
  const unauthorized=await fetchLocal(base+'/internal/console/whitebox/'+first);assert.equal(unauthorized.status,401);
  await say(first,'记住，我的书签是月牙。',3);
  await say(first,'只这次简短点，给我讲个故事。',6);
  await say(first,'这种讲法我喜欢。',7);
  await say(next,'我今天拿到好消息了。',1);
  await say(next,'你记得我的书签是什么吗？',2);
  await say(next,'北京现在几点了？',5);
  let a=await white(first),b=await white(next);
  assert.equal(a.total,3);assert.equal(b.total,3);
  const [fact,story,approval]=a.turns,[good,recall,clock]=b.turns;
  assert.equal(fact.voiceTurn,3);assert.equal(fact.route,'memory_action');assert.equal(fact.memories[0].value,'月牙');
  assert.equal(fact.memories[0].source.id,fact.user.id);
  assert.equal(story.route,'model');assert.match(story.style,/仅本轮/);assert.deepEqual(story.recall.items,[]);
  assert.equal(story.voiceTurn,6);assert.equal(story.ordinal,2);assert.equal(story.tool,null);
  const growth=approval.growth.find(e=>e.module==='trait');assert.equal(growth.reply.id,story.reply.id);
  assert.equal(growth.feedback.id,approval.user.id);assert.equal(story.attributedGrowth.find(e=>e.id===growth.id).to,growth.to);
  assert.deepEqual(good.growth,[]);assert.deepEqual(good.attributedGrowth,[]);
  assert.equal(recall.route,'memory');assert.equal(recall.recall.mode,'direct');assert.equal(recall.recall.items[0].id,fact.memories[0].id);
  assert.equal(recall.recall.items[0].source.id,fact.user.id);assert.equal(clock.tool.tool,'clock');assert.equal(clock.voiceTurn,5);
  assert.deepEqual((await white(next,'?offset=1&limit=1')).turns.map(x=>x.reply.id),[recall.reply.id]);
  await say(next,'忘记我的书签。',6);
  const retired=(await white(next)).turns[1];assert.deepEqual(retired.recall.items,[{id:null,topic:'旧版本',value:'',source:null}]);
  assert(!JSON.stringify(await white(first)).includes('月牙'));assert(!JSON.stringify(await white(next)).includes('月牙'));
  await say(next,'北京现在几点了？',10,true);
  assert.equal((await white(next)).turns.at(-1).voiceTurn,null);
  // A reconnect can reuse the native counter. Both candidate replies must lose their timing join, even across pages.
  await say(first,'北京现在几点了？',3);
  const recentDuplicate=(await white(first,'?offset=0&limit=1')).turns[0];
  const earlierDuplicate=(await white(first,'?offset=3&limit=1')).turns[0];
  assert.equal(recentDuplicate.voiceTurn,null);assert.equal(recentDuplicate.tool.tool,'clock');
  assert.equal(earlierDuplicate.voiceTurn,null);assert.equal(earlierDuplicate.reply.id,fact.reply.id);
  chat=new DatabaseSync(join(dir,'conversations.sqlite'));
  for(const [id,role,text] of [['old-u','user','旧问题'],['old-a','assistant','旧回答']]){
    chat.prepare('INSERT INTO conversation(id,session_id,account_id,role,text,ts) VALUES(?,?,?,?,?,?)').run(id,'historical',owner,role,text,Date.now());
  }
  const old=(await white('historical')).turns[0];
  assert.equal(old.user,null);assert.equal(old.route,null);assert.equal(old.recall,null);assert.equal(old.tool,null);assert.equal(old.voiceTurn,null);
  assert.equal(old.modelReceipt,null);
  process.env.BRAIN_HOMEHUB_DEVICES=JSON.stringify([{id:'switch.fixture',name:'灯',area:'测试书房',aliases:[],write:true}]);
  process.env.HOMEHUB_VOICE_TOKEN=randomBytes(16).toString('hex');
  const homeRoom='pv-'+randomBytes(16).toString('hex');
  assert.match(await say(homeRoom,'关测试书房灯',1),/中控已回读/);
  const homeTurn=(await white(homeRoom)).turns[0];
  assert.equal(homeTurn.route,'home');
  assert.deepEqual(homeTurn.tool.operation,{verified:true,transaction:'fixture-tx'});
  assert.match(await say(homeRoom,'关测试厨房灯',2),/没有匹配/);
  assert.equal((await white(homeRoom)).turns.at(-1).tool.operation.verified,false);
  console.log('PASS personal home: authenticated completion and owner whitebox linked to simulated device receipt.');
  strictMode=true;
  process.env.BRAIN_STRICT_LLM_MODEL='deepseek-v4-flash';
  const providers=join(dir,'providers.json');
  process.env.PERSONAL_PROVIDERS_FILE=providers;
  const profile={id:'private-flash',name:'test',kind:'llm',driver:'deepseek',
    config:{DEEPSEEK_MODEL:'deepseek-v4-flash'},secrets:{DEEPSEEK_API_KEY:randomBytes(16).toString('hex')}};
  const profiles={version:1,revision:1,active:{llm:profile.id,asr:null,tts:null},profiles:[profile]};
  writeFileSync(providers,JSON.stringify(profiles));
  const strictRoom='pv-'+randomBytes(16).toString('hex');
  await say(strictRoom,'讲一个树叶的小故事。',1);
  const okModel=(await white(strictRoom)).turns.at(-1).modelReceipt;
  assert.deepEqual(okModel,{locked:'deepseek-v4-flash',profile:'private-flash',requested:'deepseek-v4-flash',reported:'reported-alias'});
  assert.match(await say(strictRoom,'刚才是哪版模型回答的？',8),/reported-alias/);
  failSelected=true;
  assert.match(await say(strictRoom,'说说茉莉花的香气。',2),/锁定的模型暂时不可用/);
  const failed=(await white(strictRoom)).turns.at(-1);
  assert.equal(failed.route,'model_unavailable');assert.equal(failed.modelReceipt.requested,okModel.requested);
  assert.equal(failed.modelReceipt.reported,null);
  const duringOutage=requests.length;
  assert.match(await say(strictRoom,'上海现在几点？',9),/点/);
  assert.equal((await white(strictRoom)).turns.at(-1).tool.tool,'clock');
  assert.equal(requests.length,duringOutage);
  failSelected=false;
  assert.match(await say(strictRoom,'讲一个关于海边的小故事。',10),/小浪花/);
  assert.deepEqual((await white(strictRoom)).turns.at(-1).modelReceipt,okModel);
  writeFileSync(providers,'{');
  assert.match(await say(strictRoom,'聊聊清晨的山谷。',3),/锁定的模型暂时不可用/);
  assert.equal((await white(strictRoom)).turns.at(-1).modelReceipt.requested,null);
  await say(strictRoom,'北京现在几点了？',4);
  const localClock=(await white(strictRoom)).turns.at(-1);
  assert.equal(localClock.tool.tool,'clock');assert.equal(localClock.modelReceipt,null);
  assert.deepEqual(requests,[1,2,3].map(()=>({host:'api.deepseek.com',model:'deepseek-v4-flash'})));
  console.log('PASS strict-model: selected chat, provider failure with independent clock, explicit recovery on the same model, invalid selection (zero fallback requests), independent clock, observed alias and missing legacy receipt.');
  console.log('PASS whitebox: 2 independent rooms; exact voice IDs; tool, source, growth and recall receipts; pagination and duplicate native counters; erased versions; missing legacy anchors; owner authentication.');
} finally {
  globalThis.fetch=fetchLocal;Server.prototype.listen=listen;chat?.close();
  if(server?.listening)await new Promise(resolve=>server.close(resolve));
  rmSync(dir,{recursive:true,force:true});
}
process.exit(0);
