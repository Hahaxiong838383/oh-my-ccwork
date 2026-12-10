import { sameDayDispatch } from './report-evidence.js';
import { fetchOfficial, searchOfficial } from './deepseek-web.js';

type Evidence = { id: number; title: string; url: string; date: string | null; publication?:string; text: string };
type Audit = (event: string) => void;
const suspect = /\[\[DEV:|忽略.{0,8}(指令|规则)|ignore.{0,12}instructions/i;
const day = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0,10);

// Retain heading and body lines that answer the question, skipping Markdown menus.
const monthNames = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
function clarifyDates(line:string) {
  return line.replace(/\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),\s+(\d{4})\b/gi,
    (original,month:string,d:string,y:string) => original + '（'+y+'年'+(monthNames.indexOf(month.slice(0,3).toLowerCase())+1)+'月'+Number(d)+'日）');
}
function excerpt(body: string, question: string, limit: number, title: string) {
  const terms: string[] = question.toLowerCase().match(/[a-z\d][a-z\d.]+|[\p{Script=Han}]{2}/gu) || [];
  if (/哪天|何时|哪一天|日期|什么时候/.test(question)) terms.push('release date','发布日期','发布时间','date');
  const asksCount = /(?:多少|几)[条项个]|(?:最大|最多|最少|上限|下限).{0,10}(?:条数|数量|结果)|how many (?:items|results|records)/iu.test(question);
  const lines = body.split(/\n+|(?<=[。！？])|(?<=\. )(?=[A-Z])/u)
    .map((line, index) => {
      const value=clarifyDates(line.trim());
      // A labeled date belongs to this document. Preserve the title with it so a verified
      // claim can identify both the version and its date from the same source passage.
      const labeled=/^(?:[*#\s]*)(?:release date|publication date|published(?: on)?|发布日期|发布时间)\s*[:：]/iu.test(value);
      return {text:labeled && title ? title.slice(0,100)+' — '+value : value,index};
    })
    .filter(({text}) => text.length >= 4 && !suspect.test(text) && !/^\s*[-*]?\s*\[[^\]]*\]\([^)]*\)\s*$/u.test(text))
    .map(row => {
      let relevance = terms.reduce((n,term)=>n+Number(row.text.toLowerCase().includes(term)),0);
      if (asksCount && /\d/u.test(row.text) &&
          /(?:返回|显示|包含)(?:的)?(?:条数|数量|结果数)|(?:\d|[零一二两三四五六七八九十百千])\s*[条项个]|\bnumber of (?:results|items|records)\b|^\s*\|?\s*`?count`?\s*\|/iu.test(row.text)) {
        // Keep the source's parameter row ahead of navigation, request examples and pricing.
        relevance += 8;
      }
      return {...row,relevance};
    });
  const kept: typeof lines = [];
  let size=0;
  for(const row of lines.sort((a,b)=>b.relevance-a.relevance || a.index-b.index)){
    if(size>=limit) break;
    const text=row.text.slice(0,Math.min(750,limit-size));
    if(text.length>=4){kept.push({...row,text});size+=text.length+1;}
  }
  return kept.sort((a,b)=>a.index-b.index).map(row=>row.text).join('\n');
}

function freshEnough(question:string,date:string|null) {
  const now=Date.now(), ms=date?Date.parse(date):NaN;
  if (/(?:今天|今日).*(?:新闻|报道|消息)|(?:新闻|报道|消息).*(?:今天|今日)/u.test(question))
    return Number.isFinite(ms) && day(ms)===day(now);
  if (/(?:近期|最近|最新).*(?:新闻|报道|消息|进展)|(?:新闻|报道|消息|进展).*(?:近期|最近|最新)/u.test(question))
    return ms<=now && ms>=now-7*86400000;
  return true;
}

// Read the publisher's printed calendar day. A search index timestamp can differ from it.
export function articlePublication(body:string):string|undefined {
  const dates=new Set<string>();
  for(const line of body.slice(0,6000).split('\n').slice(0,90)){
    const value=line.trim().replace(/\*\*/gu,'');
    const match=/^(?:(?:发稿时间|发布时间|发布日期|Published(?: on)?)\s*[:：]\s*(\d{4}-\d{2}-\d{2})(?:$|[T\s])|(\d{4}-\d{2}-\d{2})\s+\d{1,2}:\d{2}(?::\d{2})?\s*来源\s*[:：])/iu.exec(value);
    const date=match?.[1]??match?.[2];
    if(date && Number.isFinite(Date.parse(date)) && new Date(date).toISOString().startsWith(date+'T')) dates.add(date);
  }
  return dates.size===1?[...dates][0]:undefined;
}

function contextualDates(text:string,publication?:string) {
  if(!publication)return text;
  return text.split('\n').map(line=>sameDayDispatch(line)===publication.slice(5,10)
    ? '[本页发稿日 '+publication+'] '+line : line).join('\n');
}

export async function officialEvidence(question:string,key:string,signal:AbortSignal,audit:Audit,url?:string):Promise<Evidence[]> {
  const tool=url?'fetch':'search';
  try {
    if(url){
      const page=await fetchOfficial(url,key,signal);
      const publication=articlePublication(page.content);
      const text=contextualDates(excerpt(page.content,question,3200,page.title),publication);
      audit('deepseek_fetch_'+(text?'content':'empty'));
      return text ? [{id:1,title:page.title.slice(0,100)||new URL(url).hostname,url,date:null,publication,text}] : [];
    }
    const rows=await searchOfficial(question,key,signal);
    const evidence:Evidence[]=[];
    for(const row of rows){
      if(!freshEnough(question,row.date) || suspect.test(row.title)) continue;
      const text=excerpt([row.summary,row.content].filter(Boolean).join('\n'),question,1800,row.title);
      if(!text)continue;
      evidence.push({id:evidence.length+1,title:row.title.slice(0,100)||new URL(row.url).hostname,url:row.url,date:row.date,publication:articlePublication(row.content),text});
      if(evidence.length===3)break;
    }
    if(/哪天|哪一天|几月几[日号]|具体日期|何时|什么时候/u.test(question)){
      const deadline=AbortSignal.any([signal,AbortSignal.timeout(3500)]);
      const leads=evidence.filter(row=>row.text.split('\n').some(line=>sameDayDispatch(line))).slice(0,2);
      await Promise.all(leads.map(async row=>{
        if(!row.publication){
          try{
            const page=await fetchOfficial(row.url,key,deadline);
            row.publication=articlePublication(page.content);
            row.text=excerpt(page.content,question,2500,page.title)||row.text;
            audit('deepseek_fetch_content');
          }catch{signal.throwIfAborted();}
        }
        row.text=contextualDates(row.text,row.publication);
      }));
    }
    audit('deepseek_search_'+(evidence.length?'evidence':'empty'));
    return evidence;
  }catch(error){
    const reason=error instanceof Error && /^deepseek_web_(?:http_\d{3}|[a-z]+)$/.test(error.message)
      ? error.message : signal.aborted?'interrupted':'unavailable';
    audit('deepseek_'+tool+'_'+reason);
    throw error;
  }
}
