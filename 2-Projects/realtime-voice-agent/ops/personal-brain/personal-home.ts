import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

type Action = 'turn_on'|'turn_off'|'status';
export type BoundSwitch={id:string; label:string; action:'turn_on'|'turn_off'};
type Device = { id:string; name:string; area:string; aliases:string[]; write:boolean };
type Pending = { action:Action; choices:Device[]; confirmation:boolean; expires:number };
type Config = { devices:Device[]; base:string; token:string };

export type HomeResult = { text:string; verified:boolean; transaction?:string; observed?:number };
const result = (text:string, verified=false, transaction?:string):HomeResult => ({text,verified,transaction});
const compact = (s:string) => s.replace(/[，,。？?！!、\s]/gu,'').replace(/^小可/u,'');
const label = (d:Device) => d.area+d.name;
const aliases = (d:Device) => [d.name,...d.aliases].flatMap(s=>[s,d.area+s,d.area+'的'+s]).map(compact);
const stateWord = (on:number) => on===1?'开着':'关着';

function loadHome():Config {
  const file=process.env.BRAIN_HOMEHUB_DEVICES_FILE;
  const raw=JSON.parse(file?readFileSync(file,'utf8'):(process.env.BRAIN_HOMEHUB_DEVICES || '[]'));
  if (!Array.isArray(raw) || raw.length>64) throw new Error('invalid device list');
  const seen=new Set<string>();
  const devices=raw.map((d:Device)=>{
    if (!d || typeof d.id!=='string' || !/^[\w.:-]{1,128}$/.test(d.id) || seen.has(d.id)
        || typeof d.area!=='string' || d.area.length>48 || typeof d.name!=='string' || !d.name || d.name.length>48
        || typeof d.write!=='boolean' || !Array.isArray(d.aliases) || d.aliases.length>20
        || d.aliases.some(a=>typeof a!=='string' || !a.trim() || a.length>64)) throw new Error('invalid home device');
    seen.add(d.id);return d;
  });
  const token=process.env.HOMEHUB_VOICE_TOKEN_FILE?readFileSync(process.env.HOMEHUB_VOICE_TOKEN_FILE,'utf8').trim():process.env.HOMEHUB_VOICE_TOKEN||'';
  return { devices, token, base:process.env.HOMEHUB_BASE_URL || 'http://home-hub:8095' };
}

const noun='(?:灯|灯带|插座|开关|风扇|台灯|吊灯|落地灯)';
function parse(text:string):{action:Action;target:string}|undefined {
  let t=compact(text).replace(/^(?:麻烦|请|帮我|请帮我|麻烦帮我)+/u,'');
  // Questions, quotations and hypothetical plans must never dispatch a write.
  if (/如果|假如|要不要|怎么|怎么做|能不能教|不要|别关|别开|告诉|如何|假设|说一句|举例|能否|可不可以|可以吗|好吗|[“”「」]/u.test(t)) return;
  let m=new RegExp('^(?:看一下|看看|看下|查询|查一下|查看)?(.+?'+noun+'|'+noun+')(?:现在)?(?:是开还是关|亮着吗|开着吗|关着吗|的?状态|是什么状态|开了没)$','u').exec(t);
  if(m) return {action:'status',target:m[1]};
  m=new RegExp('^(?:把|将)(.+?'+noun+'|'+noun+')(?:给我)?(打开|开启|关掉|关闭|关上|关了)(?:吧|一下)?$','u').exec(t);
  if(m) return {action:m[2].startsWith('关')?'turn_off':'turn_on',target:m[1]};
  m=new RegExp('^(打开|开启|开|关掉|关闭|关上|关)(?:一下)?(.+?'+noun+'|'+noun+')(?:吧)?$','u').exec(t);
  if(m) return {action:m[1].startsWith('关')?'turn_off':'turn_on',target:m[2]};
}

