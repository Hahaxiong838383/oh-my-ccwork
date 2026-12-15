import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {type BoundSwitch, PersonalHome} from './personal-home.js';
import type {PersonalListsStore} from './notes-lists.js';

type Step = {after:boolean} & ({kind:'switch'; device:BoundSwitch} | {kind:'list'; id:string; label:string});
type StepState = {step:Step; status:'pending'|'running'|'done'|'failed'|'waiting'; result?:string};
type Run = {id:string;room:string;phrase:string;revision:number;states:StepState[]};
type Reply = {text:string;verified:boolean;transaction?:string;steps?:{number:number;action:string;status:StepState['status'];dependsOn?:number}[]};
const response=(text:string,verified=false,transaction?:string):Reply=>({text,verified,transaction});
const normalized=(text:string)=>text.trim().replace(/[。！!]+$/gu,'');
function describe(step:Step) {
  return step.kind==='list'?'读'+step.label:(step.device.action==='turn_on'?'打开':'关闭')+step.device.label;
}

export class PersonalRoutines {
  private db:DatabaseSync;
  private active=new Set<string>();
  constructor(dir:string,private owner:string,private home:PersonalHome|null,private lists:PersonalListsStore,sharedDb?:DatabaseSync){
    this.db=sharedDb ?? new DatabaseSync(join(dir,'profile.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS personal_routine(owner TEXT,phrase TEXT,steps TEXT NOT NULL,PRIMARY KEY(owner,phrase));
      CREATE TABLE IF NOT EXISTS personal_routine_run(id TEXT PRIMARY KEY,owner TEXT NOT NULL,room TEXT NOT NULL,
        phrase TEXT NOT NULL,request TEXT NOT NULL,states TEXT NOT NULL,created INTEGER NOT NULL,UNIQUE(owner,room,request));
      CREATE TABLE IF NOT EXISTS personal_routine_retry(owner TEXT,room TEXT,request TEXT,run TEXT,PRIMARY KEY(owner,room,request));
      CREATE TABLE IF NOT EXISTS personal_routine_change(owner TEXT NOT NULL,room TEXT NOT NULL,request TEXT NOT NULL,
        changed INTEGER NOT NULL,reply TEXT NOT NULL,PRIMARY KEY(owner,room,request));
      CREATE TABLE IF NOT EXISTS personal_routine_generation(owner TEXT NOT NULL,phrase TEXT NOT NULL,
        revision INTEGER NOT NULL,PRIMARY KEY(owner,phrase));`);
    this.atomic(()=>{
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('personal_routine_run') WHERE name='binding_revision'").get())
        this.db.exec('ALTER TABLE personal_routine_run ADD COLUMN binding_revision INTEGER');
      // The previous binary used three-position INSERTs. Track its mutations too,
      // including an update that binds the same steps and a delete followed by reinsert.
      for(const [name,event,row] of [['insert','INSERT','NEW'],['update','UPDATE OF steps','NEW'],['delete','DELETE','OLD']]){
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS personal_routine_gen_${name} AFTER ${event} ON personal_routine BEGIN
          INSERT INTO personal_routine_generation(owner,phrase,revision) VALUES(${row}.owner,${row}.phrase,1)
          ON CONFLICT(owner,phrase) DO UPDATE SET revision=revision+1;
        END`);
      }
    });
  }

  private atomic<T>(work:()=>T):T {
    this.db.exec('BEGIN IMMEDIATE');
    try{const result=work();this.db.exec('COMMIT');return result;}
    catch(error){this.db.exec('ROLLBACK');throw error;}
  }

  // Retain historical runs and delivery IDs. Pre-migration definitions use revision zero.
  // A pre-migration run has NULL revision: its binding cannot be inferred from its steps.
  private definition(phrase:string) {
    return this.db.prepare(`SELECT d.steps, coalesce(g.revision,0) AS revision FROM personal_routine d
      LEFT JOIN personal_routine_generation g USING(owner,phrase) WHERE d.owner=? AND d.phrase=?`).get(this.owner,phrase) as
      {steps:string;revision:number}|undefined;
  }

  private changeBinding(room:string,request:string,change:()=>Reply):Reply {
    return this.atomic(()=>{
      const prior=this.db.prepare('SELECT changed,reply FROM personal_routine_change WHERE owner=? AND room=? AND request=?')
        .get(this.owner,room,request);
      if(prior) return response(String(prior.reply),Boolean(prior.changed));
      const reply=change();
      this.db.prepare('INSERT INTO personal_routine_change(owner,room,request,changed,reply) VALUES(?,?,?,?,?)')
        .run(this.owner,room,request,Number(reply.verified),reply.text);
      return reply;
    });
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
        if(!this.home) return response('当前账号未绑定智能家居开关设备，仅支持绑定清单播报口令。');
        const device=this.home.bindSwitch(action);
        if(!device) return response('“'+action+'”没有匹配到唯一授权的开关动作，这次没有绑定。');
        steps.push({kind:'switch',device,after});
      }
    }
    this.db.prepare('INSERT INTO personal_routine VALUES(?,?,?) ON CONFLICT(owner,phrase) DO UPDATE SET steps=excluded.steps')
      .run(this.owner,phrase,JSON.stringify(steps));
    return response('已绑定“'+phrase+'”。'+steps.map(s=>(s.after?'上一步成功后才':'')+describe(s)).join('，')+'。',true);
  }

  private load(room:string,phrase:string,revision:number,request:string,retry:boolean):Run|undefined {
    const row=retry
      ? this.db.prepare('SELECT id,states FROM personal_routine_run WHERE owner=? AND room=? AND phrase=? AND binding_revision=? ORDER BY created DESC,rowid DESC LIMIT 1')
        .get(this.owner,room,phrase,revision)
      : this.db.prepare('SELECT id,states FROM personal_routine_run WHERE owner=? AND room=? AND phrase=? AND binding_revision=? AND request=?')
        .get(this.owner,room,phrase,revision,request);
    if(row) return {id:String(row.id),room,phrase,revision,states:JSON.parse(String(row.states))};
  }

  private changedRun(run:Run):Reply|undefined {
    if(this.definition(run.phrase)?.revision === run.revision) return;
    return {...this.summary(run),verified:false,text:'口令绑定已经变更，已停止旧步骤。'};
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
        const changed=this.changedRun(run);
        if(changed) return changed;
        if(s.step.after && run.states[index-1]?.status!=='done'){
          s.status='waiting';s.result=describe(s.step)+'要等上一步成功。';this.save(run);continue;
        }
        if(s.step.kind==='switch' && (s.status==='running' || s.status==='failed')){
          if(!this.home){s.status='failed';s.result='当前账号未授权操作智能家居设备。';this.save(run);continue;}
          const current=await this.home.readBound('routine-'+run.id,s.step.device,signal);
          const changedDuringRead=this.changedRun(run);
          if(changedDuringRead) return changedDuringRead;
          if(!current.verified){s.status='failed';s.result=current.text;this.save(run);continue;}
          if(current.observed===(s.step.device.action==='turn_on'?1:0)){
            s.status='done';s.result=current.text;this.save(run);continue;
          }
        }
        // Persist intent before dispatch. A retry uses the same HomeHub idempotency key.
        s.status='running';this.save(run);
        if(s.step.kind==='switch'){
          if(!this.home){s.status='failed';s.result='当前账号未授权操作智能家居设备。';}
          else{
            const reply=await this.home.runBound('routine-'+run.id,s.step.device,signal,run.id+':'+index);
            s.status=reply.verified?'done':'failed';s.result=reply.text;
          }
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

  matchesCommand(raw:string):boolean{
    const text=normalized(raw);
    if(/^(?:请|帮我)?(?:绑定|设置)口令[“「]?([\p{L}\p{N}]{2,16})[”」]?[为是：:，,]+(.+)$/u.test(text)) return true;
    if(/^(?:删除|解绑)口令[“「]?([\p{L}\p{N}]{2,16})[”」]?$/u.test(text)) return true;
    const retry=/^重试(?:口令)?[“「]?([\p{L}\p{N}]{2,16})[”」]?$/u.exec(text);
    if(retry) return true;
    if(text.length>16 || !text) return false;
    return Boolean(this.definition(text));
  }

  async handle(room:string,raw:string,store:boolean,signal:AbortSignal,requestId?:string):Promise<Reply|undefined>{
    const text=normalized(raw);
    const binding=/^(?:请|帮我)?(?:绑定|设置)口令[“「]?([\p{L}\p{N}]{2,16})[”」]?[为是：:，,]+(.+)$/u.exec(text);
    if(binding) return store?this.changeBinding(room,requestId??randomUUID(),()=>this.bind(binding[1],binding[2]))
      :response('临时谈话不保存口令。');
    const remove=/^(?:删除|解绑)口令[“「]?([\p{L}\p{N}]{2,16})[”」]?$/u.exec(text);
    if(remove){
      if(!store)return response('临时谈话不修改已保存的口令。');
      return this.changeBinding(room,requestId??randomUUID(),()=>{
        const changed=this.db.prepare('DELETE FROM personal_routine WHERE owner=? AND phrase=?').run(this.owner,remove[1]).changes;
        return response(changed?'已解绑这个口令。':'没有找到这个口令。',Boolean(changed));
      });
    }
    const retry=/^重试(?:口令)?[“「]?([\p{L}\p{N}]{2,16})[”」]?$/u.exec(text);
    const phrase=retry?.[1]??text;
    if(phrase.length>16) return;
    const definition=this.definition(phrase);
    if(!definition)return retry?response('没有找到这个已绑定口令。'):undefined;
    if(!store)return response('临时谈话不执行已保存的口令。');
    const request=requestId??randomUUID();
    let run=this.load(room,phrase,definition.revision,request,!!retry);
    if(run && !retry) return this.summary(run);
    if(retry){
      const prior=this.db.prepare('SELECT run FROM personal_routine_retry WHERE owner=? AND room=? AND request=?').get(this.owner,room,request);
      if(prior) return run && prior.run===run.id?this.summary(run):response('这次重试已经处理。');
      this.db.prepare('INSERT INTO personal_routine_retry VALUES(?,?,?,?)').run(this.owner,room,request,run?.id??null);
    }
    if(!run){
      if(retry)return response('这通没有可以重试的这项口令。');
      const used=this.db.prepare('SELECT 1 FROM personal_routine_run WHERE owner=? AND room=? AND request=?').get(this.owner,room,request);
      if(used) return response('这条请求已经处理，未重复执行。');
      const current=this.db.prepare('SELECT id FROM personal_routine_run WHERE owner=? AND room=? AND phrase=? ORDER BY created DESC,rowid DESC LIMIT 1')
        .get(this.owner,room,phrase);
      if(current && this.active.has(String(current.id))) return response('已有口令在处理，未重复执行。');
      const states=(JSON.parse(String(definition.steps)) as Step[]).map(step=>({step,status:'pending' as const}));
      run={id:randomUUID(),room,phrase,revision:definition.revision,states};
      this.db.prepare('INSERT INTO personal_routine_run(id,owner,room,phrase,request,states,created,binding_revision) VALUES(?,?,?,?,?,?,?,?)')
        .run(run.id,this.owner,room,phrase,request,JSON.stringify(states),Date.now(),run.revision);
    }
    return this.execute(run,signal);
  }
}
