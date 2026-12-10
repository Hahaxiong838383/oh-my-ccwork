const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const w={};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../assets/reminder-voice.js'),'utf8'),{window:w,Intl});
const items=[],now=Date.parse('2026-12-10T07:00:00Z');
const calls=[];
const tools={
  scheduleReminder(s){calls.push(s);return {ok:true,status:'scheduled_local'};},
  getReminders(){return items;},
  ackReminder(id){calls.push(id);return {ok:true,status:'acknowledged'};}
};
const ask=(txt,headset=true)=>w.NightReminderVoice.handle(txt,'0'.repeat(32),tools,headset,now);
assert.match(ask('每周五晚上八点提醒我复盘').text,/每周五 20:00/);
assert.equal(calls[0].weekday,5);assert.equal(calls[0].title,'复盘');
assert.equal(ask('知道了').handled,false);
items.push({id:'sub-release',title:'发布提醒',status:'delivered',deliveredAt:now-1000});
assert.equal(ask('知道了',false).handled,false);
items[0].status='deferred_dnd';assert.equal(ask('知道了').handled,false);
items[0].status='delivered';items[0].deliveredAt=now-180000;assert.equal(ask('知道了').handled,false);
items[0].deliveredAt=now-1000;
items.push({...items[0],id:'second',title:'喝水'});assert.match(ask('知道了').text,/多条/);assert.equal(calls.length,1);
assert.match(ask('确认提醒喝水').text,/已确认/);assert.equal(calls.at(-1),'second');
items.pop();assert.match(ask('知道了').text,/已确认/);assert.equal(calls.at(-1),'sub-release');
tools.scheduleReminder=()=>({ok:false,status:'permission_denied',message:'请开启通知权限'});
assert.match(ask('两分钟后提醒我喝水').text,/权限/);
console.log('PASS weekly Friday 20:00, scoped headset acknowledgement, stale/DND/speaker/no notification ignored, two items require title, denied schedule reports failure');
