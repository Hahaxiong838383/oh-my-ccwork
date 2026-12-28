import type { ConfigStore } from '../config-store.js';
import { assertFile } from './files.js';
import {
  ActivityError, thanksgiving, legacyStart, leaseMs, type Archive, type Channel, type Build,
  type Draft, type Command, type Query, type Report,
} from './protocol.js';

type Batch = {
  release_id: string; start_ms: number; end_ms: number|null;
  sns: string[]; all: boolean; generation: number;
};
type Target = Batch & {
  activity_id: string; status: 'live'|'paused'|'offline'|'revoked';
  // Disjoint, still assigned batches. Never search release history to select a device version.
  retained?: Batch[];
  paused_sns?: string[];
};

function batches(t: Target): Batch[] {
  const { activity_id, status, retained = [], paused_sns, ...current } = t;
  return [current,...retained];
}

function assigned(t: Target, sn: string): Batch|undefined {
  return t.all || t.sns.includes(sn) ? t : t.retained?.find(b => b.sns.includes(sn));
}

function scope(p: Policy, t: Target) {
  return t.all ? p.sns : batches(t).flatMap(b => b.sns);
}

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
    if (!row) return {channel,revision:0,build:null,sns:[],default_activity_id:null,targets:[]};
    const p = decode<Policy>(row);
    // Compatibility with single-batch policies paused before the snapshot field existed.
    for (const t of p.targets) {
      if (t.status === 'paused') t.paused_sns ??= this.hits(channel,t);
    }
    return p;
  }

  private hits(channel: Channel, t: Target) {
    const rows = this.db.prepare(`SELECT DISTINCT sn,release,generation FROM activity_grants
      WHERE channel=? AND activity=? AND stopped=0`).all(channel,t.activity_id);
    return rows.flatMap(row => {
      const sn = String(row.sn);
      const b = assigned(t,sn);
      return b && b.release_id === row.release && b.generation === row.generation ? [sn] : [];
    });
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
    const allowed = new Set(sns);
    const stop = this.db.prepare('UPDATE activity_grants SET stopped=1 WHERE channel=? AND sn=? AND stopped=0');
    for (const sn of p.sns) if (!allowed.has(sn) || changed) stop.run(p.channel,sn);
    // Removing a device also removes it from targeted rollouts, including the legacy switch scope.
    for (const t of p.targets) {
      t.sns = t.sns.filter(sn => allowed.has(sn));
      t.retained = (t.retained ?? []).map(b => ({...b,sns:b.sns.filter(sn => allowed.has(sn))}))
        .filter(b => b.sns.length);
      if (t.status === 'paused') t.paused_sns = (t.paused_sns ?? []).filter(sn => allowed.has(sn));
      else delete t.paused_sns;
    }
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
    const next: Target = {
      activity_id,release_id,start_ms,end_ms:cmd.end_ms,all:cmd.all,sns:cmd.sns,
      status:old?.status === 'paused' ? 'paused' : 'live',generation:p.revision+1,retained:[],
    };
    if (old && (old.status === 'live' || old.status === 'paused')
        && this.release(old.release_id).period_id === d.period_id) {
      this.partition(p,old,next,cmd.action === 'rollback');
      // Retiring faulty grants must not reset or widen the pause snapshot.
      if (old.status === 'paused') {
        const active = new Set(scope(p,next));
        next.paused_sns = (old.paused_sns ?? []).filter(sn => active.has(sn));
      }
    } else if (old) {
      this.stop(p.channel,activity_id);
    }
    p.targets = p.targets.filter(t => t !== old);
    p.targets.push(next);
    p.default_activity_id = activity_id;
    return d;
  }

  private partition(p: Policy, old: Target, next: Target, rollback: boolean) {
    // Publish replaces the specified version's scope. Rollback retires the faulty
    // version instead. Only devices still assigned now can stay in another batch.
    const replace = rollback ? old.release_id : next.release_id;
    const selected = new Set(next.all ? p.sns : next.sns);
    const retained: Batch[] = [];
    for (const b of batches(old)) {
      const unchanged = b.release_id === next.release_id && b.start_ms === next.start_ms && b.end_ms === next.end_ms;
      if (unchanged) next.generation = b.generation;
      if (b.release_id === replace) continue;
      // A split of all=true retains only the current registered remainder.
      const remaining = (b.all ? p.sns : b.sns).filter(sn => !selected.has(sn));
      if (!remaining.length) continue;
      if (unchanged) next.sns = [...next.sns,...remaining];
      else retained.push({...b,all:false,sns:remaining});
    }

    next.retained = retained;
    for (const sn of scope(p,old)) {
      const assignedNext = assigned(next,sn);
      if (!assignedNext) {
        this.stop(p.channel,old.activity_id,sn);
      } else if (assignedNext.generation <= p.revision && assigned(old,sn)?.release_id !== assignedNext.release_id) {
        // New entry always requires a fresh offer. Do not revive a grant from a
        // previous visit to a batch that still serves other devices.
        this.stop(p.channel,old.activity_id,sn,assignedNext.release_id);
      }
    }
    if (rollback) this.stop(p.channel,old.activity_id,null,old.release_id);
  }

  private stop(channel: Channel, activity: string, sn: string|null = null, release?: string) {
    const args = [channel,activity];
    let sql = 'UPDATE activity_grants SET stopped=1 WHERE channel=? AND activity=? AND stopped=0';
    if (sn) { sql += ' AND sn=?'; args.push(sn); }
    if (release) { sql += ' AND release=?'; args.push(release); }
    this.db.prepare(sql).run(...args);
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
        if (cmd.action === 'pause') t.paused_sns = this.hits(p.channel,t);
        else delete t.paused_sns;
        t.status = transition.to;
        if (t.status === 'offline' || t.status === 'revoked') this.stop(p.channel,t.activity_id);
        if (t.activity_id === thanksgiving && (cmd.action === 'revoke' || cmd.action === 'restore')) {
          const sns = scope(p,t);
          if (sns.length) legacyRevision = this.config.setThanksgivingEnabled(sns,cmd.action === 'restore');
        }
      }
      p.revision++;
      this.db.prepare('INSERT OR REPLACE INTO activity_policy VALUES(?,?)').run(p.channel,JSON.stringify(p));
      const target = p.targets.find(t => t.activity_id === release?.activity_id);
      const receipt = {
        activity_id:target?.activity_id,release_id:target?.release_id,
        scope:target ? scope(p,target) : p.sns,
        status:target?.status,paused_sns:target?.paused_sns,batches:target && batches(target),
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
    const batch = t && assigned(t,sn);
    return batch && (t.status === 'live' || (t.status === 'paused' && t.paused_sns?.includes(sn)))
      && (batch.end_ms === null || now < batch.end_ms) && compatible(q,this.release(q.running_release_id));
  }

  private manifest(d: Draft, t: Batch) {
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
      const batch = t && assigned(t,sn);
      const reply = (action: string, reason: string, release: ReturnType<ActivityStore['manifest']>|null = null,
        lease: number|null = null, keep = false) => {
        this.count(p?.channel ?? 'unknown',batch?.release_id ?? '',q.trigger+'.'+action+'.'+reason);
        if (p) this.db.prepare('INSERT OR REPLACE INTO activity_last_decision VALUES(?,?,?,?,?,?,?,?,?)')
          .run(p.channel,sn,now,p.revision,batch?.release_id ?? null,q.trigger,action,reason,keep ? 'keep' : 'stop');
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
      if (!batch) return reply('none','not_targeted');
      if (batch.end_ms !== null && batch.end_ms <= now) return reply('none','expired');
      const keep = !!this.canContinue(p,sn,q,now);
      if (target !== p.default_activity_id) return reply('none','default_changed',null,null,keep);
      const d = this.release(batch.release_id);
      if (!compatible(q,d)) {
        this.stop(p.channel,t.activity_id,sn);
        return reply('blocked','incompatible');
      }
      if (t.status === 'paused' && !t.paused_sns?.includes(sn)) return reply('none','paused');
      const lease = Math.min(now+leaseMs,batch.end_ms ?? Infinity);
      const manifest = this.manifest(d,batch);
      this.db.prepare(`INSERT INTO activity_grants(sn,channel,activity,release,generation,revision,starts,expires)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(sn,channel,release,revision) DO UPDATE SET expires=excluded.expires,stopped=0`)
        .run(sn,p.channel,t.activity_id,d.release_id,batch.generation,p.revision,batch.start_ms,lease);
      return reply('offer',now < batch.start_ms ? 'prefetch' : 'eligible',manifest,lease,keep);
    });
  }

  authorizeFile(sn: string, release: string, sha: string) {
    return this.transaction(() => {
      const p = this.group(sn);
      if (!p?.build) throw new ActivityError(403,'forbidden');
      const t = p.targets.find(item => assigned(item,sn)?.release_id === release);
      if (t?.status === 'revoked') throw new ActivityError(410,'revoked');
      const batch = t && assigned(t,sn);
      const now = this.clock();
      if (!t || !batch || t.status === 'offline' || t.activity_id !== p.default_activity_id
        || (t.status === 'paused' && !t.paused_sns?.includes(sn))
        || (batch.end_ms !== null && batch.end_ms <= now) || !this.db.prepare(`SELECT 1 FROM activity_grants
          WHERE channel=? AND sn=? AND release=? AND generation=? AND stopped=0 AND expires>?`)
          .get(p.channel,sn,release,batch.generation,now)) throw new ActivityError(403,'forbidden');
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
      // A delayed report belongs to the offer that created it, even after withdrawal or
      // reassignment. Never infer its channel from the device's current registration.
      const grants = this.db.prepare(`SELECT channel FROM activity_grants
        WHERE sn=? AND release=? AND revision=? AND (? IS NULL OR channel=?)`)
        .all(sn,r.release_id,r.revision,r.channel ?? null,r.channel ?? null);
      if (!grants.length) throw new ActivityError(403,'forbidden');
      if (grants.length !== 1) throw new ActivityError(403,'ambiguous_grant');
      const channel = String(grants[0].channel);
      this.db.prepare('INSERT INTO activity_reports(sn,event,channel,at,data) VALUES(?,?,?,?,?)')
        .run(sn,r.event_id,channel,this.clock(),data);
      this.count(channel,r.release_id,r.stage+'.'+r.result,r.duration_ms);
      return 'accepted';
    });
  }
}
