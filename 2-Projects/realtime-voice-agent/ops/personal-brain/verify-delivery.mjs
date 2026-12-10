import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Server} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
const dir=mkdtempSync(join(tmpdir(),'xiaoke-delivery-'));
const key=randomBytes(32).toString('hex'),room='pv-'+randomBytes(16).toString('hex');
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'delivery-fixture',BRAIN_WORKER_KEY:key,
 BRAIN_UPSTREAM_BASE_URL:'https://text-fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'test-selection'});
const original=globalThis.fetch,listen=Server.prototype.listen;
let server,translations=0,turn=0;
Server.prototype.listen=function(_port,...args){server=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
const english='Check AX-17 and B2 at 3.5 mm.', chinese='请检查 AX-17、B2 和 3.5 毫米接口';
globalThis.fetch=async(input,init)=>{
 assert.equal(new URL(input).hostname,'text-fixture.invalid');
 const request=JSON.parse(init.body);
 if(request.stream===false){
   if(request.messages[0].content.includes('翻译'))translations++;
   return Response.json({model:'observed-fixture',choices:[{message:{content:english}}]});
 }
 const body={choices:[{delta:{content:'地轴有倾角，地球也绕太阳公转。'},finish_reason:'stop'}]};
 return new Response('data: '+JSON.stringify(body)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
};
try{
 await import(pathToFileURL(resolve(process.argv[2])).href);while(!server?.listening)await delay(5);
 async function say(text){
   const r=await original('http://127.0.0.1:'+server.address().port+'/v1/chat/completions?room='+room,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+key,'x-personal-turn':String(++turn)},
     body:JSON.stringify({messages:[{role:'user',content:text}],store:true,stream:true})});
   assert.equal(r.status,200);const raw=await r.text();assert.ok(raw.includes('[DONE]'),raw.slice(-160));
   const events=raw.split('\n').filter(s=>s.startsWith('data: {')).map(s=>JSON.parse(s.slice(5)));
   return {events,content:events.map(v=>v.choices?.[0]?.delta?.content||'').join('')};
 }
 const once=await say('这次只说一两句，慢一点，表情收一点，为什么地球会有四季？');
 const meta=once.events.findIndex(x=>x.personal_delivery?.speech_rate==='slow' && x.personal_delivery?.motion==='subtle');
 assert.ok(meta>=0 && meta<once.events.findIndex(x=>x.choices[0].delta.content?.includes('地轴')));
 const next=await say('介绍一个和宇宙有关的小知识');assert.ok(!next.events.some(x=>x.personal_delivery?.motion==='subtle'));
 const first=await say('把这句翻成英文：'+chinese);
 const before=translations;assert.ok(before>=1);
 assert.equal(first.events.find(x=>x.personal_delivery?.bilingual)?.personal_delivery.bilingual.source,chinese);
 const slow=await say('慢读英文');
 const profile=slow.events.findIndex(x=>x.personal_delivery?.bilingual?.translated===english && x.personal_delivery.speech_rate==='slow');
 assert.ok(profile>=0 && profile<slow.events.findIndex(x=>x.choices[0].delta.content?.includes('AX-17')));
 assert.equal(translations,before);assert.ok(slow.content.includes(english));assert.ok(!slow.content.includes('按慢速朗读'));
 await say('换个译法');assert.ok(translations>before);
 console.log('PASS one-off slow/subtle before spoken text then reset; voice translation carries both AX-17/B2/3.5 mm captions before playback, slow reads the translated string without a model call; retranslation invokes the model');
}finally{globalThis.fetch=original;Server.prototype.listen=listen;if(server?.listening){server.closeAllConnections();await new Promise(r=>server.close(r));}rmSync(dir,{recursive:true,force:true});}
