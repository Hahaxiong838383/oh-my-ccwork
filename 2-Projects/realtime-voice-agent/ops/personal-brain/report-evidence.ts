import type {SearchResult} from './p003/tools/search-tasks.js';

export type OriginalSource = SearchResult['sources'][number] & {
  published_at?:string;
  search_index_date?:string;
  event_date?:string;
  sampled_at?:string;
  quote?:string;
};

function eventDate(sentence:string) {
  const dates=[...sentence.matchAll(/(20\d\d)年(\d{1,2})月(\d{1,2})日/gu)];
  if(dates.length!==1 || !/(?:举行|开幕|闭幕|完成|发射|启动|收盘|收于|收报|上市|获批|通车|投运|生效|夺冠|抵达)/u.test(sentence)
    || /(?:拟于|预计|将于|计划|预定|报道|刊发|发稿|记者获悉|宣布将)/u.test(sentence)) return;
  const match=dates[0];
  const before=sentence.slice(0,match.index).trim();
  if(before && before!=='北京时间' && !/(?:已于|正式于|于)$/u.test(before)) return;
  const [,y,m,d]=match;
  const iso=[y,m.padStart(2,'0'),d.padStart(2,'0')].join('-');
  const stamp=Date.parse(iso+'T00:00:00Z');
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0,10)===iso ? iso : undefined;
}

// A dispatch can give its year in the article header and its month/day in the lead.
export function sameDayDispatch(sentence:string) {
  sentence=sentence.replace(/^\[本页发稿日 \d{4}-\d{2}-\d{2}\] /u,'');
  const dispatch=/^(?:新华社|中新社|本报)[\p{Script=Han}·]{0,16}(\d{1,2})月(\d{1,2})日电\s*(.+)$/u.exec(sentence);
  if(!dispatch) return;
  const [,month,day,lead]=dispatch;
  if(/去年|前年|往年|年前|当年|曾于|计划|拟于|预计|将于|有望|预定|20\d{2}年/u.test(lead))return;
  const dates=[...lead.matchAll(/(\d{1,2})月(\d{1,2})日/gu)];
  if(dates.length!==1 || +dates[0][1]!==+month || +dates[0][2]!==+day ||
      !/建成开通|正式通车|正式开幕|成功发射|正式启动|正式投运/u.test(lead)) return;
  return month.padStart(2,'0')+'-'+day.padStart(2,'0');
}

export function reportSource(title:string,url:string,published:string|null,body?:string):OriginalSource {
  const source:OriginalSource={title,url,date:published,...(published?{published_at:published}:{})};
  if(!body) return source;
  const sentences=body.split(/[。！？\n]/u).map(s=>s.trim()).filter(Boolean);
  const candidates=sentences.map(text=>({date:eventDate(text),text})).filter(s=>s.date);
  const event=candidates.length===1 ? candidates[0] : undefined;
  const latest=published?.slice(0,10) ?? new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(Date.now());
  if(event?.date && event.date<=latest){
    source.event_date=event.date;
    source.quote=event.text.slice(0,180);
  } else if(!candidates.length){
    const dispatches=sentences.filter(s=>sameDayDispatch(s));
    if(dispatches.length===1 && dispatches[0].length<=180){
      source.quote=dispatches[0].replace(/^\[本页发稿日 \d{4}-\d{2}-\d{2}\] /u,'');
      if(published && published.slice(5,10)===sameDayDispatch(dispatches[0]))
        source.event_date=published.slice(0,10);
    }
  }
  return source;
}

const displayDate=(v:string)=>v.slice(0,10).replace(/^(\d{4})-(\d{2})-(\d{2})$/u,(_,y,m,d)=>y+'年'+Number(m)+'月'+Number(d)+'日');

export function reportDateKind(raw:string) {
    const q=raw.replace(/[，。？！,.!?\s]/gu,'');
    if(!/^(?:那|那么)?(?:这个事件|这件事|这条新闻|这篇报道|这条报道|这份行情|它)?(?:是)?(?:什么时候|哪天|哪一天)(?:发生|发布|发稿|采样|收盘)(?:的|呢|啊)?$/u.test(q)) return;
    return /发布|发稿/u.test(q)?'published_at':/采样|收盘/u.test(q)?'sampled_at':'event_date';
}

export class ReportFollowups {
  private rooms=new Map<string,{at:number,sources:OriginalSource[],text:string}>();
  record(room:string,result:{tool?:string;sources?:OriginalSource[],text?:string}) {
    this.rooms.delete(room);
    if(result.tool!=='search' || !result.sources?.length) return;
    if(this.rooms.size>=128) this.rooms.delete(this.rooms.keys().next().value!);
    this.rooms.set(room,{at:Date.now(),sources:result.sources.slice(0,5),text:result.text?.slice(0,300)??''});
  }
  take(room:string) {
    const entry=this.rooms.get(room);
    this.rooms.delete(room);
    return entry && Date.now()-entry.at<180_000 ? entry : {sources:[],text:''};
  }
  answer(raw:string,sources:OriginalSource[]):SearchResult|undefined {
    const kind=reportDateKind(raw);
    if(!kind)return;
    const label={published_at:'发稿日期',sampled_at:'行情采样时间',event_date:'事件日期'}[kind];
    if(!sources.length) return {text:'这一轮没有可核对的原文，请先指定要问的报道或行情。',sources:[]};
    const known=sources.filter(s=>s[kind]);
    if(!known.length){
      if(kind==='published_at'){
        const days=[...new Set(sources.flatMap(s=>s.search_index_date ? [new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(Date.parse(s.search_index_date))] : []))];
        if(days.length)return {text:'原文发稿日期还没核实。搜索结果标注的日期按北京时间是'+days.map(displayDate).join('、')+'。',sources};
      }
      const pub=sources.find(s=>s.published_at);
      return {text:'原文没有明确给出'+label+'。'+(pub && kind==='event_date'?'能核实的发稿日期是'+displayDate(pub.published_at!)+'。':''),sources};
    }
    const values=new Set(known.map(s=>s[kind]));
    const format=(s:OriginalSource)=>kind==='sampled_at'?s[kind]!:displayDate(s[kind]!);
    if(values.size===1) return {text:label+'是'+format(known[0])+'。',sources:known};
    return {text:'几条原文的'+label+'不同。'+known.slice(0,3).map(s=>s.title+'写的是'+format(s)).join('。')+'。',sources:known};
  }
}
