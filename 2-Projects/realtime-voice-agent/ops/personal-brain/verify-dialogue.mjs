// Real private HTTP routes, isolated SQLite and optionally the public dictionaries. No device credentials.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {Server} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
const dir=mkdtempSync(join(tmpdir(),'private-dialogue-http-')), key=randomBytes(32).toString('hex');
const headers={authorization:'Bearer '+key,'content-type':'application/json'};
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'dialogue-test',BRAIN_WORKER_KEY:key,
  BRAIN_UPSTREAM_BASE_URL:'https://dialogue-test.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'mock-chat'});
const listen=Server.prototype.listen, realFetch=globalThis.fetch;
const lookups=[],chats=[];
const live=process.env.HANZI_LIVE==='1';
let service;
Server.prototype.listen=function(port,...args){service=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
globalThis.fetch=async (url,init)=>{
  const target=new URL(url);
  if(['zdic.net','www.moedict.tw'].includes(target.hostname)){
    lookups.push(decodeURIComponent(target.pathname));
    if(live) return realFetch(url,init);
    const chars={'添':['氵','忝','tiān'],'填':['土','真','tián']};
    const word=decodeURIComponent(target.pathname.split('/').pop());
    if(['银行','行走'].includes(word)) return new Response(`<title>${word}的意思|汉典</title><span class="meta-pinyin">${word==='银行'?'yín háng':'xíng zǒu'} <button></button></span>`);
    if(word==='行') return new Response('<title>行 háng - 汉典</title><span>部首</span><a class="meta-radical">彳</a><span class="meta-pinyin">háng </span><span class="meta-pinyin">xíng </span>');
    const fields=chars[word];
    if(!fields)return new Response('不存在',{status:404});
    const [rad,phon,py]=fields;
    return new Response(`<title>${word} ${py} - 汉典</title><span>部首</span><a class="meta-radical">${rad}</a><span>字形结构</span><span>左右结构</span><span>字形分析</span><span>形声；从${rad}、${phon}声</span><span class="meta-pinyin">${py} <button></button></span>`);
  }
  assert.equal(target.host,'dialogue-test.invalid');
  const body=JSON.parse(init.body);chats.push(body.model);
  return Response.json({model:'actual-fixture',choices:[{message:{content:'What would you change about AX-17 and B2 at 3.5 millimeters?'}}]});
};
try {
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while(!service?.listening)await delay(5);
  const room=()=> 'pv-'+randomBytes(16).toString('hex');
  const r=room();
  const say=async(q,session=r)=>{
    const res=await realFetch('http://127.0.0.1:'+service.address().port+'/v1/chat/completions?room='+session,
      {method:'POST',headers,body:JSON.stringify({messages:[{role:'user',content:q}],store:false})});
    assert.equal(res.status,200,q);
    const data=await res.json();return {...data,text:data.choices[0].message.content};
  };
  const add=await say('添加的添怎么写');
  assert.equal(add.dialogue.hanzi.char,'添');assert.match(add.text,/三点水/);assert.match(add.text,/氵＋忝/);
  assert.ok(add.sources.some(s=>decodeURIComponent(s.url).endsWith('/添')));
  const challenged=await say('你确定吗？');assert.match(challenged.text,/添/);
  const before=lookups.length;
  assert.match((await say('没听清')).text,/添/);
  assert.equal(lookups.length,before);
  const fill=await say('我说的是填空的填');
  assert.match(fill.text,/土＋真/);
  const readingRoom=room();
  const readings=await say('银行、行走的行怎么读？',readingRoom);
  assert.match(readings.text,/háng/);assert.match(readings.text,/xíng/);
  const fields=['「银行」中的「行」读音 háng','「行走」中的「行」读音 xíng'];
  for(const field of fields)assert.ok(readings.sources.some(source=>source.title.includes(field)),field);
  assert.ok(readings.sources.every(source=>fields.some(field=>source.title.includes(field))));
  const afterReading=lookups.length;
  const replay=await say('没听清',readingRoom);
  assert.deepEqual(replay.sources,readings.sources);
  assert.equal(lookups.length,afterReading);
  const math=room(); const first=await say('350华氏度是多少摄氏度',math);assert.match(first.text,/176.7/);
  const second=await say('改成375',math);assert.match(second.text,/190.6/);
  assert.match((await say('一公斤等于几升',math)).text,/密度|物质/);
  const arithmetic=room();
  const checkMath=async(question,expression,value)=>{
    const response=await say(question,arithmetic);
    assert.equal(response.tool,'calculator',question);
    assert.deepEqual(response.dialogue.calc.args,{op:'arithmetic',expression},question);
    assert.equal(response.dialogue.calc.value,value,question);
    return response;
  };
  await checkMath('三乘以十三是多少','3*13',39);
  const revised=await checkMath('把三改成五','5*13',65);
  const missing=await checkMath('把3改成5','5*13',undefined);
  assert.equal(missing.dialogue.calc.needsClarification,true);
  await checkMath('3减去3是多少','3-3',0);
  const ambiguous=await checkMath('把三改成五','3-3',undefined);
  assert.equal(ambiguous.dialogue.calc.needsClarification,true);
  assert.match(ambiguous.text,/第几个/);
  const resolved=await checkMath('第二个','3-5',-2);
  await checkMath('换成60','3-60',-57);
  const privateRoom=room();
  await say('关闭外部搜索',privateRoom);
  const blockedBefore=lookups.length;await say('储存的储怎么写？',privateRoom);assert.equal(lookups.length,blockedBefore);
  assert.equal(chats.length,0,'字典、重播、运算不可调用普通模型');
  console.log(JSON.stringify({passed:true,dictionary:live?'public':'fixture',add:add.text,fill:fill.text,readings:readings.text,
    lookupPaths:lookups,math:[first.text,second.text,revised.text,missing.text,ambiguous.text,resolved.text],
    blockedEgress:lookups.length-blockedBefore,chatCalls:chats.length}));
}finally {
  globalThis.fetch=realFetch;Server.prototype.listen=listen;
  if(service?.listening){service.closeAllConnections();await new Promise(r=>service.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
