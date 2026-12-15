import { randomInt, randomUUID } from 'node:crypto';
import type { SearchResult } from './p003/tools/search-tasks.js';

type Action = { kind:'start'; query:string } | { kind:'cancel'|'collect'; id?:string };
type Receipt = 'completed'|'interrupted'|'unheard'|'deferred';
type State = 'running'|'ready'|'playing'|'completed'|'interrupted'|'unheard'|'cancelled';
type Job = {
  id:string; owner:string; room:string; movable:boolean; controller:AbortController; state:State;
  expires:number; result?:SearchResult; token?:string; request?:string; worker?:string; takenAt?:number;
};
const digits='零一二三四五六七八九';
function idDigits(s:string) {
  return Array.from(s.replace(/[〇洞]/g,'零').replace(/[幺]/g,'一').replace(/两/g,'二'),c=>
    digits.includes(c) ? String(digits.indexOf(c)) : c).join('');
}
export function backgroundAction(raw:string): Action|undefined {
  const text=raw.trim().replace(/[。！？，、,.!?\s]+$/u,'').replace(/^(?:小可[，, ]*)?(?:(?:麻烦你|请你|帮我|请|你)\s*)+/u,'');
  const start=/^(?:在)?后台(?:帮我)?(?:查询|查一下|查查|搜索一下|搜索|搜一下|搜|查)[，, ]*(.*)$/u.exec(text);
  if(start) return {kind:'start',query:start[1].trim()};
  const match=/^(取消|停止|领取|取回|接着播|读出|播报)(?:刚才的|那个|这个|上次的)?(?:后台(?:查询|搜索)?(?:任务|结果)?|查询任务|任务)(?:编号|号)?[：:号# ]*((?:[0-9零〇洞一幺二两三四五六七八九]\s*){4})?(?:号|的结果|结果)?$/u.exec(text);
  if(match) return {kind:/取消|停止/.test(match[1])?'cancel':'collect',id:match[2]&&idDigits(match[2].replace(/\s/g,''))};
}

export class PersonalBackground {
  private jobs=new Map<string,Job>();
  constructor(private run:(q:string,room:string,signal:AbortSignal,store:boolean)=>Promise<SearchResult>,
    private now=Date.now,private timeoutMs=20_000) {}

  sweep(){
    for(const [id,job] of this.jobs) if(job.expires<=this.now()){
      job.controller.abort();this.jobs.delete(id);
    }
  }
  start(room:string,query:string,store:boolean,request?:string,owner='default'){
    this.sweep();
    const existing=request && [...this.jobs.values()].find(j=>j.request===request && j.room===room && j.owner===owner);
    if(existing) return existing.id;
    if(this.jobs.size>=128) return;
    let id:string;
    do {id=String(randomInt(1000,10000));} while(this.jobs.has(id));
    const job:Job={id,owner,room,movable:store,request,state:'running',controller:new AbortController(),expires:this.now()+600_000};
    this.jobs.set(id,job);
    const finish=(result:SearchResult)=>{
      if(job.state!=='running') return;
      job.state='ready';job.result=result;
    };
    const timeout=setTimeout(()=>{
      finish({text:'后台查询超时，没能取得可核实的结果。',sources:[]});
      job.controller.abort();
    },this.timeoutMs);
    timeout.unref();
    void this.run(query,room,job.controller.signal,store).then(finish,()=>{
      finish({text:'后台查询未完成，暂时没有可核实的结果。',sources:[]});
    }).finally(()=>clearTimeout(timeout));
    return id;
  }
  cancelRoom(room:string) {
    for(const j of this.jobs.values()) if(j.room===room && ['running','ready','playing'].includes(j.state)) this.cancel(j);
  }
  private cancel(job:Job){
    job.state='cancelled';delete job.result;delete job.token;job.controller.abort();
  }
  command(room:string,action:Exclude<Action,{kind:'start'}>,store:boolean,owner='default'):SearchResult{
    this.sweep();
    const say=(text:string)=>({text,sources:[]});
    const local=[...this.jobs.values()].filter(j=>j.owner===owner && j.room===room && ['ready','running','playing','unheard','interrupted'].includes(j.state));
    if(!action.id && local.length>1) return say('本通有多个后台任务，请告诉我要操作的四位任务号。');
    const job=action.id?this.jobs.get(action.id):local[0];
    if(!job || job.owner!==owner || (job.room!==room && (!job.movable || !store))) return say('没有找到可领取的后台任务，请核对四位任务号。');
    if(job.state==='completed') return say('这个后台任务的结果已经交付了。');
    if(job.state==='cancelled') return say('这个后台任务已经取消。');
    if(action.kind==='cancel'){this.cancel(job);return say('已取消后台任务'+job.id+'。');}
    if(job.state==='playing' && this.now()-(job.takenAt??0)>120_000) job.state='unheard';
    if(job.state==='playing') return say('这份结果已交给原通话播报。');
    job.room=room;
    if(!job.result) return say('任务'+job.id+'还在查，结果会在这通空下来时播报。');
    job.state='completed';
    return job.result;
  }
  take(room:string,worker:string,owner?:string) {
    this.sweep();
    const job=[...this.jobs.values()].find(j=>j.room===room && (!owner || j.owner===owner) && j.state==='ready');
    if(!job?.result) return;
    job.state='playing';job.token=randomUUID();job.worker=worker;job.takenAt=this.now();
    return {id:job.id,token:job.token,text:job.result.text,sources:job.result.sources};
  }
  receipt(room:string,id:string,token:string,outcome:Receipt,onDelivered?:(result:SearchResult)=>void,owner?:string) {
    const j=this.jobs.get(id);
    if(!j || (owner && j.owner!==owner) || j.state!=='playing' || j.room!==room || j.token!==token) return false;
    j.state=outcome==='deferred'?'ready':outcome;
    delete j.token;
    if(outcome==='completed' && j.result) onDelivered?.(j.result);
    return true;
  }
  // A Worker disconnect releases only its lease. Retiring the room releases all leases.
  // Persistent jobs stay bound to the old room until the owner asks for an individual ID.
  disconnect(room:string,worker?:string){
    for(const j of this.jobs.values()){
      if(j.room!==room) continue;
      if(!j.movable){this.cancel(j);this.jobs.delete(j.id);}
      else if(j.state==='playing' && (worker===undefined || j.worker===worker)){j.state='unheard';delete j.token;}
    }
  }
}
