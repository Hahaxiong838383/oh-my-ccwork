import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

type Contact={id:string;name:string;label:string};
type Draft={id:string;room:string;version:number;body:string;recipient:string|null;choice:string|null;status:string;delivery:string;message_id:string|null;request:string|null;attempted:number|null};
type Reply={text:string;verified:boolean;transaction?:string};
const say=(text:string,verified=false,transaction?:string):Reply=>({text,verified,transaction});
const versionWord=(word:string)=>/^\d+$/.test(word)?Number(word):['零','一','二','三','四','五','六','七','八','九','十'].indexOf(word);
const clean=(s:string)=>s.trim().replace(/[。！!]+$/u,'').trim();
function contacts():Contact[] {
  const file=process.env.BRAIN_PERSONAL_MESSAGE_CONTACTS_FILE;
  if(!file) return [];
  try{
    const data=JSON.parse(readFileSync(file,'utf8'));
    if(!Array.isArray(data)||data.length>64) return [];
    const rows=data.filter((r:Contact)=>r && /^ou_[a-zA-Z0-9]{6,90}$/.test(r.id) &&
      [r.name,r.label].every(x=>typeof x==='string' && x.trim() && x.length<=30 && !/[\r\n]/u.test(x)));
    if(new Set(rows.map(r=>r.id)).size!==rows.length || rows.length!==data.length) return [];
    return rows;
  }catch{return [];}
}
const base='https://open.feishu.cn/open-apis';
function channel() {
  const app=process.env.BRAIN_PERSONAL_MESSAGE_APP_ID,file=process.env.BRAIN_PERSONAL_MESSAGE_SECRET_FILE;
  if(!app || !file) return;
  try{const secret=readFileSync(file,'utf8').trim();return secret?{app,secret}:undefined;}catch{return;}
}
async function accessToken(cfg:NonNullable<ReturnType<typeof channel>>,signal:AbortSignal):Promise<string>{
  const response=await fetch(base+'/auth/v3/tenant_access_token/internal',{method:'POST',redirect:'error',signal,
    headers:{'content-type':'application/json'},body:JSON.stringify({app_id:cfg.app,app_secret:cfg.secret})});
  if(!response.ok){await response.body?.cancel();throw Error('private_bot_unavailable');}
  const data=await response.json();
  if(data.code!==0 || typeof data.tenant_access_token!=='string' || !data.tenant_access_token) throw Error('private_bot_unavailable');
  return data.tenant_access_token;
}

