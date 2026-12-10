// User-initiated landmark search, private location gate and SQLite privacy checks.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync,readdirSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {Server} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
const dir=mkdtempSync(join(tmpdir(),'xiaoke-places-')),key=randomBytes(32).toString('hex'),room='pv-'+randomBytes(16).toString('hex');
const live=process.env.PLACES_LIVE==='1';
Object.assign(process.env,{BRAIN_DATA_DIR:dir,BRAIN_OWNER_ID:'map-fixture',BRAIN_WORKER_KEY:key,BRAIN_UPSTREAM_BASE_URL:'https://llm.invalid/v1',BRAIN_UPSTREAM_API_KEY:'fixture',BRAIN_UPSTREAM_MODEL:'fixture'});
delete process.env.BRAIN_PLACES_PROVIDER;delete process.env.BRAIN_PLACES_NOMINATIM;delete process.env.BRAIN_PLACES_ALLOW_LOCATION;
if(!live)process.env.BRAIN_TEST_NOW_MS=String(Date.parse('2026-12-10T07:00:00Z'));
const original=globalThis.fetch,listen=Server.prototype.listen;
let server,unknown=false,primaryOffline=false;
const photonRequests=[];
const requests=[];
Server.prototype.listen=function(_port,...args){server=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
const row=(id,name,lat,type,hours)=>({osm_type:'node',osm_id:id,name,lat:String(lat),lon:'116.315',type,extratags:{opening_hours:hours}});
globalThis.fetch=async(input,init)=>{
  const u=new URL(input);
  if(u.hostname==='llm.invalid')return new Response('data: '+JSON.stringify({choices:[{delta:{content:'这是另外一轮对话。'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  if(u.hostname==='photon.komoot.io'){
    assert.equal(live,false);photonRequests.push(u);
    const feature=(id,name,lat,kind,hours,key='amenity')=>({type:'Feature',geometry:{type:'Point',coordinates:[116.315,lat]},
      properties:{name,countrycode:'CN',osm_type:'N',osm_id:id,osm_key:key,osm_value:kind,extra:hours?{opening_hours:hours}:undefined}});
    const requested=u.searchParams.get('q');
    const features=requested?[feature(70,requested,39.894,'station','','railway'),feature(71,requested,39.921,'bus_stop','','highway')]:
      [feature(72,'关门的店',39.8941,'cafe','02:00-03:00'),feature(73,'开门的店',39.895,'cafe','24/7'),
        feature(74,'资料不足的店',39.8945,'cafe',''),feature(75,'标签错误',39.89401,'cafe','24/7','shop')];
    return Response.json({type:'FeatureCollection',features});
  }
  assert.ok(['nominatim.openstreetmap.org','private-map.invalid'].includes(u.hostname),u.hostname);
  requests.push(u);
  if(live){assert.equal(u.hostname,'nominatim.openstreetmap.org');const res=await original(input,init);console.log('public HTTP',res.status,u.searchParams.get('q'));return res;}
  if(primaryOffline)return new Response('',{status:503});
  if(!u.searchParams.has('viewbox'))return Response.json([row(1,u.searchParams.get('q'),u.searchParams.get('q')==='北京西站'?39.893:39.8938,'station','')]);
  return Response.json([row(2,'A近店',39.8931,'cafe',unknown?'':'00:00-00:01'),row(3,'B营业店',39.894,'cafe',unknown?'':'24/7'),row(4,'C无资料',39.8932,'cafe','')]);
};
try{
  await import(pathToFileURL(resolve(process.argv[2])).href);
  while(!server?.listening)await delay(10);
  const url='http://127.0.0.1:'+server.address().port+'/v1';
  const headers={'content-type':'application/json','authorization':'Bearer '+key,'x-personal-session':room};
  async function post(path,data){const r=await original(url+path,{method:'POST',headers,body:JSON.stringify(data)});assert.equal(r.status,200);return r.json();}
  const ask=text=>post('/chat/completions?room='+room,{messages:[{role:'user',content:text}],store:true});
  const val=r=>r.choices[0].message.content;
  const point={lat:39.894329,lon:116.315,category:'咖啡店'};
  assert.match(val(await ask('北京西站附近还开门的咖啡店')),/开放街图/);
  assert.match((await post('/places',point)).text,/未启用/);
  assert.match(val(await ask('用开放街图查我家附近的咖啡店')),/公共地标/);assert.equal(requests.length,0);
  const sample=await ask('用开放街图查北京西站附近还开门的咖啡店');
  if(live)console.log('public lookup reply',val(sample));
  assert.ok(sample.sources.length>0 && sample.sources.every(p=>p.url.startsWith('https://www.openstreetmap.org/') && p.title.includes('OpenStreetMap')));
  if(live){console.log(JSON.stringify({live:true,text:val(sample),sources:sample.sources}));}
  else {
    assert.match(val(sample),/B营业店.+直线约\d+米.+24\/7/);
    assert.ok(!val(sample).includes('A近店'));assert.equal(requests.length,2);
    await ask('用开放街图查北京西站附近还开门的咖啡店');assert.equal(requests.length,2);
    const openQuestion='用开放街图查附近还开门的咖啡店';
    const questionIn=async (r,content)=>{const res=await original(url+'/chat/completions',{method:'POST',headers:{...headers,'x-personal-session':r},body:JSON.stringify({messages:[{role:'user',content}],store:false})});assert.equal(res.status,200);return res.json();};
    const secondRoom='pv-'+randomBytes(16).toString('hex');
    const seen=()=>requests.map(u=>u.searchParams.get('q'));
    const coffeeRoom='pv-'+randomBytes(16).toString('hex');
    const coffeeAsk=text=>questionIn(coffeeRoom,text);
    const beforeCoffee=requests.length;
    assert.match(val(await coffeeAsk('你帮我找找附近的咖啡厅')),/公共地标.*开放街图/);
    assert.match(val(await coffeeAsk('北京西站')),/要用开放街图.*咖啡厅/);
    assert.equal(requests.length,beforeCoffee);
    const coffee=await coffeeAsk('可以');
    assert.match(val(coffee),/直线约\d+米/);assert.ok(coffee.sources?.length);
    assert.doesNotMatch(val(await coffeeAsk('写一个在附近的咖啡厅相遇的故事')),/公共地标|直线约/);
    console.log('PASS spoken cafe, landmark, same-room map consent and fictional counterexample');
    assert.match(val(await ask(openQuestion)),/公共地标/);
    const follow=await ask('就从北京南站出发。');
    console.log('LANDMARK_FOLLOWUP',JSON.stringify({text:val(follow),tool:follow.tool,requests:seen(),sources:follow.sources?.length??0}));
    assert.match(val(follow),/B营业店.*直线约/);
    assert.deepEqual(seen().slice(-2),['北京南站','[cafe]']);
    assert.equal(follow.sources[0].url,'https://www.openstreetmap.org/node/3');
    let n=requests.length;
    assert.match(val(await ask('上海虹桥站附近还开门的咖啡店')),/开放街图/);
    assert.equal(requests.length,n);
    const consent=await ask('就用开放街图');
    assert.match(val(consent),/B营业店/);
    assert.deepEqual(seen().slice(n),['上海虹桥站']); // Both fixture stations have the same cached search area.
    n=requests.length;
    assert.match(val(await ask('别用开放街图查南京南站附近的药店')),/没有查询|未查询/);
    assert.equal(requests.length,n);
    await ask(openQuestion);
    assert.match(val(await ask('我家在安宁小区')),/公共地标/);
    assert.equal(requests.length,n);
    await ask(openQuestion);
    assert.match(val(await ask('我朋友住在翠园小区')),/公共地标/);
    assert.equal(requests.length,n);
    await ask(openQuestion);
    assert.doesNotMatch(val(await questionIn(secondRoom,'广州南站')),/B营业店/);
    assert.equal(requests.length,n);
    await ask('现在几点');
    assert.doesNotMatch(val(await ask('成都东站')),/B营业店/);
    assert.equal(requests.length,n);
    await ask(openQuestion);
    await ask('这轮不要联网，北京西站');
    assert.equal(requests.length,n);
    console.log('PASS two-turn public landmark, explicit map choice, private address, new call, intervening clock and network refusal');
    primaryOffline=true;
    const retryQuestion='用开放街图查广州南站附近还开门的咖啡店';
    assert.match(val(await ask(retryQuestion)),/Photon.*广州南站/);
    assert.equal(photonRequests.length,0);
    await questionIn(secondRoom,'可以');assert.equal(photonRequests.length,0);
    const accepted=await ask('可以');
    assert.match(val(accepted),/开门的店.*直线约.*24\/7/);
    assert.equal(accepted.sources[0].url,'https://www.openstreetmap.org/node/73');
    assert.deepEqual(photonRequests.map(u=>u.pathname),['/api/','/reverse']);
    assert.equal(photonRequests[0].searchParams.get('q'),'广州南站');
    assert.equal(photonRequests[1].searchParams.get('lat'),'39.894');
    assert.equal(photonRequests[1].searchParams.get('osm_tag'),'amenity:cafe');
    const countPhoton=photonRequests.length;
    const beforeOptIn=requests.length;
    assert.match(val(await ask('用备用地图查广州南站附近的咖啡店')),/Photon.*广州南站/);
    assert.equal(requests.length,beforeOptIn);assert.equal(photonRequests.length,countPhoton);
    assert.match(val(await ask('换用备用地图')),/关门的店.*直线约/);
    assert.equal(requests.length,beforeOptIn);assert.equal(photonRequests.length,countPhoton);
    await ask(retryQuestion);await ask('不用了');assert.equal(photonRequests.length,countPhoton);
    await ask(retryQuestion);await ask('现在几点');await ask('可以');assert.equal(photonRequests.length,countPhoton);
    await ask('用 Photon 查我家附近的咖啡店');assert.equal(photonRequests.length,countPhoton);
    const directPhoton=await ask('用 Photon 查广州南站附近的咖啡店');
    assert.match(val(directPhoton),/关门的店.*直线约/);
    assert.equal(photonRequests.length,countPhoton,'repeat public landmark should use the cache');
    await ask(retryQuestion);
    const offlineSwitch=await ask('这轮不要联网，换用备用地图');
    assert.match(val(offlineSwitch),/这轮已关闭外部查询，没有查询地图/);
    assert.equal(offlineSwitch.tool,'search');
    assert.equal(offlineSwitch.sources?.length??0,0);
    assert.equal(photonRequests.length,countPhoton);
    console.log('PASS same-turn network refusal answers the map confirmation directly');
    primaryOffline=false;
    process.env.BRAIN_PLACES_PROVIDER='nominatim';process.env.BRAIN_PLACES_ALLOW_LOCATION='1';
    process.env.BRAIN_PLACES_NOMINATIM='https://photon.komoot.io';
    assert.match((await post('/places',point)).text,/未启用/);assert.equal(photonRequests.length,countPhoton);
    console.log('PASS named public Photon opt-in, declined/offline and cross-room zero calls, nearest/open and no handset coordinates');
    process.env.BRAIN_PLACES_PROVIDER='nominatim';process.env.BRAIN_PLACES_NOMINATIM='https://private-map.invalid';process.env.BRAIN_PLACES_ALLOW_LOCATION='1';
    unknown=true;
    assert.match((await post('/places',point)).text,/无法确认/);
    const count=requests.length;
    await ask('关闭外部搜索');assert.match((await post('/places',point)).text,/关闭/);assert.equal(requests.length,count);
    let files=0;
    for(const f of readdirSync(dir).filter(f=>f.includes('sqlite'))){const bytes=readFileSync(join(dir,f));files++;
      for(const marker of ['39.894329','我家附近','安宁小区','翠园小区','B营业店','开门的店'])assert.ok(!bytes.includes(Buffer.from(marker)),f+' persisted '+marker);}
    assert.ok(files>0);console.log('PASS A near closed/B open/C unknown, straight line and dated hours, cache, all unknown, blocked/disabled/house address zero outflow, coordinates and results absent from disposable SQLite');
  }
}finally{
  globalThis.fetch=original;Server.prototype.listen=listen;
  if(server?.listening){server.closeAllConnections();await new Promise(r=>server.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
