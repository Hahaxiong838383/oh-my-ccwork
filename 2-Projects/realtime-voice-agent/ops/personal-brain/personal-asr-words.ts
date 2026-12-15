import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {request} from 'node:http';
import {dirname,join} from 'node:path';

type Candidate = {word:string;at:number};
type Result = {text:string;revision?:number;present?:boolean};
const pending = new Map<string,Candidate>();
const issued = new Map<string,Candidate>();
const term = '[一-鿿A-Za-z0-9][一-鿿A-Za-z0-9 ]{0,19}';
const learn = /^(?:那就|请)?(?:以后|今后|下次)(?:都|就)?按(?:这个|这个词|这个名字)(?:来)?识别(?:吧)?$/u;
const correction = new RegExp('^(?:(识别错了|刚才听错了|你听错了)[，, ]*)?(?:我(?:刚才)?说的是|这个词是)[：: ]*[“「"]?('+term+')[”」"]?(?:[，, ]+(项目名|人名|名字|这个词|这个词语))?$','u');
const removal = new RegExp('^(?:(?:请)?(?:从|在)(?:我的|个人)?(?:识别)?热词(?:表|库)?(?:里|中)?(?:删除|移除|删掉)|(?:删除|移除)(?:识别)?热词)[：: ]*[“「"]?('+term+')[”」"]?$','u');
const explicit = new RegExp('^(?:请)?(?:把|将)[“「"]?('+term+')[”」"]?(?:加到|加进|加入|添加到)(?:我的|个人)?(?:语音)?识别热词(?:表|库)?$','u');

export function hasWordCandidate(room:string, now=Date.now()):boolean {
  const prior=pending.get(room);
  if(!prior) return false;
  if(now-prior.at>90_000){pending.delete(room);return false;}
  return true;
}

export function matchesAsrLexiconTurn(room:string, raw:string, now=Date.now()):boolean {
  const input=raw.trim().replace(/[。！？!?，,\s]+$/u,'');
  if(!input) return false;
  const pieces=input.split(/[，,。；;]\s*/u);
  const combined=pieces.length>1 && learn.test(pieces.at(-1)!);
  const head=combined?pieces.slice(0,-1).join('，'):input;
  const match=correction.exec(head);
  const corrected=match?.[2]?.trim();
  const clearWord=Boolean(corrected && (/[A-Za-z]/u.test(corrected) || match?.[1] || match?.[3] || combined));
  if(clearWord) return true;
  if(learn.test(input) || removal.test(input) || explicit.test(input)) return true;
  return hasWordCandidate(room, now);
}

export function takeWordCandidate(room:string):Candidate|undefined {
  const prior=pending.get(room);
  pending.delete(room);
  if(prior && Date.now()-prior.at<=90_000) return prior;
}
function remember(room:string,word:string) {
  if(pending.size>=128) pending.delete(pending.keys().next().value!);
  pending.set(room,{word,at:Date.now()});
}

async function publish(room:string,op:'add'|'remove',word:string,requestId:string|undefined,signal:AbortSignal):Promise<Result> {
  const file=process.env.PERSONAL_PROVIDERS_FILE, keyFile=process.env.BRAIN_CONSOLE_KEY_FILE;
  const unavailable='私人词表暂时无法核实，当前发布状态未知。';
  if(!file||!keyFile) return {text:unavailable};
  try {
    const key=readFileSync(keyFile,'utf8').trim();
    if(!/^[a-f0-9]{64}$/u.test(key)) return {text:unavailable};
    const id=createHash('sha256').update(JSON.stringify([room,requestId??randomUUID()])).digest('hex');
    const reply=await new Promise<{status:number;revision?:number;present?:boolean}>((resolve,reject)=>{
      const req=request({socketPath:join(dirname(file),'voice-words.sock'),path:'/recognition',method:'POST',
        signal:AbortSignal.any([signal,AbortSignal.timeout(1500)]),
        headers:{authorization:'Bearer '+key,'content-type':'application/json'}},res=>{
        let body='';
        res.setEncoding('utf8').on('data',part=>{body+=part;if(body.length>2048)req.destroy(Error('oversized'));});
        res.on('error',reject).on('end',()=>{
          try { const data=JSON.parse(body);resolve({status:res.statusCode??503,revision:data.revision,present:data.present}); }
          catch {reject(Error('invalid receipt'));}
        });
      });
      req.on('error',reject);req.end(JSON.stringify({op,word,id}));
    });
    signal.throwIfAborted();
    if(reply.status===400) return {text:'这个词没有通过私人识别词表的校验，未加入。'};
    if(reply.status!==200 || !Number.isSafeInteger(reply.revision) || typeof reply.present!=='boolean') return {text:unavailable};
    const text = reply.present ? '私人识别词表里已有“'+word+'”，新通话会加载这个词。'
      : '已核对私人词表，“'+word+'”不在里面。新通话会加载更新后的词表。';
    return {text,revision:reply.revision,present:reply.present};
  } catch {signal.throwIfAborted();return {text:unavailable};}
}

export async function correctedRecognition(room:string,raw:string,prior:Candidate|undefined,store:boolean,
  requestId:string|undefined,signal:AbortSignal):Promise<Result|undefined> {
  const input=raw.trim().replace(/[。！？!?，,\s]+$/u,'');
  const pieces=input.split(/[，,。；;]\s*/u);
  const combined=pieces.length>1 && learn.test(pieces.at(-1)!);
  const head=combined?pieces.slice(0,-1).join('，'):input;
  const match=correction.exec(head);
  const corrected=match?.[2].trim();
  const clearWord=corrected && (/[A-Za-z]/u.test(corrected) || match?.[1] || match?.[3] || combined);
  if(clearWord && !combined) {
    remember(room,corrected);
    return {text:'这句按“'+corrected+'”理解。'};
  }
  const follow=learn.test(input);
  const removed=removal.exec(input)?.[1].trim();
  const retryKey=requestId?JSON.stringify([room,requestId]):undefined;
  const retry=retryKey?issued.get(retryKey):undefined;
  const reference=prior?.word ?? (retry && Date.now()-retry.at<=90_000?retry.word:undefined);
  const word=removed || explicit.exec(input)?.[1].trim() || (combined && clearWord?corrected:follow?reference:undefined);
  if(!word) return follow?{text:'你想把哪个词加入私人识别词表？请告诉我具体词名。'}:undefined;
  if(!store) return {text:'这通是临时谈话，没有修改长期识别词表。'};
  if(follow && retryKey){
    if(issued.size>=128) issued.delete(issued.keys().next().value!);
    issued.set(retryKey,{word,at:Date.now()});
  }
  return publish(room,removed?'remove':'add',word,requestId,signal);
}
