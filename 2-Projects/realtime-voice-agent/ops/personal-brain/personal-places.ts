// Private, owner-invoked nearby searches. Public Nominatim receives named public landmarks only.
import {setTimeout as sleep} from 'node:timers/promises';
type Point = {lat:number; lon:number};
export type NearbyRequest = {category:string; openNow:boolean; selected:boolean; landmark?:string};
type Source = {title:string; url:string; date:null};
type Place = Point & {name:string; url:string; kind:string; hours:string};
const tags:Record<string,string>={'咖啡店':'cafe','咖啡馆':'cafe','药店':'pharmacy','餐厅':'restaurant','餐馆':'restaurant'};
const category=/(咖啡店|咖啡馆|药店|餐厅|餐馆)/u;
const publicName=/^[\p{Script=Han}A-Za-z· ]{2,30}(?:站|机场|广场|公园|博物馆|大学|图书馆|体育馆|美术馆)$/u;
const privateHint=/小区|门牌|我家|住址|单元|住处|公司地址|家庭地址|宿舍|住在|密码|验证码|联系人|身份证|电话号|(?:朋友|同事|家人|客户)(?:在|住|去|到)/u;
const official='https://nominatim.openstreetmap.org';
const cache=new Map<string,{at:number;places:Place[]}>();
let inUse=false, nextRequest=0;
function origin():string|undefined {
  try {
    const u=new URL(process.env.BRAIN_PLACES_NOMINATIM || official);
    if(u.protocol!=='https:' || u.username || u.password || u.search || u.hash)return;
    return u.href.replace(/\/$/u,'');
  } catch {return;}
}
export function locationEnabled() {
  const url=origin();
  return !!url && process.env.BRAIN_PLACES_PROVIDER==='nominatim' && process.env.BRAIN_PLACES_ALLOW_LOCATION==='1' && !new URL(url).hostname.replace(/\.$/u,'').endsWith('openstreetmap.org');
}
export function validPoint(lat:unknown,lon:unknown): boolean {
  return typeof lat==='number' && typeof lon==='number' && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat)<=85 && Math.abs(lon)<=180;
}
function meters(a:Point,b:Point) {
  const r=Math.PI/180, v=Math.sin((b.lat-a.lat)*r/2)**2 + Math.cos(a.lat*r)*Math.cos(b.lat*r)*Math.sin((b.lon-a.lon)*r/2)**2;
  return Math.round(12742000*Math.asin(Math.sqrt(Math.min(1,v))));
}
function status(hours:string,now:number) {
  if(hours==='24/7')return 'open';
  if(!hours || /PH|SH|sunrise|sunset|off|\+|"/i.test(hours))return 'unknown';
  // Search is restricted to China; all time ranges below use China Standard Time.
  const local=new Date(now+8*3600000),today=(local.getUTCDay()+6)%7,clock=local.getUTCHours()*60+local.getUTCMinutes();
  const days=['Mo','Tu','We','Th','Fr','Sa','Su'];
  let open=false;
  for(const rule of hours.split(';')){
    const m=/^(?:(Mo|Tu|We|Th|Fr|Sa|Su)(?:-(Mo|Tu|We|Th|Fr|Sa|Su))?\s+)?(\d\d):(\d\d)-(\d\d):(\d\d)$/u.exec(rule.trim());
    if(!m)return 'unknown';
    const [a,b,c,d]=m.slice(3).map(Number),start=a*60+b,end=c*60+d;
    if(a>23 || c>24 || b>59 || d>59 || c===24&&d!==0 || start===end)return 'unknown';
    const first=days.indexOf(m[1]),last=days.indexOf(m[2]||m[1]);
    const applies=(day:number)=>first<0 || (day-first+7)%7<=(last-first+7)%7;
    open ||= start<end ? applies(today)&&clock>=start&&clock<end :
      applies(today)&&clock>=start || applies((today+6)%7)&&clock<end;
  }
  return open?'open':'closed';
}
async function search(root:string,query:Record<string,string>,signal:AbortSignal,canCache:boolean):Promise<Place[]> {
  const url=new URL(root+'/search');
  url.search=new URLSearchParams({format:'jsonv2',countrycodes:'cn',limit:'8',...query}).toString();
  const key=url.href,hit=canCache?cache.get(key):undefined;
  if(hit && hit.at>Date.now()-900000)return hit.places;
  if(inUse)throw Error('busy');
  inUse=true;
  try{
    if(nextRequest>Date.now())await sleep(nextRequest-Date.now(),undefined,{signal});
    nextRequest=Date.now()+1100;
    const resp=await fetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(8000)]),redirect:'error',
      headers:{'user-agent':'XiaokePersonalVoice/1.0 (+https://github.com/Hahaxiong838383)','accept-language':'zh-CN','accept':'application/json'}});
    if(!resp.ok){await resp.body?.cancel();throw Error('provider');}
    const data=await resp.json();if(!Array.isArray(data))throw Error('provider');
    const places:Place[]=[];
    for(const item of data.slice(0,8)){
      if(!item || !['node','way','relation'].includes(item.osm_type) || !Number.isSafeInteger(item.osm_id) ||
        !item.name || typeof item.name!=='string' || !item.lat || !item.lon)continue;
      const lat=Number(item.lat),lon=Number(item.lon);
      if(validPoint(lat,lon)) places.push({name:item.name.slice(0,80),lat,lon,kind:item.type,
        url:'https://www.openstreetmap.org/'+item.osm_type+'/'+item.osm_id,hours:String(item.extratags?.opening_hours||'')});
    }
    if(canCache){if(cache.size>=128)cache.delete(cache.keys().next().value!);cache.set(key,{at:Date.now(),places});}
    return places;
  }finally{inUse=false;}
}
export function placeQuestion(text:string) {
  return category.test(text) && /附近|最近.{0,8}(?:营业|开门|咖啡|药店|餐)/u.test(text) && !/故事|假设|如果我开|取个名字/u.test(text);
}
const mapDeclined=/(?:别|不要|不想|不用|不许|不准|不希望)(?:再)?(?:通过|使用|交给|发给|发到|用|查)?开放街图/u;
function landmark(text:string):string|undefined {
  const name=text.trim().replace(/^[，,：:\s]+/u,'').replace(/[。？！?!，,\s]+$/u,'')
    .replace(/^(?:就从|就在|就以|我现在在|我在|起点是|地标是|从|以|在)/u,'')
    .replace(/(?:为起点|出发|附近|这儿|这里)$/u,'').trim();
  if(publicName.test(name) && !privateHint.test(name) && !/我|你|不要|不是|能否|请问|想去|怎么|从.+到|在.+[站馆园场]/u.test(name))return name;
}
function requestFor(text:string,prior?:NearbyRequest):NearbyRequest|undefined {
  if(placeQuestion(text)){
    const prefix=/^(?:(?:请|帮我|查一下|查找|查询|查|用开放街图|开放街图|用地图)\s*)*(.{2,40}?)附近/u.exec(text.trim());
    return {category:category.exec(text)![1],openNow:/开门|开着|营业|没打烊|还开/u.test(text),
      selected:process.env.BRAIN_PLACES_PROVIDER==='nominatim'||text.includes('开放街图'),landmark:prefix && !privateHint.test(text)?landmark(prefix[1]):undefined};
  }
  if(!prior)return;
  const trimmed=text.trim().replace(/[。？！?!]+$/u,'');
  const choice=/^(?:(?:那就|就|请)?用|选)?开放街图(?:来)?(?:查一下|查询|查找|查)?[，,：:\s]*/u.exec(trimmed);
  const rest=choice?trimmed.slice(choice[0].length):trimmed;
  const name=landmark(rest);
  if(!name && !(choice && !rest) && !privateHint.test(rest) && !mapDeclined.test(text))return;
  return {...prior,selected:prior.selected || !!choice,landmark:name || (choice && !rest ? prior.landmark : undefined)};
}
export async function nearby(text:string, signal:AbortSignal, network:boolean, now:number, location?:Point, prior?:NearbyRequest) {
  const result=(message:string, sources:Source[]=[], followup?:NearbyRequest)=>({text:message,sources,followup});
  const req=requestFor(text,prior);
  if(!req)return;
  if(!network)return result('本通已关闭外部查询，没有查询地图。');
  if(mapDeclined.test(text))return result('好的，这次没有查询开放街图。');
  const root=origin();
  if(!root)return result('私人地图地址配置无效。');
  const name=req.landmark,type=req.category;
  if(!req.selected && !location)
    return result(name?'要用开放街图查这个地标附近的'+type+'吗？可以说“用开放街图”。':'要用开放街图查附近的'+type+'，可以说“用开放街图，从北京西站出发”。',[],req);
  if(location && (!locationEnabled() || !validPoint(location.lat,location.lon)))return result('当前地图未启用本次定位，可口述公共地标。');
  if(!location && !name)return result('从哪个公共地标出发？直接告诉我名字就行。',[],req);
  try {
    let center=location;
    if(!center){
      const anchors=await search(root,{q:name!},signal,true);
      const exact=anchors.filter(p=>p.name===name);
      if(!exact.length)return result('地图没有读回这个公共地标的同名结果，请补充更具体的地标。',[],{...req,landmark:undefined});
      if(exact.some(p=>meters(exact[0],p)>800))return result('地图里有相距较远的同名地标，请换一个更具体的地标。',[],{...req,landmark:undefined});
      center=exact[0];
    }
    const dy=0.012,dx=dy/Math.cos(center.lat*Math.PI/180);
    const box=[center.lon-dx,center.lat+dy,center.lon+dx,center.lat-dy].map(v=>v.toFixed(4)).join(',');
    const nearby=await search(root,{q:'['+tags[type]+']',viewbox:box,bounded:'1',extratags:'1'},signal,!location);
    const candidates=nearby.filter(p=>p.kind===tags[type]).map(p=>({...p,dist:meters(center,p),opening:status(p.hours,now)}))
      .filter(p=>p.dist<=1500).sort((a,b)=>a.dist-b.dist);
    const best=req.openNow ? candidates.find(p=>p.opening==='open') : candidates[0];
    const src=(p:Place)=>({title:p.name+' · © OpenStreetMap contributors',url:p.url,date:null});
    if(!best){
      if(!candidates.length)return result('开放街图本次没有返回这个地标附近的'+type+'。');
      const unknown=candidates.some(p=>p.opening==='unknown');
      return result(unknown?'地图资料不足，无法确认哪家还开门。':'本次返回的地点按地图营业时间都已打烊。',candidates.slice(0,3).map(src));
    }
    const stamp=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(now);
    const evidence=best.opening==='unknown'?'营业状态未知。':'地图标注 '+best.hours+'，按北京时间'+stamp+'推算'+(best.opening==='open'?'营业':'已打烊')+'。';
    return result('本次地图结果中，'+best.name+(location?'按本次大致位置估算，':'')+'距起点直线约'+best.dist+'米。'+evidence,[src(best)]);
  }catch{signal.throwIfAborted();return result('地图查询暂未取得结果，无法确认距离或营业情况。');}
}
