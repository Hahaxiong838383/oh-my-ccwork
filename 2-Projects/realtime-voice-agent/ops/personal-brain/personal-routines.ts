import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {type BoundSwitch, PersonalHome} from './personal-home.js';
import type {PersonalListsStore} from './notes-lists.js';

type Step = {after:boolean} & ({kind:'switch'; device:BoundSwitch} | {kind:'list'; id:string; label:string});
type StepState = {step:Step; status:'pending'|'running'|'done'|'failed'|'waiting'; result?:string};
type Run = {id:string;room:string;states:StepState[]};
type Reply = {text:string;verified:boolean;transaction?:string;steps?:{number:number;action:string;status:StepState['status'];dependsOn?:number}[]};
const response=(text:string,verified=false,transaction?:string):Reply=>({text,verified,transaction});
const normalized=(text:string)=>text.trim().replace(/[。！!]+$/gu,'');
function describe(step:Step) {
  return step.kind==='list'?'读'+step.label:(step.device.action==='turn_on'?'打开':'关闭')+step.device.label;
}

export class PersonalRoutines {
  private db:DatabaseSync;
  private active=new Set<string>();
  constructor(dir:string,private owner:string,private home:PersonalHome,private lists:PersonalListsStore){
    this.db=new DatabaseSync(join(dir,'profile.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS personal_routine(owner TEXT,phrase TEXT,steps TEXT NOT NULL,PRIMARY KEY(owner,phrase));
      CREATE TABLE IF NOT EXISTS personal_routine_run(id TEXT PRIMARY KEY,owner TEXT NOT NULL,room TEXT NOT NULL,
        phrase TEXT NOT NULL,request TEXT NOT NULL,states TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(owner,room,request));
      CREATE TABLE IF NOT EXISTS personal_routine_retry(owner TEXT,room TEXT,request TEXT,run TEXT,PRIMARY KEY(owner,room,request));`);
  }

  private bind(phrase:string,raw:string):Reply {
    if(!/^[\p{L}\p{N}]{2,16}$/u.test(phrase) || /取消|确认|重试|查询|闭嘴|挂断|退出|换个话题|记住|忘掉|^好的?$|^停一下$/u.test(phrase))
      return response('请换一个与通话指令不同的短口令。');
    const parts=raw.replace(/(?:上一步|前一步)?成功后(?:才|再)?/gu,'、依赖：')
      .split(/[，,、；;]/u).map(v=>v.trim()).filter(Boolean);
    if(parts.length<1 || parts.length>8) return response('一个口令可以绑定一到八个步骤。');
    const steps:Step[]=[];
    for(const part of parts){
      const after=part.startsWith('依赖：');
      const action=part.replace(/^(?:依赖：|然后|再|接着|并且|先)+/u,'');
      if(after && !steps.length) return response('第一步没有可以依赖的上一步。');
      const list=/^(?:读一下|念一下|读|念)(.{1,20})$/u.exec(action);
      if(list){
        const candidates=this.lists.listAll().filter(l=>l.name===list[1] || l.label===list[1]);
        if(candidates.length!==1) return response('清单“'+list[1]+'”没有唯一匹配，请先指定已有清单的名称或标签。');
        const l=candidates[0];steps.push({kind:'list',id:l.id,label:l.name,after});
      }else{
        const device=this.home.bindSwitch(action);
        if(!device) return response('“'+action+'”没有匹配到唯一授权的开关动作，这次没有绑定。');
        steps.push({kind:'switch',device,after});
      }
    }
    this.db.prepare('INSERT INTO personal_routine VALUES(?,?,?) ON CONFLICT(owner,phrase) DO UPDATE SET steps=excluded.steps')
      .run(this.owner,phrase,JSON.stringify(steps));
    return response('已绑定“'+phrase+'”。'+steps.map(s=>(s.after?'上一步成功后才':'')+describe(s)).join('，')+'。',true);
  }

  private load(room:string,phrase:string,request:string,retry:boolean):Run|undefined {
    const row=retry
      ? this.db.prepare('SELECT id,room,states FROM personal_routine_run WHERE owner=? AND room=? AND phrase=? ORDER BY created DESC,rowid DESC LIMIT 1').get(this.owner,room,phrase)
      : this.db.prepare('SELECT id,room,states FROM personal_routine_run WHERE owner=? AND room=? AND request=? AND phrase=?').get(this.owner,room,request,phrase);
    if(row) return {id:String(row.id),room:String(row.room),states:JSON.parse(String(row.states))};
  }
  private save(run:Run) {
    this.db.prepare('UPDATE personal_routine_run SET states=? WHERE owner=? AND id=?').run(JSON.stringify(run.states),this.owner,run.id);
  }
  private summary(run:Run):Reply {
    const ok=run.states.every(s=>s.status==='done');
    const text=run.states.map(s=>s.result || (describe(s.step)+'尚待处理。')).join('');
    return {...response(text,ok,run.id),steps:run.states.map((s,i)=>({
      number:i+1,action:describe(s.step),status:s.status,...(s.step.after?{dependsOn:i}:{})
    }))};
  }
  private async execute(run:Run,signal:AbortSignal):Promise<Reply>{
    if(this.active.has(run.id)) return response('这个口令已经在执行。',false,run.id);
    this.active.add(run.id);
    try{
      for(const [index,s] of run.states.entries()){
        signal.throwIfAborted();
        if(s.status==='done') continue;
        if(s.step.after && run.states[index-1]?.status!=='done'){
          s.status='waiting';s.result=describe(s.step)+'要等上一步成功。';this.save(run);continue;
        }
        if(s.step.kind==='switch' && (s.status==='running' || s.status==='failed')){
          const current=await this.home.readBound('routine-'+run.id,s.step.device,signal);
          if(!current.verified){s.status='failed';s.result=current.text;this.save(run);continue;}
          if(current.observed===(s.step.device.action==='turn_on'?1:0)){
            s.status='done';s.result=current.text;this.save(run);continue;
          }
        }
        // Persist intent before dispatch. A retry uses the same HomeHub idempotency key.
        s.status='running';this.save(run);
        if(s.step.kind==='switch'){
          const reply=await this.home.runBound('routine-'+run.id,s.step.device,signal,run.id+':'+index);
          s.status=reply.verified?'done':'failed';s.result=reply.text;
        }else{
          const list=this.lists.getList(s.step.id);
          s.status=list?'done':'failed';
          s.result=list?(list.name+'：'+(list.items.filter(i=>!i.checked).map(i=>i.text).join('、')||'没有未完成项')+'。'):'已绑定的清单不存在。';
        }
        this.save(run);
      }
      return this.summary(run);
    }finally{this.active.delete(run.id);}
  }

  async handle(room:string,raw:string,store:boolean,signal:AbortSignal,requestId?:string):Promise<Reply|undefined>{
    const text=normalized(raw);
    const binding=/^(?:请|帮我)?(?:绑定|设置)口令[“「]?([\p{L}\p{N}]{2,16})[”」]?[为是：:，,]+(.+)$/u.exec(text);
    if(binding) return store?this.bind(binding[1],binding[2]):response('临时谈话不保存口令。');
    const remove=/^(?:删除|解绑)口令[“「]?([\p{L}\p{N}]{2,16})[”」]?$/u.exec(text);
    if(remove){
      if(!store)return response('临时谈话不修改已保存的口令。');
      const changed=this.db.prepare('DELETE FROM personal_routine WHERE owner=? AND phrase=?').run(this.owner,remove[1]).changes;
      return response(changed?'已解绑这个口令。':'没有找到这个口令。',Boolean(changed));
    }
    const retry=/^重试(?:口令)?[“「]?([\p{L}\p{N}]{2,16})[”」]?$/u.exec(text);
    const phrase=retry?.[1]??text;
    if(phrase.length>16) return;
    const definition=this.db.prepare('SELECT steps FROM personal_routine WHERE owner=? AND phrase=?').get(this.owner,phrase);
    if(!definition)return retry?response('没有找到这个已绑定口令。'):undefined;
    if(!store)return response('临时谈话不执行已保存的口令。');
    const request=requestId??randomUUID();
    let run=this.load(room,phrase,request,!!retry);
    if(run && !retry) return this.summary(run);
    if(retry && run){
      const prior=this.db.prepare('SELECT run FROM personal_routine_retry WHERE owner=? AND room=? AND request=?').get(this.owner,room,request);
      if(prior) return prior.run===run.id?this.summary(run):response('这次重试已经处理。');
      this.db.prepare('INSERT INTO personal_routine_retry VALUES(?,?,?,?)').run(this.owner,room,request,run.id);
    }
    if(!run){
      if(retry)return response('这通没有可以重试的这项口令。');
      const used=this.db.prepare('SELECT 1 FROM personal_routine_run WHERE owner=? AND room=? AND request=?').get(this.owner,room,request);
      if(used) return response('这条请求已经处理，未重复执行。');
      const current=this.db.prepare('SELECT id FROM personal_routine_run WHERE owner=? AND room=? AND phrase=? ORDER BY created DESC,rowid DESC LIMIT 1')
        .get(this.owner,room,phrase);
      if(current && this.active.has(String(current.id))) return response('已有口令在处理，未重复执行。');
      const states=(JSON.parse(String(definition.steps)) as Step[]).map(step=>({step,status:'pending' as const}));
      run={id:randomUUID(),room,states};
      this.db.prepare('INSERT INTO personal_routine_run(id,owner,room,phrase,request,states,created) VALUES(?,?,?,?,?,?,?)')
        .run(run.id,this.owner,room,phrase,request,JSON.stringify(states),Date.now());
    }
    return this.execute(run,signal);
  }
}
