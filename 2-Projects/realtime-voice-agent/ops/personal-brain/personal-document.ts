import {parseNumberToken} from './units-math.js';

export type DocumentCitation = {version:string; page:number; quote:string};
export type SelectedPdf = {version:string; name:string; pages:string[]};
type Entry = {pdf:SelectedPdf; expires:number; lastQuestionAt:number};

const ttl = 30 * 60_000;
const documentReference = /说明书|手册|这份(?:材料|指南|文件|文档|资料)|这[个份张]PDF|文档[里中]|文件[里中]|刚(?:上传|选中|选的)|根据.{0,8}(?:PDF|文件|文档)/iu;
const closeCommand = /^(?:请|帮我)?(?:取消选择|关闭|移除|清除|收起)(?:这[个份])?(?:文档|文件|说明书|PDF)[。！!\s]*$/iu;
const pageReference=/第\s*([\d零〇一二两三四五六七八九十百]+)\s*页/u;
const otherTopic = /(?:换个话题|今天天气|天气怎么样|讲个故事|现在几点|查新闻|查天气|换个问题)/u;

export function readSelectedPdf(value:unknown):SelectedPdf|undefined {
  if (!value || typeof value !== 'object') return;
  const pdf = value as Partial<SelectedPdf>;
  if (typeof pdf.version !== 'string' || !/^[a-f0-9]{64}$/.test(pdf.version) ||
      typeof pdf.name !== 'string' || !pdf.name.trim() || pdf.name.length > 160 ||
      !Array.isArray(pdf.pages) || !pdf.pages.length || pdf.pages.length > 150) return;
  let bytes=0;
  for (const page of pdf.pages) {
    if (typeof page !== 'string' || /\u0000/u.test(page)) return;
    bytes+=Buffer.byteLength(page);
    if (bytes>240_000) return;
  }
  return {version:pdf.version, name:pdf.name.trim(),pages:pdf.pages.slice()};
}

// Extractive answers keep the quote exactly as found on the page, even when the question uses a synonym.
const fields = [
  {ask:/多久|多长时间|几秒|多少秒|几分钟|等待时间|持续时间/u, label:/等待时间|持续时间|时长/u, evidence:/[\d零一二两三四五六七八九十百点.]+\s*(?:毫秒|秒钟?|分钟|小时|天)/u},
  {ask:/电压|多少伏|几伏/u,label:/电压/u,evidence:/[\d.]+\s*(?:mV|kV|V\b|伏特?)/iu},
  {ask:/电流|多少安培|多少毫安/u,label:/电流/u,evidence:/[\d.]+\s*(?:mA|A\b|毫安|安培)/iu},
  {ask:/功率|多少瓦/u,label:/功率/u,evidence:/[\d.]+\s*(?:kW|W\b|瓦特?)/iu},
  {ask:/温度|多少度/u,label:/温度/u,evidence:/[-\d.]+\s*(?:°[CF]|℃|摄氏度)/iu},
];
const anyMeasurement=new RegExp(fields.map(field=>field.evidence.source).join('|'),'giu');
const segmenter = new Intl.Segmenter('zh', {granularity:'word'});
const ignore=new Set('请问 请 根据 在 里面 里 这份 这个 文件 文档 说明书 手册 PDF 是 的 了 要 需要 怎么 如何 什么 那 说 写 写着 写的 说的 是不是 我 想 知道 请问一下'.toLowerCase().split(' '));
function words(text:string) {
  const terms:string[]=[];
  let previous='';
  for(const part of segmenter.segment(text.normalize('NFKC').toLowerCase())){
    const word=part.segment;
    if(!part.isWordLike || ignore.has(word)){previous='';continue;}
    terms.push(word);
    if(previous && word.length===1) terms.push(previous+word);
    previous=word.length===1 ? word : '';
  }
  return terms;
}
// A matching unit establishes the kind of value, never which part or operation it belongs to.
type Measurement = typeof fields[number];
const questionFillers=new Set('这 份 里 里的 上 中 上的 的 地 那 那个 它 它的 要 需 需要 为 是 有 到 会 得 才 呢 吗 呀 了 时 时候 大概 大约 一般 通常 应 应该 应当 请 请问 请问一下 告诉 我 我想 知道 这个 该 第 页 原文 写 写着 写的 标注 标为 标称 数值 参数 是多少 多少 几 时间 时长'.split(' '));
function normal(text:string) {
  return text.normalize('NFKC').toLowerCase().replace(/按住|持续按压/gu,'长按').replace(/重置/gu,'复位');
}

