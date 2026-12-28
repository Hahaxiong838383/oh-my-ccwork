import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { legacyStart, thanksgiving, resolveRequest, reportRequest, leaseMs } from '../src/activities/protocol.js';
import { zipJson } from './activity-zip-fixture.js';

export const build = { package_name:'example.g2', version_code:582, version_name:'example-beta', build_track:'beta' };
export const now = 1800000000000;
export const click = resolveRequest.parse({
  schema_version:1, request_id:'q1', product_model:'G2', trigger:'click', activity_id:thanksgiving,
  ...build, host_api:1, capabilities:['timeline_v1','pair_v1'], known_revision:0, current_release_id:null,
});
export const report = reportRequest.parse({
  schema_version:1, event_id:'e1', revision:2, release_id:'A', stage:'download',
  result:'ok', reason:'resumed', duration_ms:1560,
});

// 合成协议夹具，不包含原活动素材或真实用户档案。
export function sample(release_id: string, pair = false, period = 'p1') {
  const base = pair ? { activity_id:'pair', period_id:period } : { activity_id:thanksgiving, period_id:'legacy-20261126' };
  const entry = { ...base, entries:[{ tank_id:'default', label:'进入'+release_id, hotspot:[pair ? 0.5 : release_id === 'A' ? 0.1 : 0.3,0.2,0.3,0.4] }] };
  const content = pair ? { ...base, primitive:'pair_v1', nodes:[
    {id:'pair',pairs:[['甲','A'],['乙','B']],on_match:'ok',on_miss:'retry'},
    {id:'retry',text:'重选',next:'pair'}, {id:'ok',text:'成功'},
  ] } : { ...base, primitive:'timeline_v1', nodes:[
    ...(release_id === 'A2' ? ['second','first'] : ['first','second']).map((id,i,order) =>
      ({id,text:id === 'first' ? '收集' : '制作',duration_ms:100,next:order[i+1] ?? 'end'})),
    {id:'end',text:'结束',reward_id:'local1'},
  ] };
  function file(name: string, root: unknown) {
    const zip = zipJson(name,root);
    const sha256 = createHash('sha256').update(zip).digest('hex');
    const url = '/v1/device/activities/files/'+release_id+'/'+sha256+'.zip';
    return { zip, meta:{ url, sha256, bytes:zip.length, unpacked_bytes:Buffer.byteLength(JSON.stringify(root)) } };
  }
  const a = file('entry.json',entry);
  const b = file('activity.json',content);
  const release = {
    ...base, release_id, host_api_min:1, host_api_max:1, requires:[content.primitive],
    save_schema:1, readable_save_schemas:[1],
  };
  return {
    draft:{ ...release, entry_sha256:a.meta.sha256, content_sha256:b.meta.sha256, reason:'synthetic' },
    entry:a.zip, content:b.zip,
    offer:{
      schema_version:1, request_id:'q1', channel:'beta', revision:2, server_time_ms:now, action:'offer',
      reason:'eligible', lease_until_ms:now+leaseMs, running_action:'stop',
      release:{ ...release, reward_scope:'local', start_ms:pair ? 0 : legacyStart, end_ms:null, entry:a.meta, content:b.meta },
    },
  };
}

// Replay in a fresh channel with A, A2 and B uploaded. All SNs are synthetic.
const [first,second,third] = [1,2,3].map(n => 'BJP0032601010000000'+n);
export const splitCommands = [
  {action:'register',build,sns:[first,second,third]},
  {action:'publish',release_id:'A',all:false,sns:[first,second]},
  {action:'publish',release_id:'A2',all:false,sns:[first]},
  {action:'publish',release_id:'A',all:false,sns:[second]},
  {action:'rollback',release_id:'A',all:false,sns:[first]},
  {action:'publish',release_id:'B',all:false,sns:[first]},
  {action:'offline',activity_id:'pair'},
].map((cmd,i) => ({...cmd,operation_id:'split'+i,expected_revision:i,channel:'beta',reason:'synthetic'}));

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = mkdtempSync(join(tmpdir(),'g2-synthetic-'));
  const json = (name: string, value: unknown) => writeFileSync(join(dir,name+'.json'),JSON.stringify(value,null,2)+'\n');
  for (const name of ['A','A2','B']) {
    const s = sample(name,name === 'B');
    writeFileSync(join(dir,name+'-entry.zip'),s.entry);
    writeFileSync(join(dir,name+'-content.zip'),s.content);
    json(name+'-draft',s.draft);
  }
  json('click',click);
  const offer = sample('A').offer;
  json('offer',offer);
  json('ready',{...click,trigger:'ready',request_id:'q2',known_revision:2});
  // Same release and revision after a channel transfer. Queue the original offer fields
  // with each event and retain the old shape only for legacy replay.
  json('report-legacy',report);
  json('report',reportRequest.parse({...report,channel:offer.channel}));
  json('report-stable',reportRequest.parse({...report,event_id:'e2',channel:'stable'}));
  json('split',splitCommands);
  json('rollout',[
    {action:'register',build,sns:[first,second,third]},
    {action:'publish',release_id:'A',all:false,sns:[first,second]},
    {action:'publish',release_id:'A2',all:false,sns:[first]},
    {action:'pause',activity_id:thanksgiving},
    {action:'rollback',release_id:'A',all:true,sns:[]},
    {action:'resume',activity_id:thanksgiving},
  ].map((cmd,i) => ({...cmd,operation_id:'demo'+i,expected_revision:i,channel:'beta',reason:'synthetic'})));
  console.log(dir);
}
