import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Server} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
const live=process.env.TRANSLATION_LIVE==='1';
if(live && !process.env.PERSONAL_PROVIDERS_FILE)throw Error('selected private model profile required');
const observations=[];
const dir=mkdtempSync(join(tmpdir(),'xiaoke-delivery-'));
const key=randomBytes(32).toString('hex'),room='pv-'+randomBytes(16).toString('hex');
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'delivery-fixture',BRAIN_WORKER_KEY:key,
 BRAIN_UPSTREAM_BASE_URL:'https://text-fixture.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'test-selection'});
const original=globalThis.fetch,listen=Server.prototype.listen;
let server,modelRequests=0,translations=0,turn=0,fixtureTranslations=[];
Server.prototype.listen=function(_port,...args){server=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
const english='Check AX-17 and B2 at 3.5 mm.', chinese='请检查 AX-17、B2 和 3.5 毫米接口';
globalThis.fetch=async(input,init)=>{
 assert.equal(new URL(input).hostname,live?'api.deepseek.com':'text-fixture.invalid');
 const request=JSON.parse(init.body);
 modelRequests++;
 if(live){
   assert.equal(request.model,'deepseek-v4-flash');
   const isTranslation=request.stream===false && request.messages[0].content.includes('翻译');
   if(isTranslation)translations++;
   const upstream=await original(input,init);
   if(isTranslation && upstream.ok)observations.push((await upstream.clone().json()).model);
   return upstream;
 }
 if(request.stream===false){
   const isTranslation=request.messages[0].content.includes('翻译');
   if(isTranslation)translations++;
   if(isTranslation && fixtureTranslations.length)
     return Response.json({model:'observed-fixture',choices:[{message:{content:fixtureTranslations.shift()}}]});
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
 if(!live){
   const once=await say('这次只说一两句，慢一点，表情收一点，为什么地球会有四季？');
   const meta=once.events.findIndex(x=>x.personal_delivery?.speech_rate==='slow' && x.personal_delivery?.motion==='subtle');
   assert.ok(meta>=0 && meta<once.events.findIndex(x=>x.choices[0].delta.content?.includes('地轴')));
   const next=await say('介绍一个和宇宙有关的小知识');assert.ok(!next.events.some(x=>x.personal_delivery?.motion==='subtle'));
 }
 const examples=live ? [[chinese,'AX-17','B2','3.5'],['请核对 ZX-42 和 C7 的 2.5 毫米插头','ZX-42','C7','2.5']] : [[chinese,'AX-17','B2','3.5']];
 const pairs=[];
 for(const [source,model,part,diameter] of examples){
   const before=translations,first=await say('把这句翻成英文：'+source);
   assert.equal(translations,before+1);
   const translation=first.events.find(x=>x.personal_delivery?.bilingual)?.personal_delivery.bilingual;
   assert.equal(translation?.source,source);
   const output=translation.translated;
   assert.ok(output.includes(model)&&output.includes(part),output);
   assert.match(output,new RegExp(diameter.replace('.','\\.')+'\\s*(?:mm|millimet(?:er|re)s?)','i'));
   const requestsBeforeReplay=modelRequests;
   const replay=await say('慢读英文');
   const profile=replay.events.findIndex(x=>x.personal_delivery?.bilingual?.translated===output && x.personal_delivery.speech_rate==='slow');
   assert.ok(profile>=0 && profile<replay.events.findIndex(x=>x.choices[0].delta.content?.includes(model)));
   assert.equal(translations,before+1);
   assert.ok(replay.content.includes(output));assert.ok(!replay.content.includes('按慢速朗读'));
   const natural=await say('把刚才的英文译文读慢一点。');
   const slowPair=natural.events.find(e=>e.personal_delivery?.bilingual)?.personal_delivery;
   assert.equal(natural.content,output,'full slow-read command must replay the same translation');
   assert.equal(slowPair?.speech_rate,'slow');
   assert.equal(slowPair?.bilingual?.translated,output);
   assert.equal(translations,before+1);
   const sourceReplay=await say('请把原文念慢一些');
   assert.equal(sourceReplay.content,source);
   assert.ok(sourceReplay.events.some(e=>e.personal_delivery?.bilingual?.source===source && e.personal_delivery.speech_rate==='slow'));
   assert.equal(translations,before+1);
   for(const command of ['请按照正常语速朗读英文。','你按照正常语速朗读英文']){
     const normal=await say(command);
     assert.equal(normal.content,output);
     const normalProfile=normal.events.find(e=>e.personal_delivery?.bilingual)?.personal_delivery;
     assert.ok(normalProfile && normalProfile.speech_rate!=='slow');
   }
   assert.equal(modelRequests,requestsBeforeReplay,'replay must not send a model request');
   console.log('PASS natural slow replay of the previous translation and source, original text, zero model calls');
   if(!live){
     for(const text of ['“慢读英文”是什么意思？','帮我导航去车站','百度英文','请把法文译文读慢一点']){
       const other=await say(text);
       assert.ok(!other.events.some(e=>e.personal_delivery?.bilingual),text);
       assert.ok(!other.content.includes(output),text);
     }
   }
   await say('换个译法');assert.equal(translations,before+2);
   pairs.push({source,translated:output,providerRequests:2,slowReplayRequests:0});
 }
 if(!live){
   const question='把这句翻成英文：检查 AX-17、B2，插头 3.5 毫米，电源 12 伏';
   const bad='Connect AX-170 and B20 with a 3.5-volt plug and a 12-millimeter supply.';
   const good='Connect AX-17 and B2 with a 3.5-millimeter plug and a 12-volt supply.';
   fixtureTranslations=[bad,bad,bad,good];
   const start=translations;
   const failed=await say(question);
   assert.equal(translations,start+2);
   assert.match(failed.content,/核对/);
   assert.doesNotMatch(failed.content,/AX-170|B20|Connect/);
   assert.ok(!failed.events.some(e=>e.personal_delivery?.bilingual));
   const stale=await say('慢读英文');
   assert.match(stale.content,/没有可朗读的译文/);
   assert.equal(translations,start+2);
   const fixed=await say(question);
   assert.equal(translations,start+4);
   assert.equal(fixed.content,good);
   assert.equal(fixed.events.find(e=>e.personal_delivery?.bilingual)?.personal_delivery.bilingual.translated,good);
   const reread=await say('慢读英文');
   assert.equal(reread.content,good);
   assert.equal(translations,start+4);
   fixtureTranslations=['Check the 3.5毫米 interfaces of X17 and B2.'];
   const fromVoice=await say('把这句翻成英文：检查X17和B2的3.5毫米接口');
   assert.equal(translations,start+5);
   assert.equal(fromVoice.content,'Check the 3.5 mm interfaces of X17 and B2.');
   assert.equal(fromVoice.events.find(e=>e.personal_delivery?.bilingual)?.personal_delivery.bilingual.translated,fromVoice.content);
   console.log('PASS private voice stream rejects both bad outputs without bilingual frames, does not replay an older pair, then speaks only the corrected retry');
 }
 process.env.BRAIN_TRANSLATION_ENABLED='0';
 const count=translations,off=await say('换个译法');
 assert.equal(translations,count);assert.match(off.content,/不可用|未开启|已关闭/);
 assert.ok(!off.events.some(e=>e.personal_delivery?.bilingual));assert.ok(!off.content.includes(pairs.at(-1).translated));
 if(live)console.log(JSON.stringify({passed:true,requested:'deepseek-v4-flash',reported:observations,pairs,disabled:'unavailable'}));
 if(!live)console.log('PASS one-off slow/subtle before spoken text then reset; voice translation carries both AX-17/B2/3.5 mm captions before playback, slow reads the translated string without a model call; retranslation invokes the model');
}finally{globalThis.fetch=original;Server.prototype.listen=listen;if(server?.listening){server.closeAllConnections();await new Promise(r=>server.close(r));}rmSync(dir,{recursive:true,force:true});}
