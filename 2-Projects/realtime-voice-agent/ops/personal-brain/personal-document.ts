export type DocumentCitation = {version:string; page:number; quote:string};
export type SelectedPdf = {version:string; name:string; pages:string[]};
type Entry = {pdf:SelectedPdf; expires:number; lastQuestionAt:number};

const ttl = 30 * 60_000;
const documentReference = /说明书|手册|这份(?:材料|指南|文件|文档|资料)|这[个份张]PDF|文档[里中]|文件[里中]|刚(?:上传|选中|选的)|根据.{0,8}(?:PDF|文件|文档)/iu;
const closeCommand = /^(?:请|帮我)?(?:取消选择|关闭|移除|清除|收起)(?:这[个份])?(?:文档|文件|说明书|PDF)[。！!\s]*$/iu;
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
  {ask:/多久|多长时间|几秒|多少秒|几分钟|等待时间|持续时间/u, evidence:/[\d零一二两三四五六七八九十百点.]+\s*(?:毫秒|秒钟?|分钟|小时|天)/u},
  {ask:/电压|多少伏|几伏/u,evidence:/[\d.]+\s*(?:mV|kV|V\b|伏特?)/iu},
  {ask:/电流|多少安培|多少毫安/u,evidence:/[\d.]+\s*(?:mA|A\b|毫安|安培)/iu},
  {ask:/功率|多少瓦/u,evidence:/[\d.]+\s*(?:kW|W\b|瓦特?)/iu},
  {ask:/温度|多少度/u,evidence:/[-\d.]+\s*(?:°[CF]|℃|摄氏度)/iu},
];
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
function evidence(pdf:SelectedPdf,question:string) {
  const field=fields.find(f=>f.ask.test(question));
  const topic=question.replace(documentReference,'').replace(/多久|多长时间|几秒|多少秒|几分钟|是多少|多少|请告诉我|一下|上的|里的/gu,' ');
  const tokens=[...new Set(words(topic))];
  const candidates: {citation:DocumentCitation;score:number}[]=[];
  for (const [index,page] of pdf.pages.entries()) {
    for (const match of page.matchAll(/[^。！？!?\n；;]+[。！？!?；;]?/gu)) {
      const quote=match[0].trim();
      if (!quote || quote.length>600 || (field && !field.evidence.test(quote))) continue;
      const normalized=quote.normalize('NFKC').toLowerCase();
      const hits=tokens.filter(t=>normalized.includes(t));
      const score=hits.reduce((n,t)=>n+Math.min(5,t.length),0);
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
      const refersBack=entry.lastQuestionAt && this.now()-entry.lastQuestionAt<90_000 && /^(?:那|它|还提到|还有|第\s*\d+\s*页)/u.test(question);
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