export class PersonalMessages {
  private db:DatabaseSync;
  private lastDraftTurn=new Set<string>();
  constructor(dir:string,private owner:string){
    this.db=new DatabaseSync(join(dir,'profile.sqlite'));
    this.db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS personal_message_draft(id TEXT PRIMARY KEY,owner TEXT NOT NULL,room TEXT NOT NULL,
        version INTEGER NOT NULL,body TEXT NOT NULL,recipient TEXT,choice TEXT,status TEXT NOT NULL,delivery TEXT NOT NULL,
        message_id TEXT,request TEXT,attempted INTEGER,UNIQUE(owner,room,version));`);
  }
  private latest(room:string):Draft|undefined{
    return this.db.prepare('SELECT * FROM personal_message_draft WHERE owner=? AND room=? ORDER BY version DESC LIMIT 1')
      .get(this.owner,room) as Draft|undefined;
  }
  private preview(draft:Draft){
    const who=contacts().find(c=>c.id===draft.recipient);
    return '第'+draft.version+'版草稿'+(who?'，收件人'+who.label:'，待选收件人')+'：“'+draft.body+'”。'+
      (!channel()?'私人发送通道未配置，草稿保留。':who?'要发请说“确认发送第'+draft.version+'版”。':'请指定收件人。');
  }
  private revise(draft:Draft,fields:{body?:string;recipient?:string|null;choice?:string|null}){
    this.db.prepare("UPDATE personal_message_draft SET version=?,body=?,recipient=?,choice=?,delivery=?,request=NULL,attempted=NULL WHERE id=? AND status='draft' AND version=?")
      .run(draft.version+1,fields.body??draft.body,fields.recipient===undefined?draft.recipient:fields.recipient,
        fields.choice===undefined?draft.choice:fields.choice,randomUUID(),draft.id,draft.version);
    return this.latest(draft.room)!;
  }
  cancel(room:string, clearTurn=false){
    if(clearTurn) this.lastDraftTurn.delete(room);
    this.db.prepare("UPDATE personal_message_draft SET status='cancelled' WHERE owner=? AND room=? AND status='draft'").run(this.owner,room);
  }
  hasActiveDraft(room:string):boolean{
    if(this.lastDraftTurn.has(room)) return true;
    const d=this.latest(room);
    return Boolean(d && ['draft','authorizing','sending','unknown'].includes(d.status));
  }

  private async lookup(d:Draft,signal:AbortSignal):Promise<Reply>{
    if(!d.message_id) return say(['sending','unknown'].includes(d.status)?'尚无可核对的飞书消息编号，无法确认是否送达。':'尚无发送回执。');
    const cfg=channel();
    if(!cfg) return say('已保存飞书返回的消息编号，当前没有查询通道。',false,d.delivery);
    try{
      const limit=AbortSignal.any([signal,AbortSignal.timeout(6000)]),token=await accessToken(cfg,limit);
      const response=await fetch(base+'/im/v1/messages/'+encodeURIComponent(d.message_id),{redirect:'error',signal:limit,headers:{authorization:'Bearer '+token}});
      const value=await response.json();
      const found=response.ok && value.code===0 && Array.isArray(value.data?.items) &&
        value.data.items.some((m:{message_id?:string})=>m?.message_id===d.message_id);
      return found?say('飞书查询到了第'+d.version+'版的原消息。',true,d.delivery):say('本地已保存投递回执，暂时没有从飞书读回原消息。',false,d.delivery);
    }catch{return say('本地已保存投递回执，这次查询原消息失败。',false,d.delivery);}
  }
  private async send(d:Draft,signal:AbortSignal,request?:string,retry=false):Promise<Reply>{
    const cfg=channel(),to=contacts().find(c=>c.id===d.recipient);
    if(!cfg || !to) return say('发送通道或收件人尚未授权，只保留草稿。');
    const changed=this.db.prepare("UPDATE personal_message_draft SET status='authorizing',request=?,attempted=coalesce(attempted,?) WHERE id=? AND version=? AND status=?")
      .run(request??null,Date.now(),d.id,d.version,retry?d.status:'draft').changes;
    if(!changed)return say('这次确认已经处理。');
    const limit=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
    let submitted=false;
    try{
      const token=await accessToken(cfg,limit);
      limit.throwIfAborted();
      // Cancel or edit during authorization invalidates this exact revision before any send.
      if(!this.db.prepare("UPDATE personal_message_draft SET status='sending' WHERE id=? AND version=? AND status='authorizing'")
        .run(d.id,d.version).changes)return say('这份确认已经失效。');
      submitted=true;
      const res=await fetch(base+'/im/v1/messages?receive_id_type=open_id',{method:'POST',redirect:'error',signal:limit,
        headers:{'content-type':'application/json',authorization:'Bearer '+token},
        body:JSON.stringify({receive_id:to.id,msg_type:'text',content:JSON.stringify({text:d.body}),uuid:d.delivery})});
      const body=await res.json();
      if(res.ok && body.code===0 && typeof body.data?.message_id==='string' && /^om_[a-zA-Z0-9_-]{5,128}$/.test(body.data.message_id)){
        this.db.prepare("UPDATE personal_message_draft SET status='sent',message_id=? WHERE id=? AND delivery=?").run(body.data.message_id,d.id,d.delivery);
        return say('飞书已收下发给'+to.label+'的第'+d.version+'版消息。',true,d.delivery);
      }
      if(!retry && res.status<500 && typeof body.code==='number' && body.code!==0){
        this.db.prepare("UPDATE personal_message_draft SET status='draft' WHERE id=? AND status='sending'").run(d.id);
        return say('飞书拒绝了这次投递，草稿保留。');
      }
      throw Error('unknown_delivery');
    }catch{
      this.db.prepare("UPDATE personal_message_draft SET status=? WHERE id=? AND status IN ('authorizing','sending')").run(submitted||retry?'unknown':'draft',d.id);
      return say(submitted?'这次发送的回执未到，送达情况未知。为免重复，我保留原记录。':'没有取得私人发送权限，草稿保留。');
    }
  }

  async handle(room:string,raw:string,store:boolean,signal:AbortSignal,request?:string):Promise<Reply|undefined>{
    const text=clean(raw);
    const wasDraft=this.lastDraftTurn.delete(room);
    const create=/^(?:帮我|请)?(?:拟一句|拟一条(?:消息)?|起草一条(?:消息)?|起草消息|拟短信)[，,：:\s]*(.{1,500})$/u.exec(text);
    const confirm=/^确认发送(?:第([0-9]{1,8}|[一二三四五六七八九十])版)?$/u.exec(text);
    const status=/^(?:查|看|核对)(?:一下)?(?:这条|第([0-9]{1,8})版)?(?:消息)?发送回执$/u.exec(text);
    const retry=/^用原编号重试发送第([0-9]{1,8}|[一二三四五六七八九十])版$/u.exec(text);
    const cancel=/^(?:取消发送|取消(?:这份)?(?:消息|短信)草稿|别发了)$/u.test(text);
    const pick=/^(?:收件人(?:选|改为|是)|发给|选收件人)[：:\s]*(.{1,30})$/u.exec(text);
    const edit=/^(?:把正文改为|正文改为|改成|改为)[：:\s]*(.{1,500})$/u.exec(text);
    if(!create&&!confirm&&!status&&!retry&&!cancel&&!pick&&!edit)return;
    if(edit && !wasDraft && !/正文/u.test(text))return;
    if(!store) return (edit||pick)?undefined:say('临时谈话不保存或发送私人消息。');
    if(this.lastDraftTurn.size>=100)this.lastDraftTurn.delete(this.lastDraftTurn.values().next().value!);
    this.lastDraftTurn.add(room);
    const d=status?.[1]?this.db.prepare('SELECT * FROM personal_message_draft WHERE owner=? AND room=? AND version=?').get(this.owner,room,Number(status[1])) as Draft|undefined:this.latest(room);
    if(create){
      if(d && ['authorizing','sending','unknown'].includes(d.status) && d.body===create[1]) return say('上一条相同正文的投递仍待核对，先保留原记录。');
      this.cancel(room);
      const id=randomUUID(),version=(d?.version??0)+1;
      this.db.prepare("INSERT INTO personal_message_draft(id,owner,room,version,body,status,delivery) VALUES(?,?,?,?,?,'draft',?)")
        .run(id,this.owner,room,version,create[1],randomUUID());
      return say(this.preview(this.latest(room)!),true);
    }
    if(!d)return confirm || status?say('这通没有待确认的消息草稿。'):undefined;
    if(status)return this.lookup(d,signal);
    if(retry){
      if(versionWord(retry[1])!==d.version)return say('重试版本与当前草稿不符。');
      if(d.status==='sent')return say('这版已有投递回执。',true,d.delivery);
      if(!d.attempted || !['unknown','sending'].includes(d.status) || Date.now()-d.attempted>=55*60_000)
        return say('当前没有可以在飞书去重时限内核对的未知投递。');
      return this.send(d,signal,request,true);
    }
    if(confirm && (!confirm[1] || versionWord(confirm[1])!==d.version))
      return say('请核对当前第'+d.version+'版，旧确认无效。');
    if(d.status==='sent') return confirm?say('第'+d.version+'版消息已经取得发送回执。',true,d.delivery):undefined;
    if(d.status==='cancelled')return confirm?say('这份草稿已取消。'):undefined;
    if(cancel && ['authorizing','draft'].includes(d.status)){
      this.db.prepare("UPDATE personal_message_draft SET status='cancelled' WHERE id=? AND status IN ('draft','authorizing')").run(d.id);
      return say('已取消这份消息草稿。',true);
    }
    if(d.status!=='draft')return say('这条消息已进入投递流程，目前不能确认新的投递。');
    if(confirm)return this.send(d,signal,request);
    if(pick){
      const all=contacts(),name=pick[1],choices=all.filter(c=>c.name===name||c.label===name);
      if(choices.length!==1){
        const updated=this.revise(d,{recipient:null,choice:name});
        return say(choices.length?'第'+updated.version+'版尚未选定收件人。请选择'+choices.map(c=>c.label).join('或')+'。':'没有找到这个已授权的收件人。');
      }
      return say(this.preview(this.revise(d,{recipient:choices[0].id,choice:null})),true);
    }
    if(edit){
      const body=/^[\d零一二两三四五六七八九十]+分钟$/u.test(edit[1]) && /[\d零一二两三四五六七八九十]+分钟/u.test(d.body)
        ? d.body.replace(/[\d零一二两三四五六七八九十]+分钟/u,edit[1]):edit[1];
      return say(this.preview(this.revise(d,{body})),true);
    }
  }
}
