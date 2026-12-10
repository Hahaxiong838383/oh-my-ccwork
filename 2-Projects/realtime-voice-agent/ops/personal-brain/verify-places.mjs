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
let server,unknown=false;
const requests=[];
Server.prototype.listen=function(_port,...args){server=this;return listen.call(this,0,'127.0.0.1',...args.slice(1));};
const row=(id,name,lat,type,hours)=>({osm_type:'node',osm_id:id,name,lat:String(lat),lon:'116.315',type,extratags:{opening_hours:hours}});
globalThis.fetch=async(input,init)=>{
  const u=new URL(input);
  assert.ok(['nominatim.openstreetmap.org','private-map.invalid'].includes(u.hostname),u.hostname);
  requests.push(u);
  if(live){assert.equal(u.hostname,'nominatim.openstreetmap.org');const res=await original(input,init);console.log('public HTTP',res.status,u.searchParams.get('q'));return res;}
  if(!u.searchParams.has('viewbox'))return Response.json([row(1,u.searchParams.get('q'),39.893,'station','')]);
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
    process.env.BRAIN_PLACES_PROVIDER='nominatim';process.env.BRAIN_PLACES_NOMINATIM='https://private-map.invalid';process.env.BRAIN_PLACES_ALLOW_LOCATION='1';
    unknown=true;
    assert.match((await post('/places',point)).text,/无法确认/);
    const count=requests.length;
    await ask('关闭外部搜索');assert.match((await post('/places',point)).text,/关闭/);assert.equal(requests.length,count);
    let files=0;
    for(const f of readdirSync(dir).filter(f=>f.includes('sqlite'))){const bytes=readFileSync(join(dir,f));files++;
      for(const marker of ['39.894329','我家附近','B营业店'])assert.ok(!bytes.includes(Buffer.from(marker)),f+' persisted '+marker);}
    assert.ok(files>0);console.log('PASS A near closed/B open/C unknown, straight line and dated hours, cache, all unknown, blocked/disabled/house address zero outflow, coordinates and results absent from disposable SQLite');
  }
}finally{
  globalThis.fetch=original;Server.prototype.listen=listen;
  if(server?.listening){server.closeAllConnections();await new Promise(r=>server.close(r));}
  rmSync(dir,{recursive:true,force:true});
}
