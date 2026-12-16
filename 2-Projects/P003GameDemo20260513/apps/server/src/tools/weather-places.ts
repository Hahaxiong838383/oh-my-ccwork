import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
export type WeatherPlace={province:string;city:string;name:string;station:string;label:string;query:string};
type Row=[string,string,string,string,string[]];
const catalogBytes=readFileSync(new URL('./weather-places.json',import.meta.url));
const catalog=JSON.parse(catalogBytes.toString('utf8')) as {places:Row[];retrieved_at?:string};
const provinces:Record<string,string>={北京:'北京市',上海:'上海市',天津:'天津市',重庆:'重庆市',内蒙古:'内蒙古自治区',广西:'广西壮族自治区',宁夏:'宁夏回族自治区',新疆:'新疆维吾尔自治区',西藏:'西藏自治区',香港:'香港特别行政区',澳门:'澳门特别行政区'};
const places=new Map<string,WeatherPlace>(),aliases=new Map<string,Set<string>>();
const join=(...parts:string[])=>parts.filter((x,i)=>x&&x!==parts[i-1]).join('');
function add(alias:string,station:string){if(!aliases.has(alias))aliases.set(alias,new Set());aliases.get(alias)!.add(station);}
for(const [province,city,name,station,cityAliases] of catalog.places){
 if(!/^101\d{6}$/.test(station)||places.has(station))throw new Error('weather_catalog_invalid');
 const label=join(province,city,name);places.set(station,{province,city,name,station,label,query:label+'天气'});
 const ps=[province,provinces[province]??province+'省'],cs=[city,city+'市',...cityAliases];
 const ns=[name,...(name===city?[name+'市',...cityAliases]:[name+'区',name+'县'])];
 for(const n of ns){add(n,station);for(const p of ps)add(p+n,station);for(const c of cs){add(c+n,station);for(const p of ps)add(p+c+n,station);}}
}
export const WEATHER_PLACE_COUNT=places.size;
export const WEATHER_CATALOG_INFO=Object.freeze({sha256:createHash('sha256').update(catalogBytes).digest('hex'),count:places.size});

const PROVINCE_EXAMPLES:Record<string,[string,string]>={
 河北:['河北','石家庄还是唐山'],河北省:['河北','石家庄还是唐山'],
 山西:['山西','太原还是大同'],山西省:['山西','太原还是大同'],
 辽宁:['辽宁','沈阳还是大连'],辽宁省:['辽宁','沈阳还是大连'],
 吉林省:['吉林','长春还是吉林市'],
 黑龙江:['黑龙江','哈尔滨还是齐齐哈尔'],黑龙江省:['黑龙江','哈尔滨还是齐齐哈尔'],
 江苏:['江苏','南京还是苏州'],江苏省:['江苏','南京还是苏州'],
 浙江:['浙江','杭州还是宁波'],浙江省:['浙江','杭州还是宁波'],
 安徽:['安徽','合肥还是芜湖'],安徽省:['安徽','合肥还是芜湖'],
 福建:['福建','福州还是厦门'],福建省:['福建','福州还是厦门'],
 江西:['江西','南昌还是赣州'],江西省:['江西','南昌还是赣州'],
 山东:['山东','济南还是青岛'],山东省:['山东','济南还是青岛'],
 河南:['河南','郑州还是洛阳'],河南省:['河南','郑州还是洛阳'],
 湖北:['湖北','武汉还是宜昌'],湖北省:['湖北','武汉还是宜昌'],
 湖南:['湖南','长沙还是株洲'],湖南省:['湖南','长沙还是株洲'],
 广东:['广东','广州还是深圳'],广东省:['广东','广州还是深圳'],
 广西:['广西','南宁还是桂林'],广西壮族自治区:['广西','南宁还是桂林'],
 海南:['海南','海口还是三亚'],海南省:['海南','海口还是三亚'],
 四川:['四川','成都还是绵阳'],四川省:['四川','成都还是绵阳'],
 贵州:['贵州','贵阳还是遵义'],贵州省:['贵州','贵阳还是遵义'],
 云南:['云南','昆明还是大理'],云南省:['云南','昆明还是大理'],
 陕西:['陕西','西安还是咸阳'],陕西省:['陕西','西安还是咸阳'],
 甘肃:['甘肃','兰州还是天水'],甘肃省:['甘肃','兰州还是天水'],
 青海:['青海','西宁还是海东'],青海省:['青海','西宁还是海东'],
 台湾:['台湾','台北还是高雄'],台湾省:['台湾','台北还是高雄'],
 内蒙古:['内蒙古','呼和浩特还是包头'],内蒙古自治区:['内蒙古','呼和浩特还是包头'],
 西藏:['西藏','拉萨还是林芝'],西藏自治区:['西藏','拉萨还是林芝'],
 宁夏:['宁夏','银川还是中卫'],宁夏回族自治区:['宁夏','银川还是中卫'],
 新疆:['新疆','乌鲁木齐还是喀什'],新疆维吾尔自治区:['新疆','乌鲁木齐还是喀什'],
};

