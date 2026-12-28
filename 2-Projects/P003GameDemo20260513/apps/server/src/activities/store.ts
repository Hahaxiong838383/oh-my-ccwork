import type { ConfigStore } from '../config-store.js';
import { assertFile } from './files.js';
import {
  ActivityError, thanksgiving, legacyStart, leaseMs, type Archive, type Channel, type Build,
  type Draft, type Command, type Query, type Report,
} from './protocol.js';

type Target = {
  activity_id: string; release_id: string; status: 'live'|'paused'|'offline'|'revoked';
  start_ms: number; end_ms: number|null; sns: string[]; all: boolean; generation: number;
};
type Policy = {
  channel: Channel; revision: number; build: Build|null; sns: string[];
  default_activity_id: string|null; targets: Target[];
};
const equalBuild = (a: Build, b: Build) => a.package_name === b.package_name
  && a.version_code === b.version_code && a.version_name === b.version_name && a.build_track === b.build_track;
const compatible = (q: Query, d: Draft) => q.host_api >= d.host_api_min && q.host_api <= d.host_api_max
  && d.requires.every(cap => q.capabilities.includes(cap));
const conflict = (code: string): never => { throw new ActivityError(409,code); };
const missing = (): never => { throw new ActivityError(404,'not_found'); };
const decode = <T>(row: unknown): T => JSON.parse((row as {data:string}).data);