function measurementTerms(question:string,field:Measurement) {
  let text=normal(question).replace(documentReference,' ').replace(pageReference,' ').replace(/(?:请)?给我(?:看)?(?:页码|出处|原文)|请告诉我/gu,' ')
    .replace(/多长时间|多久|(?:多少|几)(?:毫秒|秒钟?|分钟|毫安|安培|伏特?|瓦特?|度)/gu,' ');
  // Retain other quantities that form part of a name, e.g. the voltage of a temperature sensor.
  const label=Array.from(text.matchAll(new RegExp(field.label.source,'gu'))).at(-1);
  if(label)text=text.slice(0,label.index)+' '+text.slice(label.index+label[0].length);
  text=text.replace(/长按|短按|连按|按下|按/gu,' $& ');
  const terms:string[]=[];
  let short='';
  function flush(){if(short) terms.push(short);short='';}
  for(const part of segmenter.segment(text)){
    const word=part.segment;
    if(!part.isWordLike || questionFillers.has(word)){flush();continue;}
    // ICU splits unfamiliar Chinese names such as a button label into individual characters.
    if(/^\p{Script=Han}$/u.test(word)){short+=word;continue;}
    flush();terms.push(word);
  }
  flush();
  return [...new Set(terms)];
}

function mentions(text:string,term:string) {
  if(/^[a-z\d]+$/u.test(term)) return new RegExp('(?<![a-z0-9])'+term+'(?![a-z0-9])','u').test(text);
  return text.includes(term);
}

function* clauses(line:string) {
  let start=0;
  // Keep thousands separators and preserve the original offsets for verbatim citations.
  for(const separator of line.matchAll(/[。！？!?；;，()（）]|(?<!\d),|,(?!\d)|但是|但|而(?!非)|不过|另外/gu)){
    const mark=separator[0];
    const end=separator.index+mark.length;
    const text=line.slice(start,/[。！？!?；;]/u.test(mark)?end:separator.index);
    if(text.trim())yield {start,text,join:mark===',' || mark==='，'?line.slice(start,end):''};
    start=end;
  }
  if(start<line.length)yield {start,text:line.slice(start),join:''};
}

function canQualify(text:string) {
  return text.trim().length>0 && text.length<=64 && !/[，,。！？!?；;()（）]|不详|未知|未标|未给|未提|没写|没有/u.test(text) &&
    !fields.some(item=>item.evidence.test(text));
}

function measuredQuotes(page:string,field:Measurement,terms:string[]) {
  const quotes:string[]=[];
  let heading='';
  for(const lineMatch of page.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/gu)){
    const [,line,ending]=lineMatch;
    // Scope a value to its own clause. Adjacent statements can describe different parts with identical units.
    let preceding='';
    for(const clause of clauses(line)){
      const qualifier=clause.start===0?heading:preceding;
      preceding=clause.join && canQualify(clause.text)?clause.join:'';
      const quote=clause.text.trim();
      if(!quote || quote.length>600 || !field.evidence.test(quote) || /并非|而非|不是|不等于/u.test(quote))continue;
      // Unseparated table cells or prose with two different measurements lack a safe boundary.
      const values=Array.from(quote.matchAll(anyMeasurement));
      if(values.length>1){
        const [first,second]=values;
        const connector=quote.slice(first.index+first[0].length,second.index).trim();
        if(values.length!==2 || !/^(?:至|到|[-–—~～])$/u.test(connector) || !values.every(v=>field.evidence.test(v[0])))continue;
      }
      const valueText=normal(quote);
      if(terms.every(term=>mentions(valueText,term))){quotes.push(quote);continue;}
      if(!qualifier)continue;
      // A heading may qualify an immediately following value or field label. It cannot lend its
      // subject to a new statement about some other part or direction on the line below.
      const label=quote.replace(anyMeasurement,' ').replace(/(?:约|共|长达|持续|合计|耗时|用时|额定值|至|到)/gu,' ');
      const labels=measurementTerms(label,field);
      const context=(qualifier+clause.text).trim();
      if(labels.every(label=>terms.some(term=>mentions(label,term) || mentions(term,label))) &&
         terms.every(term=>mentions(normal(context),term)))quotes.push(context);
    }
    heading=canQualify(line)?line+ending:'';
  }
  return quotes;
}