const DEFAULT_MAIN_STATIONS:Record<string,string>={
 西安:'101110101',
 大同:'101100201',
 中山:'101281701',
 资阳:'101271301',
 甘南:'101161209',
};

export function weatherProvinceClarification(raw:string):string|null {
 const hit=PROVINCE_EXAMPLES[raw];
 return hit?`想查${hit[0]}哪个城市呀？比如${hit[1]}？`:null;
}

export function describeWeatherPlaceFailure(code:string,raw?:string):string {
 if(code==='weather_place_ambiguous'){
  if(raw){
   const prov=weatherProvinceClarification(raw);if(prov)return prov;
   if(raw==='朝阳')return '想查北京朝阳，还是辽宁朝阳市呀？';
   if(raw==='昌江')return '想查海南昌江，还是江西景德镇昌江区呀？';
  }
  return '这个地名对应好几个地方，加上省份再问我吧。';
 }
 if(code==='weather_metric_unsupported')return '这个地区的空气质量数据还没完成校验，这次先不报数值。';
 if(code==='weather_place_unknown')return '暂时没找到这个地方的天气，换个具体省市再问我吧。';
 return '这次天气数据暂时没能通过校验，稍后再试一下吧。';
}

function provinceCandidates(provShort:string):WeatherPlace[] {
 const out:WeatherPlace[]=[];
 for(const p of places.values()){
  if(p.province===provShort&&p.city===p.name){out.push({...p});if(out.length>=3)break;}
 }
 return out;
}

export function inspectWeatherPlace(raw:string,context?:{province?:string}):{status:'unique'|'ambiguous'|'unknown'|'invalid';candidates:WeatherPlace[]} {
 if(typeof raw!=='string'||!/^[\u4e00-\u9fff]{1,40}$/.test(raw))return {status:'invalid',candidates:[]};
 const provHit=PROVINCE_EXAMPLES[raw];
 if(provHit)return {status:'ambiguous',candidates:provinceCandidates(provHit[0])};
 let candidates=[...(aliases.get(raw)??[])].map(id=>places.get(id)!);
 if(candidates.length>1&&context?.province){const local=candidates.filter(p=>context.province===p.province||context.province===(provinces[p.province]??p.province+'省'));if(local.length)candidates=local;}
 if(candidates.length>1){
  const mainId=DEFAULT_MAIN_STATIONS[raw];
  if(mainId&&candidates.some(p=>p.station===mainId))candidates=[places.get(mainId)!];
 }
 return {status:candidates.length===1?'unique':candidates.length?'ambiguous':'unknown',candidates:candidates.map(p=>({...p}))};
}
export function resolveWeatherPlace(raw:string,context?:{province?:string}):WeatherPlace {
 const result=inspectWeatherPlace(raw,context);
 if(result.status!=='unique')throw new Error('weather_place_'+result.status);
 return result.candidates[0];
}
