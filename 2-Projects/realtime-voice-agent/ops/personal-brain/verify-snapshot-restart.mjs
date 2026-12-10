// Start the released private server from scratch for each observation, sharing its SQLite files.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'personal-growth-restart-'));
const owner = 'snapshot-test';
const env = {...process.env, BRAIN_OWNER_ID: owner, BRAIN_DATA_DIR: dir,
  BRAIN_WORKER_KEY: randomBytes(32).toString('hex'), BRAIN_UPSTREAM_BASE_URL: 'https://fixture.invalid/v1',
  BRAIN_UPSTREAM_MODEL: 'fixture', BRAIN_UPSTREAM_API_KEY: 'fixture', PERSONAL_PROVIDERS_FILE: ''};
const bundle = pathToFileURL(resolve(process.argv[2])).href;
const bootstrap = `
  import {Server} from 'node:net';
  Date.now = () => Number(process.argv[1]);
  const listen = Server.prototype.listen;
  Server.prototype.listen = function () {
    return listen.call(this, 0, '127.0.0.1', async () => {
      const r = await fetch('http://127.0.0.1:'+this.address().port+'/health');
      const h = await r.json();
      process.exit(r.ok && h.service==='personal-brain' && h.ok ? 0 : 1);
    });
  };
  await import(process.argv[2]);`;
function boot(time) {
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module','-e',bootstrap,String(time),bundle],
    {env, timeout: 15_000, stdio: ['ignore','pipe','pipe']});
}
const first = Date.parse('2026-12-09T15:50:00Z');
let db;
try {
  boot(first);
  db = new DatabaseSync(join(dir,'profile.sqlite'));
  const read = db.prepare('SELECT day, template, created_at FROM trait_snapshot WHERE account_id=? ORDER BY day');
  const initial = read.all(owner);
  assert.equal(initial.length,1);
  assert.equal(initial[0].day, '2026-12-09');
  assert.equal(initial[0].created_at, first);
  boot(first + 1_000);
  assert.deepEqual(read.all(owner), initial, 'unchanged state retains the original sampling time across a process restart');
  db.prepare('INSERT OR REPLACE INTO trait_template(account_id,template,updated_at,source) VALUES(?,?,?,?)')
    .run(owner,'quiet',first + 2_000,'voice');
  boot(first + 3_000);
  const changed = read.all(owner);
  assert.equal(changed.length,1);
  assert.equal(changed[0].template,'quiet');
  assert.equal(changed[0].created_at,first + 3_000);
  boot(first + 4_000);
  assert.deepEqual(read.all(owner),changed);
  const midnight = Date.parse('2026-12-09T16:00:00Z');
  boot(midnight);
  const days = read.all(owner);
  assert.equal(days.length,2);
  assert.deepEqual(days[0],changed[0]);
  assert.equal(days[1].day,'2026-12-10');
  assert.equal(days[1].created_at,midnight);
  console.log('PASS unchanged restarts, changed style, subsequent restart and Beijing midnight across five Brain processes');
} finally {
  db?.close();
  rmSync(dir,{recursive:true,force:true});
}