function evidence(pdf:SelectedPdf,question:string) {
  let field:Measurement|undefined;
  let position=-1;
  for(const item of fields){
    const last=Array.from(question.matchAll(new RegExp(item.ask.source,'gu'))).at(-1);
    if(last && last.index>position){field=item;position=last.index;}
  }
  const pageNumber=pageReference.exec(question)?.[1];
  const requestedPage=pageNumber?parseNumberToken(pageNumber):undefined;
  const topic=question.replace(pageReference,'').replace(documentReference,'').replace(/多久|多长时间|几秒|多少秒|几分钟|是多少|多少|请告诉我|一下|上的|里的/gu,' ');
  const tokens=[...new Set(words(topic))];
  const required=field?measurementTerms(question,field):[];
  const candidates: {citation:DocumentCitation;score:number}[]=[];
  for (const [index,page] of pdf.pages.entries()) {
    if(requestedPage!==undefined && index+1!==requestedPage)continue;
    const quotes=field?measuredQuotes(page,field,required):Array.from(page.matchAll(/[^。！？!?\n；;]+[。！？!?；;]?/gu),m=>m[0].trim());
    for (const quote of quotes) {
      if (!quote || quote.length>600) continue;
      const normalized=quote.normalize('NFKC').toLowerCase();
      const hits=tokens.filter(t=>normalized.includes(t));
      const score=field?0:hits.reduce((n,t)=>n+Math.min(5,t.length),0);
      if (!field && !hits.some(t=>t.length>=2)) continue;
      candidates.push({citation:{version:pdf.version,page:index+1,quote},score});
    }
  }
  candidates.sort((a,b)=>b.score-a.score);
  if (!candidates.length) return;
  if (candidates[1]?.score===candidates[0].score && candidates[0].citation.quote!==candidates[1].citation.quote) return 'ambiguous';
  return candidates[0].citation;
}

export class PersonalDocuments {
  private rooms=new Map<string,Entry>();
  private now:()=>number;
  constructor(now:()=>number=Date.now) { this.now=now; }
  set(room:string,pdf:SelectedPdf) {
    this.sweep();
    if (!this.rooms.has(room) && this.rooms.size>=16) return false;
    this.rooms.set(room,{pdf,expires:this.now()+ttl,lastQuestionAt:0});
    return true;
  }
  clear(room:string,version?:string){
    if(!version || this.rooms.get(room)?.pdf.version===version) this.rooms.delete(room);
  }
  sweep() {
    for (const [room,entry] of this.rooms) if (entry.expires<=this.now()) this.rooms.delete(room);
  }
  answer(room:string,question:string):{text:string;citation?:DocumentCitation;cleared?:true}|undefined {
    this.sweep();
    const entry=this.rooms.get(room);
    if(closeCommand.test(question)) {
      this.clear(room);
      return {text:'已取消选择文件。',cleared:true};
    }
    if(otherTopic.test(question)) {if(entry)entry.lastQuestionAt=0;return;}
    const explicit=documentReference.test(question);
    if (!explicit) {
      if (!entry) return;
      const refersBack=entry.lastQuestionAt && this.now()-entry.lastQuestionAt<90_000 && (/^(?:那|它|还提到|还有)/u.test(question) || pageReference.test(question));
      const terms=words(question).filter(t=>t.length>=2 && !fields.some(f=>f.ask.test(t)));
      const namesPresent=terms.some(t=>entry.pdf.pages.some(page=>page.includes(t)));
      if(!refersBack && !(fields.some(f=>f.ask.test(question)) && namesPresent)) return;
    }
    if (!entry) return {text:'当前通话没有选中的文件。请在手机上选一份 PDF。'};
    entry.expires=this.now()+ttl; entry.lastQuestionAt=this.now();
    if(!entry.pdf.pages.some(p=>p.trim())) return {text:'这份 PDF 没有可读取的文字，可能是扫描件。'};
    const found=evidence(entry.pdf,question);
    if(found==='ambiguous') return {text:'这份文件里有几段可能相关。请说具体是哪个部件或操作。'};
    if(!found) return {text:'这份文件的可读正文中没有查到这个问题的依据。'};
    return {text:`第${found.page}页原文是：“${found.quote}”`,citation:found};
  }
}
