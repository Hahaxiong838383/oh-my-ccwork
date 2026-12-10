(function(global){
  'use strict';
  const number=s=>{
    if(!s)return NaN;
    if(/^\d+$/.test(s))return Number(s);
    const d='零一二三四五六七八九',v=s.replace(/两/g,'二');
    if(v==='十')return 10;
    if(v.includes('十')){const [a,b]=v.split('十');return (a?d.indexOf(a):1)*10+(b?d.indexOf(b):0);}
    return d.indexOf(v);
  };
  function parts(ms,tz){
    const fmt=new Intl.DateTimeFormat('en-GB',{timeZone:tz,hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
    return Object.fromEntries(fmt.formatToParts(ms).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)]));
  }
  const wall=p=>Date.UTC(p.year,p.month-1,p.day,p.hour||0,p.minute||0);
  function instant(target,tz){
    let ms=wall(target);
    for(let i=0;i<4;i++){const delta=wall(target)-wall(parts(ms,tz));if(!delta)break;ms+=delta;}
    if(wall(parts(ms,tz))!==wall(target) || [-3600000,3600000].some(n=>wall(parts(ms+n,tz))===wall(target)))return null;
    return ms;
  }
  const stamp=(ms,tz)=>new Intl.DateTimeFormat('zh-CN',{timeZone:tz,month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(ms);
  const dayPattern=/今天|明天|后天|(?:下周|本周|这周|周|星期)[一二三四五六日天]/u;
  function dayFor(word,base,tz){
    const now=parts(base,tz),day=new Date(wall({...now,hour:0,minute:0}));
    let offset=word==='明天'?1:word==='后天'?2:0;
    if(word && /周|星期/u.test(word)){
      const weekday=(day.getUTCDay()+6)%7,target='一二三四五六日'.indexOf(word.at(-1).replace('天','日'));
      offset=target-weekday;
      if(word.startsWith('下周'))offset+=7;
      else if(offset<0 && !/本周|这周/u.test(word))offset+=7;
    }
    day.setUTCDate(day.getUTCDate()+offset);
    return {year:day.getUTCFullYear(),month:day.getUTCMonth()+1,day:day.getUTCDate()};
  }
  function at(text,base,tz){
    const m=/(凌晨|早上|上午|中午|下午|晚上)?\s*([0-9一二两三四五六七八九十零]{1,3})(?:[:：]([0-5]\d)|点(?:钟)?(半|[0-9一二三四五六七八九十零]{1,3}分(?!钟))?)/u.exec(text);
    if(!m)return null;
    let h=number(m[2]);const min=m[3]?Number(m[3]):m[4]==='半'?30:m[4]?number(m[4].slice(0,-1)):0;
    if(/下午|晚上|中午/.test(m[1]||'') && h<12 && (m[1]!=='中午'||h<=3))h+=12;
    if(m[1]==='凌晨' && h===12)h=0;
    if(h<0||h>23||min<0||min>59)return null;
    return instant({...dayFor(dayPattern.exec(text)?.[0],base,tz),hour:h,minute:min},tz);
  }
  const explicit=t=>/^(?:请|帮我|麻烦|给我|我想|我要|我需要|在|把|查|看|改|取消|确认|安排|新建|添加|创建|记|预约|今天|明天|后天|本周|周|下周|日历|日程)/u.test(t) &&
    /预约|日历|日程/u.test(t) && !/如果|假设|怎么用|是什么意思|举例/u.test(t);
  const change=/^(?:把(?:刚才|这个|那个)(?:的)?(?:日程|预约))?(?:改到|改为|改在|挪到|移到|改约)/u;
  function create(calendarOp,clock=Date.now){
    let draft=null,previous=null,until=0;
    const replies=new Map();
    function selected(){
      const data=calendarOp('list',{});
      if(!data?.ok)return {error:data?.message||'手机没有授权读取日历。'};
      const cal=data.calendars?.find(c=>String(c.id)===String(data.selectedCalendarId));
      if(!cal)return {error:'请先在手机工具里选定一个私人日历。'};
      return {cal};
    }
    function say(text,active=!!(draft||previous)){return {handled:true,text,active};}
    function inspect(d){
      const res=calendarOp('query',{calendarId:d.calendarId,startMs:d.startMs,endMs:d.endMs+6*3600000,timeZone:d.timeZone});
      if(!res?.ok)return say(res?.message||'没有取得这个时段的日历，暂时不能确认。');
      const occupied=(res.events||[]).filter(e=>String(e.eventId)!==String(d.eventId));
      const hit=occupied.filter(e=>Number(e.startMs)<d.endMs && Number(e.endMs)>d.startMs);
      d.conflict=hit.length>0;
      if(d.conflict){
        let start=d.startMs;const duration=d.endMs-d.startMs;
        for(const e of [...occupied].sort((a,b)=>a.startMs-b.startMs))if(e.startMs<start+duration && e.endMs>start)start=e.endMs;
        return say('这个时段与已有日程重叠。'+(start+duration<=d.endMs+6*3600000?'可改到'+stamp(start,d.timeZone)+'。':'请另选时间。'));
      }
      return say(stamp(d.startMs,d.timeZone)+'，'+d.timeZone+'，'+d.title+'，共'+((d.endMs-d.startMs)/60000)+'分钟。说“确认预约”才写入。');
    }
    function handle(raw,id){
      if(id && replies.has(id))return replies.get(id);
      if(clock()>until){draft=null;previous=null;}
      const t=raw.trim().replace(/[。！？!?]+$/u,'');
      const current=draft||previous;
      if(!explicit(t) && !(current && change.test(t)))return {handled:false,active:false};
      const answer=()=>{
        if(/^(取消预约|取消这次日程编辑|取消日程草稿)$/u.test(t)){draft=null;previous=null;return say('已取消这次日程编辑。');}
        const choice=selected();if(choice.error)return say(choice.error,false);
        const cal=choice.cal;
        if(current && String(current.calendarId)!==String(cal.id)){draft=null;previous=null;return say('选用的日历已更换，请重新说明要安排的日程。',false);}
        const tz=cal.timeZone||Intl.DateTimeFormat().resolvedOptions().timeZone;
        if(/^(确认预约|确认(?:创建|修改)日程)$/u.test(t)){
          if(!draft)return say('没有待确认的预约。');
          if(draft.conflict)return say('原时段有冲突，请先改时间。');
          if(!cal.writable)return say('所选日历只读，无法写入。');
          const d=draft,created=calendarOp(d.eventId?'update':'create',d);
          if(!created?.ok){if(created?.code==='conflict')d.conflict=true;return say(created?.message||'系统日历未确认写入。');}
          if(!created.eventId || (d.eventId && String(d.eventId)!==String(created.eventId))){draft=null;return say('系统未返回可核对的原事件编号。',false);}
          previous={...d,eventId:String(created.eventId)};draft=null;
          const checked=calendarOp('query',previous);
          if(!checked?.ok || !checked.events?.some(e=>String(e.eventId)===previous.eventId && Number(e.startMs)===d.startMs && Number(e.endMs)===d.endMs && e.title===d.title))
            return say('系统已返回事件编号，这次还未读回相符的日程。');
          return say('已从所选日历读回'+d.title+'，'+stamp(d.startMs,tz)+'，'+tz+'，共'+((d.endMs-d.startMs)/60000)+'分钟。');
        }
        const altering=change.test(t);
        if(altering&&!current)return say('这通没有可调整的日程，请说明要安排的时间。',false);
        if(/(?:有哪些|有什么|查|查看|看看).*(?:预约|日程|日历)|(?:预约|日程|日历).*(?:有哪些|有什么)/u.test(t) && !altering){
          const date=dayFor(dayPattern.exec(t)?.[0],clock(),tz),start=instant({...date,hour:0,minute:0},tz);
          const tomorrow=new Date(wall(date)+86400000),end=instant({year:tomorrow.getUTCFullYear(),month:tomorrow.getUTCMonth()+1,day:tomorrow.getUTCDate(),hour:0,minute:0},tz);
          if(start===null||end===null)return say('这一天的时区边界不明确。',false);
          const result=calendarOp('query',{calendarId:String(cal.id),startMs:start,endMs:end,timeZone:tz});
          return say(result?.ok?(result.events?.slice(0,4).map(e=>stamp(e.startMs,tz)+' '+e.title).join('。')||'所选日历当天没有日程。'):(result?.message||'未读到日程。'),false);
        }
        if(!cal.writable)return say('所选日历只读，无法创建或修改预约。',false);
        const startMs=at(t,altering&&!dayPattern.test(t)?current.startMs:clock(),tz);
        if(startMs===null)return say('请说具体日期和当地时间，例如“下周二下午三点预约产品复盘，半小时”。');
        const duration=/([\d一二两三四五六七八九十零]+)分钟/u.exec(t);
        const minutes=duration?number(duration[1]):/半(?:个)?小时/u.test(t)?30:altering?(current.endMs-current.startMs)/60000:30;
        if(minutes<1||minutes>1440)return say('请指定一天以内的日程时长。');
        const title=/(?:标题(?:叫|为|是)?|预约|安排)(?:一个|一次|一场)?[：:\s]*([^，,。]{1,64})/u.exec(t)?.[1]?.trim();
        if(!altering && (!title || dayPattern.test(title)||/[:：点]/u.test(title)))return say('请补充日程标题，例如“下周二下午三点预约产品复盘，半小时”。',false);
        draft={calendarId:String(cal.id),title:altering?current.title:title,startMs,endMs:startMs+minutes*60000,timeZone:tz,eventId:altering?current.eventId:undefined,conflict:true};
        return inspect(draft);
      };
      const result=answer();until=clock()+180000;
      if(id){if(replies.size>=32)replies.delete(replies.keys().next().value);replies.set(id,result);}
      return result;
    }
    return {handle,clear(){draft=null;previous=null;until=0;replies.clear();}};
  }
  global.NightCalendarVoice={create};
})(window);
