(function(global) {
  'use strict';
  function number(text) {
    if (/^\d+$/.test(text)) return Number(text);
    const digits = '零一二三四五六七八九';
    const [tens, ones] = text.replace(/两/g,'二').split('十');
    return ones === undefined ? digits.indexOf(tens) :
      10 * (tens ? digits.indexOf(tens) : 1) + (ones ? digits.indexOf(ones) : 0);
  }
  const n = '[0-9零一二两三四五六七八九十]+';
  const countdown = new RegExp('^('+n+')分钟(?:后)?提醒我(.{1,80})$','u');
  const weekly = new RegExp('^每(?:周|星期)([一二三四五六日天])(凌晨|早上|上午|中午|下午|晚上)?('+n+')(?:[:：]([0-5]\\d)|点(半)?(?:钟)?)提醒我(.{1,80})$','u');
  const manage = /^(取消|延后|确认)(?:这个|刚才的|这条)?提醒(?:[：:，, ]*(.*))?$/u;
  function handle(raw, id, tools, headset, now=Date.now()) {
    const t=raw.trim().replace(/^(?:请|麻烦)?(?:帮我|给我)?/u,'').replace(/[。！!？?]$/u,'');
    const timer=countdown.exec(t), week=weekly.exec(t), edit=manage.exec(t);
    const bareAck=t==='知道了';
    if (!timer && !week && !edit && !bareAck) return {handled:false};
    if (bareAck && !headset) return {handled:false};
    const reply=text=>({handled:true,text});
    if (timer || week) {
      const spec={id:'voice_'+id,title:(timer?timer[2]:week[6]).trim().replace(/^[，,：: ]+/u,''),kind:timer?'countdown':'weekly'};
      if (!spec.title) return reply('提醒内容是什么？');
      if (timer) {
        spec.minutes=number(timer[1]);
        if (!(spec.minutes>=1 && spec.minutes<=10080)) return reply('请给一个一周以内的分钟数。');
      } else {
        spec.weekday='一二三四五六日'.indexOf(week[1].replace('天','日'))+1;
        let hour=number(week[3]);
        if (['下午','晚上'].includes(week[2]) && hour<12 || week[2]==='中午' && hour<=3) hour+=12;
        if (week[2]==='凌晨' && hour===12) hour=0;
        if (hour<0 || hour>23) return reply('请说明提醒的小时。');
        spec.time=String(hour).padStart(2,'0')+':'+(week[4] || (week[5]?'30':'00'));
        spec.timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone;
      }
      const result=tools.scheduleReminder(spec);
      if (!result?.ok || result.status!=='scheduled_local') return reply(result?.message || '这次未收到本机排程确认，请打开日程查看。');
      return reply(spec.title+'，'+(timer?spec.minutes+'分钟后':('每周'+week[1]+' '+spec.time+'，'+spec.timeZone))+'，已排入本机。'+(tools.reminderTimingNotice?.() || ''));
    }
    const op=bareAck?'确认':edit[1];
    const target=bareAck?'':(edit[2]||'').trim();
    const matches=tools.getReminders().filter(item=>{
      if (op==='确认') {
        if (!['delivered','deferred_dnd'].includes(item.status)) return false;
        if (bareAck && (!item.deliveredAt || now-item.deliveredAt<0 || now-item.deliveredAt>120000 || item.status==='deferred_dnd')) return false;
      } else if (['cancelled','acknowledged'].includes(item.status)) return false;
      return !target || item.title===target;
    });
    if (matches.length!==1) {
      if (bareAck && !matches.length) return {handled:false};
      return reply(matches.length?'有多条提醒，请说“'+op+'提醒”并带上完整标题。':'没找到符合条件的提醒。');
    }
    const item=matches[0];
    const result=op==='确认'?tools.ackReminder(item.id):op==='取消'?tools.cancelReminder(item.id):tools.snoozeReminder(item.id,5);
    if (!result?.ok) return reply(result?.message || '这次没有收到手机的操作回执。');
    return reply(item.title+'，'+({确认:'已确认。',取消:'已取消。',延后:'已延后五分钟。'})[op]+(op==='延后'?(tools.reminderTimingNotice?.() || ''):''));
  }
  global.NightReminderVoice={handle};
})(window);
