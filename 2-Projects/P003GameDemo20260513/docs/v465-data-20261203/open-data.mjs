// Run on aliyun-hk with node --env-file=/opt/p003/server/.env.local.
// No token leaves this process. prepare grants only current verified identities;
// apply-env atomically edits only named R1 settings; enable uses the admin API.
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,writeFileSync,copyFileSync,renameSync,existsSync,mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const mode=process.argv[2]??'inspect';
const root='/opt/p003/server',backup='/opt/p003/_backup/v465-data-20261203';
const db=name=>new DatabaseSync(`${root}/data/${name}.db`,{readOnly:true});
const devices=db('devices'),ark=db('ark'),accounts=db('accounts'),config=db('config');
const eligible=devices.prepare("SELECT d.sn,d.public_id,d.account_id,d.parent_account_id,d.binding_version,e.epoch FROM device_registry d JOIN ark_device_epoch e ON e.sn=d.sn WHERE d.status='active' AND d.parent_account_id IS NOT NULL AND d.parent_account_id<>'' ORDER BY d.sn").all();
assert(eligible.length>0&&eligible.length<=50);
for(const d of eligible){assert.equal(accounts.prepare('SELECT role FROM account WHERE id=?').get(d.account_id)?.role,'device');assert.equal(accounts.prepare('SELECT role FROM account WHERE id=?').get(d.parent_account_id)?.role,'parent');assert.equal(devices.prepare('SELECT COUNT(*) n FROM device_registry WHERE account_id=?').get(d.account_id).n,1);}
const legacyOld=JSON.parse(process.env.ARK_RECORDS_LEGACY_SCOPE_JSON||'null');
const oldScopes=Array.isArray(legacyOld)?legacyOld:[legacyOld];assert(oldScopes.every(x=>x?.sn));
const originalConfig=config.prepare("SELECT scope,key,value_json FROM device_config WHERE key LIKE 'ark_records.%' ORDER BY scope,key").all();
const rawEnv=readFileSync(`${root}/.env.local`,'utf8');
const envSha=createHash('sha256').update(rawEnv).digest('hex');
const serial=x=>JSON.stringify(x,null,2)+'\n';
let token;
async function req(path,method='GET',body){if(!token){const r=await fetch('http://127.0.0.1:3001/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:process.env.STUDIO_USER,password:process.env.STUDIO_PASS})});const a=await r.json();assert(r.ok&&a.role==='admin');token=a.token;}
 const r=await fetch('http://127.0.0.1:3001'+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});const d=await r.json();assert(r.ok,`${method} ${path}: ${r.status} ${d.error??''}`);return d;}
const settings=await req('/v1/device/ark/admin/settings');
if(mode==='inspect'){console.log(serial({eligible:eligible.map(x=>({suffix:x.sn.slice(-8),binding_version:x.binding_version})),settings:{enabled:settings.enabled,revision:settings.revision,count:settings.subjects.length},originalConfig,oldScopeCount:oldScopes.length,env_sha256:envSha}));}
else if(mode==='prepare'){
 assert(!existsSync(backup+'/prepared.json'),'already prepared');mkdirSync(backup,{recursive:true,mode:0o700});copyFileSync(root+'/.env.local',backup+'/env.before');
 writeFileSync(backup+'/before.json',serial({eligible,settings,originalConfig,oldScopes,env_sha256:envSha}),{mode:0o600});
 const results=[];for(const d of eligible){const old=ark.prepare('SELECT * FROM ark_grant WHERE sn=?').get(d.sn);if(old){assert.equal(old.account_id,d.account_id);assert.equal(old.epoch,d.epoch);continue;}
  const latest=await req('/v1/device/ark/admin/settings');await req(`/v1/device/ark/admin/devices/${d.sn}/authorize`,'PUT',{expected_revision:latest.revision});results.push(d.sn);}
 const scopes=eligible.map(d=>{const g=ark.prepare('SELECT * FROM ark_grant WHERE sn=?').get(d.sn);assert(g);const old=oldScopes.find(x=>x.sn===d.sn);const identity={...d,grant_id:g.grant_id};if(old){for(const [k,v]of Object.entries(identity))assert.equal(old[k],v,`old scope changed ${k}`);return old;}return {...identity,save_ids:'*'};});
 assert(oldScopes.every(s=>scopes.some(x=>x.sn===s.sn)),'would drop existing scope');
 writeFileSync(backup+'/prepared.json',serial({eligible,scopes,new_grants:results,env_sha256:envSha}),{mode:0o600});console.log(serial({prepared:true,eligible:eligible.length,new_grants:results.length,preserved_scopes:oldScopes.length}));
}else if(mode==='apply-env'){
 const p=JSON.parse(readFileSync(backup+'/prepared.json'));assert.equal(envSha,p.env_sha256,'env changed concurrently');
 assert.equal(JSON.stringify(eligible),JSON.stringify(p.eligible),'identity changed');
 const changes={ARK_RECORDS_SN_ALLOW:p.eligible.map(x=>x.sn).join(','),ARK_RECORDS_LEGACY_SCOPE_JSON:JSON.stringify(p.scopes),ARK_RECORDS_GLOBAL_UPLOAD_PER_MINUTE:'300',ARK_RECORDS_GLOBAL_UPLOAD_PER_HOUR:'6000',ARK_RECORDS_GLOBAL_RECORDS:'500000',ARK_RECORDS_GLOBAL_PAYLOAD_BYTES:String(50*33554432)};
 let text=rawEnv;for(const[k,v]of Object.entries(changes)){const re=new RegExp('^'+k+'=.*$','gm');assert(!v.includes("'"));const line=k+"='"+v+"'";if(re.test(text))text=text.replace(re,()=>line);else text+='\n'+line+'\n';}
 writeFileSync(root+'/.env.local.v465-next',text,{mode:0o600});assert.equal(createHash('sha256').update(readFileSync(root+'/.env.local')).digest('hex'),envSha);renameSync(root+'/.env.local.v465-next',root+'/.env.local');console.log(serial({env_updated:Object.keys(changes),scope_count:p.scopes.length}));
}else if(mode==='enable'){
 const p=JSON.parse(readFileSync(backup+'/prepared.json'));assert.equal(JSON.stringify(eligible),JSON.stringify(p.eligible),'identity changed');assert.equal(JSON.parse(process.env.ARK_RECORDS_LEGACY_SCOPE_JSON).length,p.scopes.length);
 const results=[];for(const d of eligible){await req(`/api/admin/device-config/sn/${d.sn}`,'PUT',{key:'ark_records.enabled',value:true});results.push(d.sn.slice(-8));}writeFileSync(backup+'/enabled.json',serial({at:new Date().toISOString(),devices:results}),{mode:0o600});console.log(serial({enabled:results}));
}else throw Error('unknown mode');
for(const d of [devices,ark,accounts,config])d.close();
