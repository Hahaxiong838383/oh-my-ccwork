// Exercise private chat and background delivery with an isolated database and in-process provider.
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {Server} from 'node:http';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

const dir=mkdtempSync(join(tmpdir(),'xiaoke-official-'));
const key=randomBytes(32).toString('hex'), providerKey=randomUUID(), model='deepseek-v4-flash';
const profileFile=join(dir,'providers.json');
writeFileSync(profileFile,JSON.stringify({version:1,revision:1,active:{llm:'selected',tts:null,asr:null},
  profiles:[{id:'selected',kind:'llm',driver:'deepseek',name:'test',config:{DEEPSEEK_MODEL:model},secrets:{DEEPSEEK_API_KEY:providerKey}}]}));
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'search-test',BRAIN_WORKER_KEY:key,
  PERSONAL_PROVIDERS_FILE:profileFile,BRAIN_STRICT_LLM_MODEL:model,
  BRAIN_CPA_WEB_SEARCH:'1',BRAIN_UPSTREAM_BASE_URL:'https://relay.invalid/v1',BRAIN_UPSTREAM_API_KEY:randomUUID(),BRAIN_UPSTREAM_MODEL:'unused'});
delete process.env.BRAIN_DEEPSEEK_SEARCH_KEY;
const realFetch=globalThis.fetch,lookup=dns.lookup,listen=Server.prototype.listen;
const source='https://birds.example.org/tern',text='北极燕鸥每年往返于南北半球。';
const datePage='https://birds.example.org/edition';
const datedAnswer='观测简报 2.1 的发布日期是2025年10月7日。';
const eventSentence='2026年11月27日，候鸟观测站正式启动秋季迁徙监测。';
const press='https://birds.example.org/news';
const published='2026-12-04';
const indexed='2026-12-04T16:00:00Z'; // Already Dec 5 in Beijing.
let missingHeader=false;
let article=false,dispatch=false;
const lead='新华社深圳6月30日电 深圳至中山跨江通道6月30日建成开通。';
const leadAnswer='这条通道在2024年6月30日建成开通。';
const calls=[],searchBodies=[];
let service,empty=false;
dns.lookup=async host=>{assert.equal(host,'birds.example.org');return [{address:'1.1.1.1',family:4}];};
Server.prototype.listen=function(port,...args){service=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
globalThis.fetch=async(url,init)=>{
  const target=new URL(url);calls.push(target.pathname);
  if(target.hostname==='qt.gtimg.cn')return new Response('',{status:503});
  assert.equal(target.origin,'https://api.deepseek.com');
  assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+providerKey);
  const payload=JSON.parse(init.body);
  if(target.pathname==='/v1/tools/search'){
    searchBodies.push(payload);
    assert.equal(payload.need_content,true);
    if(dispatch)return Response.json({results:[{title:'通道报道',url:press,date:'2024-06-30T16:00:00Z',content:lead}]});
    if(article)return Response.json({results:[
      {title:'无关文章',url:source,date:'2026-12-01T12:00:00Z',summary:'这份文章介绍沿海的自然环境。'},
      {title:'研究站消息',url:press,date:indexed,summary:eventSentence,content:(missingHeader?'':'2026-12-04 10:00 来源： 测试通讯社\n')+eventSentence+'2026年11月29日，邻县的图书馆也开幕了。'}
    ]});
    return Response.json({results:empty?[]:[{url:source,title:'北极燕鸥迁徙',summary:text,content:text}]});
  }
  if(target.pathname==='/v1/tools/fetch'){
    if(dispatch && payload.url===press)return Response.json({title:'通道报道',content:'2024-06-30 12:57 来源： 新华社\n'+lead});
    if(payload.url===press)return Response.json({title:'研究站消息',content:eventSentence});
    if(payload.url===datePage)return Response.json({title:'观测简报 2.1',content:'观测简报\nRelease date: Oct. 7, 2025'});
    assert.deepEqual(payload,{url:source});
    return Response.json({title:'北极燕鸥迁徙',content:text});
  }
  assert.equal(target.pathname,'/v1/chat/completions');
  assert.equal(payload.model,model);
  assert.match(payload.messages[0].content,/个人语音伙伴小可/u);
  const directions = payload.messages.filter(message => typeof message.content === 'string').map(message => message.content).join('\n');
  assert.doesNotMatch(directions,/听众是6至10岁儿童|给6至10岁孩子听|不罗列代码或参数/u);
  const facts=JSON.parse(payload.messages.at(-1).content).facts;
  const dated=payload.messages.some(m=>typeof m.content==='string' && m.content.includes('观测简报'));
  const fact=dispatch ? facts.find(f=>f.quote.includes('[本页发稿日 2024-06-30]') && f.quote.includes(lead)) : article ? facts.find(f=>f.quote===eventSentence) : dated ? facts.find(f=>f.quote.includes('2.1') && f.quote.includes('2025年10月7日')) : facts.find(f=>f.quote===text);
  assert.ok(fact);
  const content=JSON.stringify({abstain:false,claims:[{text:dispatch?leadAnswer:article?eventSentence:dated?datedAnswer:text,fact_ids:[fact.id]}]});
  return new Response('data: '+JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
};
try{
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while(!service.listening)await sleep(5);
  const room='pv-'+randomBytes(16).toString('hex'),worker=randomUUID();
  const post=async(path,data)=>{
    const response=await realFetch('http://127.0.0.1:'+service.address().port+'/v1/'+path,{method:'POST',
      headers:{authorization:'Bearer '+key,'content-type':'application/json','x-personal-session':room},body:JSON.stringify(data)});
    assert.equal(response.status,200);return response.json();
  };
  const ask=async (content,store=false)=>post('chat/completions',{messages:[{role:'user',content}],store});
  const cited=result=>{assert.match(result.choices[0].message.content,/南北半球/);assert.equal(result.sources[0].url,source);};
  const count=path=>calls.filter(p=>p==='/v1/tools/'+path).length;
  assert.equal((await post('handoff',{op:'open'})).state,'open');
  cited(await ask('帮我查一下北极燕鸥怎么迁徙'));
  assert.equal(count('search'),1);
  cited(await ask('读刚才的第一条来源的正文'));
  assert.equal(count('fetch'),1);
  cited(await ask('读一下这个网页，北极燕鸥怎么迁徙？ '+source));
  assert.equal(count('fetch'),2);
  const before=calls.length;
  for(const query of ['不要联网，读一下 '+source,'读一下 https://nas.local/admin','读一下 '+source+'?token=sample'])
    assert.equal((await ask(query)).sources?.length??0,0);
  assert.equal(calls.length,before);
  const started=await ask('后台查北极燕鸥迁徙资料');assert.match(started.choices[0].message.content,/任务号/);
  let delivery;
  for(let i=0;i<50 && !delivery;i++){delivery=(await post('background',{op:'take',worker})).delivery;if(!delivery)await sleep(50);}
  assert.equal(delivery?.sources[0].url,source);
  assert.equal((await post('background',{op:'receipt',worker,id:delivery.id,token:delivery.token,outcome:'completed'})).ok,true);
  cited(await ask('读第一条来源的正文'));
  assert.equal(count('fetch'),3);
  const edition=await ask(datePage+'，观测简报 2.1 的发布日期是哪天？');
  assert.equal(edition.choices[0].message.content,datedAnswer);
  assert.equal(edition.sources[0].url,datePage);
  article=true;
  const news=await ask('查一下候鸟观测站的迁徙监测启动消息');
  assert.deepEqual(news.sources.map(s=>s.url),[press]);
  assert.equal(news.sources[0].published_at,published);
  assert.equal(news.sources[0].event_date,'2026-11-27');
  const afterSearch=calls.length;
  assert.match((await ask('这件事是什么时候发生的')).choices[0].message.content,/11月27日/);
  assert.match((await ask('哪天发稿的')).choices[0].message.content,/12月4日/);
  assert.equal(calls.length,afterSearch);
  const reread=await ask('读第一条来源的正文');
  assert.equal(reread.sources[0].published_at,published);
  assert.equal(reread.sources[0].event_date,'2026-11-27');
  const bare=await ask(press+'，这里的观测站何时启动监测？');
  assert.equal(bare.sources[0].published_at,undefined);
  assert.equal(bare.sources[0].event_date,'2026-11-27');
  missingHeader=true;
  const noHeader=await ask('查一下候鸟观测站的迁徙监测启动消息');
  assert.equal(noHeader.sources[0].published_at,undefined);
  const reads=count('fetch');
  const uncertain=await ask('哪天发稿的');
  assert.equal(count('fetch'),reads+1);
  assert.match(uncertain.choices[0].message.content,/原文发稿日期还没核实.+北京时间.+12月5日/);
  article=false;dispatch=true;
  const nFetch=count('fetch');
  const launch=await ask('查一下这条跨江通道是哪天建成开通的');
  assert.equal(count('fetch'),nFetch+1);
  assert.equal(launch.choices[0].message.content,leadAnswer);
  assert.equal(launch.sources[0].published_at,'2024-06-30');
  assert.equal(launch.sources[0].event_date,'2024-06-30');
  assert.equal(launch.sources[0].quote,lead.slice(0,-1));
  dispatch=false;
  empty=true;
  const noResult=await ask('帮我查一下北极燕鸥分布资料');
  assert.equal(noResult.sources?.length??0,0);
  assert.ok(calls.every(path=>['/v1/tools/search','/v1/tools/fetch','/v1/chat/completions'].includes(path)));
  // Exercise the official outbound request itself, including the second validation inside the durable ledger.
  const original='Python 3.13.0 正式版是哪天发布的？请查下载发布页 site:www.python.org';
  const cases=[
    {kind:'persisted',content:'帮我查一下 '+original,store:true,tail:'site:www.python.org'},
    {kind:'temporary',content:'帮我查一下 '+original+' -site:www.example.com。',store:false,tail:'site:www.python.org -site:www.example.com'},
    {kind:'background',content:'后台查'+original+' OR site:docs.python.org？',store:true,tail:'site:www.python.org OR site:docs.python.org'},
  ];
  for(const c of cases){
    const before=searchBodies.length;
    const answer=await ask(c.content,c.store);
    if(c.kind==='background'){
      assert.match(answer.choices[0].message.content,/任务号/);
      let result;
      for(let i=0;i<80&&!result;i++){result=(await post('background',{op:'take',worker})).delivery;if(!result)await sleep(50);}
      assert.ok(result,'background delivery for an empty provider result');
      assert.equal((await post('background',{op:'receipt',worker,id:result.id,token:result.token,outcome:'completed'})).ok,true);
    }
    assert.equal(searchBodies.length,before+1,c.kind+' must reach the official provider exactly once');
    const payload=searchBodies[before];
    assert.ok(payload.query.includes('Python 3.13.0')&&payload.query.endsWith(c.tail),JSON.stringify(payload));
    console.log('SITE_PAYLOAD',c.kind,JSON.stringify(payload));
  }
  for(const suffix of ['site:www.python.org 密码','site:www.python.org 13912345678','site:www.python.org test@example.com',
    'site:www.python.org/private','-site:www.printer.local','site:127.0.0.1','site:www.python.org https://birds.example.org/tern']){
    const before=calls.length;
    const response=await ask('后台查 Python 发布日 '+suffix,true);
    assert.match(response.choices[0].message.content,/个人信息|公开查询/);
    assert.equal(calls.length,before,suffix+' must not reach a provider');
  }
  const mixedBefore=calls.length;
  const mixed=await ask('帮我查一下 Python 发布日 site:www.python.org https://birds.example.org/tern');
  assert.match(mixed.choices[0].message.content,/分开查询/);
  assert.equal(calls.length,mixedBefore,'separate raw URL must not switch a site query to Fetch');
  const beforeQuote=calls.length;
  const marketChoice=await ask('啊搜搜最新的股市');
  assert.match(marketChoice.choices[0].message.content,/哪个市场/);
  assert.equal(calls.length,beforeQuote);
  const unavailable=await ask('A股');
  assert.match(unavailable.choices[0].message.content,/没有取得可核实的最新 A 股/);
  assert.equal(unavailable.sources?.length??0,0);
  assert.deepEqual(calls.slice(beforeQuote),['/q=sh000001,sz399001,sz399006']);
  console.log('PASS spoken market confirmation and quote outage produce zero web fallback calls');
  console.log('PASS private profile, cited Search, selected URL and cited Fetch, background receipt, private/offline links, empty evidence');
}finally{
  globalThis.fetch=realFetch;dns.lookup=lookup;Server.prototype.listen=listen;
  if(service?.listening){service.closeAllConnections();await new Promise(r=>service.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