export class PersonalHome {
  private pending=new Map<string,Pending>();
  constructor(privateConfig?:()=>Config, transport?:typeof fetch) {
    this.config=privateConfig??loadHome;
    this.transport=transport??((...args)=>fetch(...args));
  }
  private config:()=>Config;
  private transport:typeof fetch;
  hasPending(room:string, now=Date.now()):boolean {
    const p=this.pending.get(room);
    if(!p) return false;
    if(p.expires<=now){this.pending.delete(room);return false;}
    return true;
  }
  bindSwitch(raw:string):BoundSwitch|undefined {
    const req=parse(raw);
    if(!req || req.action==='status') return;
    let devices:Device[];
    try { devices=this.config().devices; } catch { return; }
    const matches=devices.filter(d=>d.write && aliases(d).includes(req.target));
    if(matches.length!==1) return;
    return {id:matches[0].id,label:label(matches[0]),action:req.action};
  }
  async runBound(room:string,step:BoundSwitch,signal:AbortSignal,requestId:string):Promise<HomeResult>{
    return (await this.handle(room,'',signal,requestId,step)) ?? result('设备步骤没有执行。');
  }
  async readBound(room:string,step:BoundSwitch,signal:AbortSignal):Promise<HomeResult>{
    return (await this.handle(room,'',signal,undefined,{...step,action:'status'})) ?? result('没有取得本次设备状态。');
  }
  async handle(room:string, raw:string, signal:AbortSignal, requestId?:string,bound?:{id:string;label:string;action:Action}):Promise<HomeResult|undefined> {
    const text=compact(raw);
    const pending=this.pending.get(room);this.pending.delete(room);
    let req=bound ? {action:bound.action,target:bound.label} : parse(text);
    let selected:Device|undefined,confirmed=false;
    if (!req && pending && pending.expires>Date.now()) {
      if (/^(取消|不用了|算了|别操作了)$/u.test(text)) return result('好，已取消这次设备操作。');
      if (pending.confirmation && /^(确认|确认操作|确认打开|确认关闭)$/u.test(text)) {
        selected=pending.choices[0];
        if ((text==='确认打开' && pending.action!=='turn_on') || (text==='确认关闭' && pending.action!=='turn_off')) return result('动作不一致，请重新指定设备。');
        req={action:pending.action,target:label(selected)};confirmed=true;
      } else if (!pending.confirmation) {
        const choices=pending.choices.filter(d=>text===compact(d.area)||aliases(d).includes(text));
        if (choices.length===1) {selected=choices[0];req={action:pending.action,target:label(selected)};}
      }
    }
    if (!req) return;
    const {action,target}=req;
    try {
      const cfg=this.config();
      if (!cfg.token || !cfg.devices.length) return result('私人中控还没有配置可用的语音设备。');
      const matches=cfg.devices.filter(d=>bound ? d.id===bound.id : selected ? d.id===selected.id :
        aliases(d).includes(target.replace(/这盏|这台|这个/gu,'')) || (target==='灯' && d.name.endsWith('灯')));
      const hold=(choices:Device[],confirmation=false)=>{
        if(this.pending.size>=64)this.pending.delete(this.pending.keys().next().value!);
        this.pending.set(room,{choices,action,confirmation,expires:Date.now()+60000});
      };
      if (!matches.length) return result('没有匹配到你授权给小可的设备。');
      if(matches.length>1){hold(matches);return result('有多台设备，请指定房间和名称：'+matches.map(label).join('、')+'。');}
      const d=matches[0], name=label(d);
      if(action!=='status' && !d.write) return result(name+'只允许查询。');
      const call=async(path:string,body:object)=>{
        const response=await this.transport(new URL(path,cfg.base),{method:'POST',redirect:'error',
          signal:AbortSignal.any([signal,AbortSignal.timeout(15000)]),
          headers:{'content-type':'application/json',authorization:'Bearer '+cfg.token,'X-Caller':'voice_agent',
            'X-Idempotency-Key':requestId || randomUUID()},body:JSON.stringify(body)});
        if (!response.ok) throw new Error('service error');
        return response.json();
      };
      if(action==='status'){
        const started=Date.now();
        const response=await call('/api/v1/assist/execute',{device_name:d.name,area:d.area,action:'status',live_status:true});
        const entity=response?.entity;
        if(response?.status!=='read'||entity?.entity_id!==d.id) return result(name+'的实际状态尚未确认。');
        if(!entity.online) return result(name+'目前报告离线，实际状态尚未确认。');
        const synced=Date.parse(entity.synced_at);
        if(!Number.isFinite(synced)||synced<Math.floor(started/1000)*1000||synced>Date.now()+1000||![0,1].includes(entity.state))
          return result(name+'没有本次刷新后的状态。');
        return {...result(name+'现在'+stateWord(entity.state)+'。',true),observed:entity.state};
      }
      const receipt=await call('/api/v1/services/switch/'+action,{entity_id:d.id,confirmed});
      if(receipt?.status==='needs_confirmation'){hold([d],true);return result('请确认要'+(action==='turn_on'?'打开':'关闭')+name+'。');}
      const want=action==='turn_on'?1:0;
      if(receipt?.entity_id!==d.id || receipt.requested!==want || receipt.after!==want || typeof receipt.tx_id!=='string' ||
        !((receipt.status==='confirmed_cloud' && receipt.readback_attempts>0) ||
          (receipt.status==='already_reported' && receipt.before===want && receipt.write_sent===false))) {
        return result(name+'的目标状态尚未确认。');
      }
      return result('中控已回读，'+name+stateWord(want)+'。',true,receipt.tx_id);
    } catch {
      signal.throwIfAborted();return result('暂时没有取得私人中控回执，设备状态尚未确认。');
    }
  }
}