// A single config.db transaction covers legacy snapshots, policy, grants and audit.
// No filesystem writes, network or async callbacks while holding the write lock.
export class ActivityStore {
  private readonly db;
  constructor(private config: ConfigStore, readonly dir: string, private clock = Date.now) {
    this.db = config.activityDatabase();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS activity_archives(sha TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS activity_releases(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS activity_policy(channel TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS activity_history(
        channel TEXT, release TEXT, activity TEXT, period TEXT, schema_id INTEGER,
        PRIMARY KEY(channel,release));
      CREATE TABLE IF NOT EXISTS activity_audit(
        seq INTEGER PRIMARY KEY, at INTEGER, actor TEXT, channel TEXT, action TEXT,
        operation_id TEXT UNIQUE, data TEXT, receipt TEXT);
      CREATE TABLE IF NOT EXISTS activity_grants(
        sn TEXT, channel TEXT, activity TEXT, release TEXT, generation INTEGER, revision INTEGER,
        starts INTEGER, expires INTEGER, stopped INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(sn,channel,release,revision));
      CREATE INDEX IF NOT EXISTS activity_by_target ON activity_grants(channel,activity,stopped);
      CREATE TABLE IF NOT EXISTS activity_reports(
        sn TEXT, event TEXT, channel TEXT, at INTEGER, data TEXT, duplicates INTEGER DEFAULT 0,
        PRIMARY KEY(sn,event));
      CREATE TABLE IF NOT EXISTS activity_conflicts(
        sn TEXT, event TEXT, at INTEGER, data TEXT, PRIMARY KEY(sn,event,data));
      CREATE TABLE IF NOT EXISTS activity_last_decision(
        channel TEXT, sn TEXT, at INTEGER, revision INTEGER, release TEXT,
        trigger_name TEXT, action TEXT, reason TEXT, running TEXT, PRIMARY KEY(channel,sn));
      CREATE INDEX IF NOT EXISTS activity_recent_reports ON activity_reports(channel,at);
      CREATE TABLE IF NOT EXISTS activity_stats(
        channel TEXT, release TEXT, metric TEXT, count INTEGER, duration_ms INTEGER,
        PRIMARY KEY(channel,release,metric));
    `);
  }

  private transaction<T>(fn: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private policy(channel: Channel): Policy {
    const row = this.db.prepare('SELECT data FROM activity_policy WHERE channel=?').get(channel);
    return row ? decode<Policy>(row) :
      {channel,revision:0,build:null,sns:[],default_activity_id:null,targets:[]};
  }

  private group(sn: string) {
    const beta = this.policy('beta');
    if (beta.sns.includes(sn)) return beta;
    const stable = this.policy('stable');
    return stable.sns.includes(sn) ? stable : null;
  }

  private release(id: string) {
    return decode<Draft>(this.db.prepare('SELECT data FROM activity_releases WHERE id=?').get(id) ?? missing());
  }

  private file(sha: string) {
    return decode<Archive>(this.db.prepare('SELECT data FROM activity_archives WHERE sha=?').get(sha) ?? missing());
  }

  private audit(actor: string, action: string, payload: unknown, channel: Channel|null = null,
    op: string|null = null, receipt: unknown = null) {
    this.db.prepare(`INSERT INTO activity_audit(at,actor,channel,action,operation_id,data,receipt)
      VALUES(?,?,?,?,?,?,?)`).run(this.clock(),actor,channel,action,op,JSON.stringify(payload),JSON.stringify(receipt));
  }

  saveFile(actor: string, file: Archive) {
    return this.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO activity_archives VALUES(?,?)').run(file.sha256,JSON.stringify(file));
      this.audit(actor,'upload',file);
      return file;
    });
  }

  create(actor: string, d: Draft) {
    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM activity_releases WHERE id=?').get(d.release_id)) conflict('immutable_release');
      for (const kind of ['entry','content'] as const) {
        const f = this.file(d[kind === 'entry' ? 'entry_sha256' : 'content_sha256']);
        if (f.kind !== kind || f.activity_id !== d.activity_id || f.period_id !== d.period_id
          || (f.release_id && f.release_id !== d.release_id)
          || (kind === 'content' && !d.requires.some(v => v === f.primitive))) conflict('manifest_mismatch');
        assertFile(this.dir,f);
      }
      this.db.prepare('INSERT INTO activity_releases VALUES(?,?)').run(d.release_id,JSON.stringify(d));
      this.audit(actor,'draft',d);
      return d;
    });
  }

  state(channel: Channel) {
    const audit = this.db.prepare(`SELECT at,actor,action,data,receipt FROM activity_audit
      WHERE channel=? OR channel IS NULL ORDER BY seq DESC LIMIT 50`).all(channel);
    return {
      ...this.policy(channel),
      releases:this.db.prepare('SELECT data FROM activity_releases ORDER BY rowid DESC').all().map(decode<Draft>),
      audit:audit.map(r => ({...r,data:decode(r),receipt:JSON.parse(String(r.receipt))})),
      decisions:this.db.prepare(`SELECT substr(sn,-4) AS sn_suffix,at,revision,release,trigger_name,action,reason,running
        FROM activity_last_decision WHERE channel=? ORDER BY at DESC LIMIT 50`).all(channel),
      reports:this.db.prepare(`SELECT substr(sn,-4) AS sn_suffix,at,data,duplicates FROM activity_reports
        WHERE channel=? ORDER BY at DESC LIMIT 50`).all(channel).map(row => ({...row,data:decode<Report>(row)})),
      stats:this.db.prepare('SELECT * FROM activity_stats WHERE channel=?').all(channel),
    };
  }

  private register(p: Policy, build: Build, sns: string[]) {
    const other = this.policy(p.channel === 'beta' ? 'stable' : 'beta');
    if (!sns.length || sns.some(sn => other.sns.includes(sn)) || (other.build && equalBuild(other.build,build))) {
      conflict('ambiguous_group');
    }
    if (p.targets.some(t => t.status === 'revoked' && t.activity_id === thanksgiving)) conflict('legacy_revoked');
    // Do not carry a live rollout over to a replacement build without a new publish.
    const changed = p.build && !equalBuild(build,p.build);
    if (changed) {
      for (const t of p.targets) if (t.status === 'live' || t.status === 'paused') t.status = 'offline';
      p.default_activity_id = null;
    }
    const stop = this.db.prepare('UPDATE activity_grants SET stopped=1 WHERE channel=? AND sn=? AND stopped=0');
    for (const sn of p.sns) if (!sns.includes(sn) || changed) stop.run(p.channel,sn);
    // Removing a device also removes it from targeted rollouts, including the legacy switch scope.
    for (const t of p.targets) t.sns = t.sns.filter(sn => sns.includes(sn));
    p.build = build;
    p.sns = sns;
  }

  private publish(p: Policy, cmd: Extract<Command,{release_id:string}>) {
    const d = this.release(cmd.release_id);
    const {activity_id,release_id} = d;
    const old = p.targets.find(t => t.activity_id === activity_id);
    if (!p.build || (cmd.all ? cmd.sns.length > 0 : !cmd.sns.length)
      || cmd.sns.some(sn => !p.sns.includes(sn))) conflict('invalid_scope');
    if (old?.status === 'revoked') conflict('revoked');
    if (old?.status === 'paused' && cmd.action !== 'rollback') conflict('paused');
    const start_ms = cmd.start_ms ?? (activity_id === thanksgiving ? legacyStart : 0);
    if ((activity_id === thanksgiving && start_ms !== legacyStart)
      || (cmd.end_ms !== null && cmd.end_ms <= Math.max(this.clock(),start_ms))) conflict('invalid_window');
    const history = this.db.prepare(`SELECT release,schema_id FROM activity_history
      WHERE channel=? AND activity=? AND period=?`).all(p.channel,activity_id,d.period_id);
    if (cmd.action === 'rollback' && (!old || this.release(old.release_id).period_id !== d.period_id
      || !history.some(r => r.release === release_id) || old.release_id === release_id)) conflict('invalid_rollback');
    if (history.some(r => !d.readable_save_schemas.includes(Number(r.schema_id)))) conflict('incompatible_save');
    assertFile(this.dir,this.file(d.entry_sha256));
    assertFile(this.dir,this.file(d.content_sha256));
    this.db.prepare('INSERT OR IGNORE INTO activity_history VALUES(?,?,?,?,?)')
      .run(p.channel,release_id,activity_id,d.period_id,d.save_schema);
    const returning = history.some(r => r.release === release_id) && old?.release_id !== release_id;
    if (returning || (old && this.release(old.release_id).period_id !== d.period_id)) {
      this.stop(p.channel,activity_id);
    } else if (old) {
      // Normal updates preserve running sessions only within the new scope.
      const eligible = cmd.all ? p.sns : cmd.sns;
      for (const sn of p.sns) if (!eligible.includes(sn)) this.stop(p.channel,activity_id,sn);
    }
    p.targets = p.targets.filter(t => t !== old);
    p.targets.push({activity_id,release_id,start_ms,end_ms:cmd.end_ms,all:cmd.all,
      sns:cmd.sns,status:'live',generation:p.revision+1});
    p.default_activity_id = activity_id;
    return d;
  }

  private stop(channel: Channel, activity: string, sn: string|null = null) {
    const sql = 'UPDATE activity_grants SET stopped=1 WHERE channel=? AND activity=? AND stopped=0';
    if (sn) this.db.prepare(sql+' AND sn=?').run(channel,activity,sn);
    else this.db.prepare(sql).run(channel,activity);
  }

  command(actor: string, cmd: Command) {
    return this.transaction(() => {
      const prev = this.db.prepare('SELECT actor,data,receipt FROM activity_audit WHERE operation_id=?').get(cmd.operation_id);
      if (prev) {
        if (prev.actor !== actor || prev.data !== JSON.stringify(cmd)) conflict('operation_conflict');
        return JSON.parse(String(prev.receipt));
      }
      const p = this.policy(cmd.channel);
      if (p.revision !== cmd.expected_revision) conflict('revision_conflict');
      let release: Draft|undefined;
      let legacyRevision: number|undefined;
      if (cmd.action === 'register') {
        this.register(p,cmd.build,cmd.sns);
      } else if ('release_id' in cmd) {
        release = this.publish(p,cmd);
      } else {
        const t = p.targets.find(item => item.activity_id === cmd.activity_id) ?? missing();
        release = this.release(t.release_id);
        const transitions = {
          pause:{from:['live'],to:'paused'}, resume:{from:['paused'],to:'live'},
          offline:{from:['live','paused'],to:'offline'}, revoke:{from:['live','paused','offline'],to:'revoked'},
          restore:{from:['revoked'],to:'offline'},
        } as const;
        const transition = transitions[cmd.action];
        if (!transition.from.some(s => s === t.status)) conflict('invalid_transition');
        t.status = transition.to;
        if (t.status === 'offline' || t.status === 'revoked') this.stop(p.channel,t.activity_id);
        if (t.activity_id === thanksgiving && (cmd.action === 'revoke' || cmd.action === 'restore')) {
          const scope = t.all ? p.sns : t.sns;
          if (scope.length) legacyRevision = this.config.setThanksgivingEnabled(scope,cmd.action === 'restore');
        }
      }
      p.revision++;
      this.db.prepare('INSERT OR REPLACE INTO activity_policy VALUES(?,?)').run(p.channel,JSON.stringify(p));
      const target = p.targets.find(t => t.activity_id === release?.activity_id);
      const receipt = {
        activity_id:target?.activity_id,release_id:target?.release_id,
        scope:target && !target.all ? target.sns : p.sns,
        channel:p.channel,revision:p.revision,legacy_revision:legacyRevision,
        entry_sha256:release?.entry_sha256,content_sha256:release?.content_sha256,
      };
      this.audit(actor,cmd.action,cmd,p.channel,cmd.operation_id,receipt);
      return receipt;
    });
  }

  private count(channel: string, release: string, metric: string, elapsed = 0) {
    this.db.prepare(`INSERT INTO activity_stats VALUES(?,?,?,1,?)
      ON CONFLICT(channel,release,metric) DO UPDATE SET count=count+1,duration_ms=duration_ms+excluded.duration_ms`)
      .run(channel,release,metric,elapsed);
  }

  private canContinue(p: Policy, sn: string, q: Query, now: number) {
    if (!q.running_release_id) return false;
    const grant = this.db.prepare(`SELECT activity FROM activity_grants
      WHERE channel=? AND sn=? AND release=? AND stopped=0 AND starts<=? AND expires>? LIMIT 1`)
      .get(p.channel,sn,q.running_release_id,now,now);
    const t = grant && p.targets.find(item => item.activity_id === grant.activity);
    return t && (t.status === 'live' || t.status === 'paused') && (t.end_ms === null || now < t.end_ms)
      && compatible(q,this.release(q.running_release_id));
  }

  private manifest(d: Draft, t: Target) {
    const file = (sha: string) => {
      const stored = this.file(sha);
      assertFile(this.dir,stored);
      const {sha256,bytes,unpacked_bytes} = stored;
      return {sha256,bytes,unpacked_bytes,url:'/v1/device/activities/files/'+d.release_id+'/'+sha+'.zip'};
    };
    const { entry_sha256,content_sha256,reason,...meta } = d;
    return {
      ...meta,start_ms:t.start_ms,end_ms:t.end_ms,reward_scope:'local',
      entry:file(entry_sha256), content:file(content_sha256),
    };
  }

  resolve(sn: string, q: Query) {
    return this.transaction(() => {
      const now = this.clock();
      const p = this.group(sn);
      const target = q.activity_id ?? p?.default_activity_id;
      const t = p?.targets.find(item => item.activity_id === target);
      const reply = (action: string, reason: string, release: ReturnType<ActivityStore['manifest']>|null = null,
        lease: number|null = null, keep = false) => {
        this.count(p?.channel ?? 'unknown',t?.release_id ?? '',q.trigger+'.'+action+'.'+reason);
        if (p) this.db.prepare('INSERT OR REPLACE INTO activity_last_decision VALUES(?,?,?,?,?,?,?,?,?)')
          .run(p.channel,sn,now,p.revision,t?.release_id ?? null,q.trigger,action,reason,keep ? 'keep' : 'stop');
        return {
          schema_version:1, request_id:q.request_id, server_time_ms:now, channel:p?.channel ?? null,
          revision:p?.revision ?? 0, action,reason,lease_until_ms:lease, running_action:keep ? 'keep' : 'stop', release,
        };
      };
      if (!p?.build) return reply('blocked','unregistered');
      if (q.known_revision > p.revision) conflict('revision_ahead');
      if (q.product_model !== 'G2' || !equalBuild(p.build,q)) {
        this.db.prepare('UPDATE activity_grants SET stopped=1 WHERE channel=? AND sn=? AND stopped=0').run(p.channel,sn);
        return reply('blocked',q.product_model !== 'G2' ? 'model_mismatch' : 'build_mismatch');
      }
      if (t?.status === 'revoked') return reply('revoked','withdrawn');
      if (!t || t.status === 'offline') return reply('none','offline');
      if (t.end_ms !== null && t.end_ms <= now) return reply('none','expired');
      const keep = !!this.canContinue(p,sn,q,now);
      if (target !== p.default_activity_id) return reply('none','default_changed',null,null,keep);
      if (!t.all && !t.sns.includes(sn)) return reply('none','not_targeted');
      const d = this.release(t.release_id);
      if (!compatible(q,d)) {
        this.stop(p.channel,t.activity_id,sn);
        return reply('blocked','incompatible');
      }
      if (t.status === 'paused' && !this.db.prepare(`SELECT 1 FROM activity_grants
        WHERE sn=? AND channel=? AND release=? AND generation=? AND stopped=0`).get(sn,p.channel,d.release_id,t.generation)) {
        return reply('none','paused');
      }
      const lease = Math.min(now+leaseMs,t.end_ms ?? Infinity);
      const manifest = this.manifest(d,t);
      this.db.prepare(`INSERT INTO activity_grants(sn,channel,activity,release,generation,revision,starts,expires)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(sn,channel,release,revision) DO UPDATE SET expires=excluded.expires,stopped=0`)
        .run(sn,p.channel,t.activity_id,d.release_id,t.generation,p.revision,t.start_ms,lease);
      return reply('offer',now < t.start_ms ? 'prefetch' : 'eligible',manifest,lease,keep);
    });
  }

  authorizeFile(sn: string, release: string, sha: string) {
    return this.transaction(() => {
      const p = this.group(sn);
      if (!p?.build) throw new ActivityError(403,'forbidden');
      const t = p.targets.find(item => item.release_id === release);
      if (t?.status === 'revoked') throw new ActivityError(410,'revoked');
      const now = this.clock();
      if (!t || t.status === 'offline' || t.activity_id !== p.default_activity_id || (t.end_ms !== null && t.end_ms <= now)
        || (!t.all && !t.sns.includes(sn)) || !this.db.prepare(`SELECT 1 FROM activity_grants
          WHERE channel=? AND sn=? AND release=? AND generation=? AND stopped=0 AND expires>?`)
          .get(p.channel,sn,release,t.generation,now)) throw new ActivityError(403,'forbidden');
      const d = this.release(release);
      if (sha !== d.entry_sha256 && sha !== d.content_sha256) missing();
      this.count(p.channel,release,'file.authorized');
      return this.file(sha);
    });
  }

  report(sn: string, r: Report) {
    return this.transaction(() => {
      const data = JSON.stringify(r);
      const prev = this.db.prepare('SELECT data,channel FROM activity_reports WHERE sn=? AND event=?').get(sn,r.event_id);
      if (prev) {
        const original = decode<Report>(prev);
        if (prev.data !== data) {
          // Return the conflict after COMMIT, otherwise its quarantine record would be rolled back.
          this.db.prepare('INSERT OR IGNORE INTO activity_conflicts VALUES(?,?,?,?)').run(sn,r.event_id,this.clock(),data);
          this.count(String(prev.channel),original.release_id,'report.conflict');
          return 'conflict';
        }
        this.db.prepare('UPDATE activity_reports SET duplicates=duplicates+1 WHERE sn=? AND event=?').run(sn,r.event_id);
        this.count(String(prev.channel),original.release_id,'report.duplicate');
        return 'duplicated';
      }
      const grant = this.db.prepare(`SELECT channel FROM activity_grants WHERE sn=? AND release=? AND revision=?`)
        .all(sn,r.release_id,r.revision);
      if (grant.length !== 1) throw new ActivityError(403,'forbidden');
      const channel = String(grant[0].channel);
      this.db.prepare('INSERT INTO activity_reports(sn,event,channel,at,data) VALUES(?,?,?,?,?)')
        .run(sn,r.event_id,channel,this.clock(),data);
      this.count(channel,r.release_id,r.stage+'.'+r.result,r.duration_ms);
      return 'accepted';
    });
  }
}
