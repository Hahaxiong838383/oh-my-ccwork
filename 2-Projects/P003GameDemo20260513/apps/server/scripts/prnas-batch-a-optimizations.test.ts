import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SignJWT } from 'jose';

const dir = mkdtempSync(join(tmpdir(), 'prnas-batch-a-'));
const envBackup = {
  DEVICES_DB_PATH: process.env.DEVICES_DB_PATH,
  ARK_DB_PATH: process.env.ARK_DB_PATH,
  CONFIG_DB_PATH: process.env.CONFIG_DB_PATH,
  ACCOUNTS_DB_PATH: process.env.ACCOUNTS_DB_PATH,
  ARK_RECORDS_SN_ALLOW: process.env.ARK_RECORDS_SN_ALLOW,
  AUTH_JWT_SECRET: process.env.AUTH_JWT_SECRET,
};

try {
  const devicesPath = join(dir, 'devices.db');
  const arkPath = join(dir, 'ark.db');
  const configPath = join(dir, 'config.db');
  const accountsPath = join(dir, 'accounts.db');
  process.env.DEVICES_DB_PATH = devicesPath;
  process.env.ARK_DB_PATH = arkPath;
  process.env.CONFIG_DB_PATH = configPath;
  process.env.ACCOUNTS_DB_PATH = accountsPath;
  process.env.AUTH_JWT_SECRET = 'batch-a-test-jwt-secret-0123456789abcdef';

  const { deviceRegistryStore } = await import('../src/device-registry-store.js');
  const { arkCeiling, isArkCandidate } = await import('../src/ark/service.js');
  const { recordsAllowed } = await import('../src/ark/records-service.js');
  const { dashboardArk } = await import('../src/ark/dashboard.js');
  const { createArkRoutes } = await import('../src/ark/routes.js');
  const { arkFactsRoute } = await import('../src/ark/proxy.js');
  const { AnalyticsDeviceReader, AnalyticsDependencyUnavailable } = await import('../src/analytics/device-context.js');
  const { AnalyticsStore, AnalyticsStorageUnavailable, cstDay, DAY_MS } = await import('../src/analytics/store.js');
  const { ANALYTICS_JOURNAL_SIZE_LIMIT_BYTES } = await import('../src/analytics/sqlite-policy.mjs');
  const { createAnalyticsApp } = await import('../src/analytics/index.js');
  const { validateAnalyticsBatch } = await import('../src/analytics/contracts.js');
  const { settleAnalyticsBatch } = await import('../src/analytics/ingest.js');
  const { rollupDirtyDaysWithStatus, pruneAnalyticsCycle } = await import('../src/analytics/rollup.js');

  // 1. DeviceRegistryStore point-lookup & active-SN list: 0ms revocation, zero device_session_log scan
  const sn1 = 'BJP00300000000000001';
  const sn2 = 'BJP00300000000000002';
  process.env.ARK_RECORDS_SN_ALLOW = sn1;
  deviceRegistryStore.add(sn1, 'dev-1');
  deviceRegistryStore.add(sn2, 'dev-2');
  for (let i = 0; i < 20; i++) {
    deviceRegistryStore.logSession({ sn: sn1, room: 'r', session_id: 's' + i, trace_id: 't' + i, status: 'ok', ttl_s: 60, ms: 5 });
  }
  assert.deepEqual(
    arkCeiling(),
    deviceRegistryStore.list().filter((d) => d.status === 'active').map((d) => d.sn),
    'listActiveSns must preserve exact ordering and membership of active devices',
  );
  assert.equal(isArkCandidate(sn1), true);
  assert.equal(isArkCandidate(sn2), true);

  const regDb = (deviceRegistryStore as unknown as { db: DatabaseSync }).db;
  const origRegPrepare = regDb.prepare.bind(regDb);
  let sessionLogTouched = 0;
  regDb.prepare = ((sql: string) => {
    if (sql.includes('device_session_log')) sessionLogTouched++;
    return origRegPrepare(sql);
  }) as typeof regDb.prepare;
  try {
    assert.equal(arkCeiling().includes(sn1), true);
    assert.equal(isArkCandidate(sn1), true);
    assert.equal(recordsAllowed(sn1), true);
    assert.equal(dashboardArk('BJP00399999999999999').reason, 'not_enabled');
    deviceRegistryStore.setStatus(sn1, 'disabled');
    assert.equal(isArkCandidate(sn1), false, 'status disable must reflect in 0ms without TTL cache');
    assert.equal(recordsAllowed(sn1), false);
    assert.equal(arkCeiling().includes(sn1), false);
    deviceRegistryStore.setStatus(sn1, 'active');
    assert.equal(isArkCandidate(sn1), true);
    deviceRegistryStore.remove(sn2);
    assert.equal(isArkCandidate(sn2), false, 'remove must reflect in 0ms');
    assert.equal(sessionLogTouched, 0, 'Ark authority hot paths must never scan device_session_log');
  } finally {
    regDb.prepare = origRegPrepare;
  }

  // 2. Ark /state route: first-attempt TOCTOU revocation check after 2nd credential await + not_authorized -> 403
  const secret = process.env.AUTH_JWT_SECRET!;
  const deviceJwt = await new SignJWT({ kind: 'p003-device' })
    .setSubject(sn1)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(secret));
  const snapNow = Date.now();
  const validSnapshot = {
    schema_version: 1,
    snapshot_id: 'snap_001',
    source_mode: 'normal',
    logical_day: '2026-12-10',
    captured_at_ms: snapNow,
    boot_id: 'boot_1',
    boot_started_at_ms: snapNow - 1000,
    sequence: 1,
    config_revision: 'rev_1',
    content_version: 'v371',
    wallets: { family_coin: 10, stardust: 5 },
    inventory: { 'M-CARD-001': 1 },
    progress: {
      timer_state: 'running',
      next_reward: { status: 'day_complete', kind: 'unknown', item_id: null, stage_id: null, remaining_seconds: null },
      claimable_count: 0,
    },
  };

  let grantActive = true;
  let credentialChecks = 0;
  let tryAcceptCalls = 0;
  let forceStoreNotAuthorized = false;
  let pointCeilingCalls = 0;
  let fullCeilingCalls = 0;
  const mockIdentity = { sn: sn1, account_id: 'acc_dev_1', epoch: 1 };
  const mockGrant = { grant_id: 'g_1', sn: sn1, account_id: 'acc_dev_1', epoch: 1, not_before_ms: 1000, authorized_at_ms: 1000 };
  const arkApp = createArkRoutes({
    store: () =>
      ({
        grant: () => (grantActive ? mockGrant : null),
        tryAccept: () => {
          tryAcceptCalls++;
          if (forceStoreNotAuthorized) throw new Error('not_authorized');
          return { status: 'accepted', duplicate: false };
        },
        settings: () => ({ enabled: true, revision: 1, subjects: [sn1] }),
      }) as any,
    runtime: () => ({ identity: (s: string) => (s === sn1 ? mockIdentity : null) }) as any,
    ceiling: () => {
      fullCeilingCalls++;
      return [sn1];
    },
    hasCeiling: (s: string) => {
      pointCeilingCalls++;
      return s === sn1;
    },
    secret: () => secret,
    acceptsCredential: () => {
      credentialChecks++;
      // Simulate concurrent admin grant revocation during the 2nd verifyDeviceCredential await (attempt 0)
      if (credentialChecks === 2) grantActive = false;
      return true;
    },
    isAdmin: () => true,
  });

  const revokedRes = await arkApp.request('/state', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + deviceJwt, 'content-type': 'application/json' },
    body: JSON.stringify(validSnapshot),
  });
  assert.equal(revokedRes.status, 403, 'revocation during pre-write credential await must return 403 on attempt 0');
  assert.equal((await revokedRes.json()).error, 'not_authorized');
  assert.equal(tryAcceptCalls, 0, 'revoked request must be stopped before tryAccept');
  assert.ok(pointCeilingCalls > 0 && fullCeilingCalls === 0, 'hot /state path must use hasCeiling point lookup instead of ceiling() list');

  // Now test race inside store.tryAccept throwing Error('not_authorized') -> must map to 403, never 503
  grantActive = true;
  credentialChecks = 10;
  forceStoreNotAuthorized = true;
  const storeRaceRes = await arkApp.request('/state', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + deviceJwt, 'content-type': 'application/json' },
    body: JSON.stringify({ ...validSnapshot, snapshot_id: 'snap_002' }),
  });
  assert.equal(storeRaceRes.status, 403, 'store not_authorized error must return 403 instead of 503');
  assert.equal((await storeRaceRes.json()).error, 'not_authorized');

  // Admin /admin/settings still uses full ceiling() for scope_ceiling
  const adminSettingsRes = await arkApp.request('/admin/settings', { headers: { authorization: 'Bearer admin' } });
  assert.equal(adminSettingsRes.status, 200);
  assert.deepEqual((await adminSettingsRes.json()).scope_ceiling, [sn1]);
  assert.equal(fullCeilingCalls, 1);

  // arkFactsRoute uses hasAllowed single-SN lookup without scanning full allowed() list
  let fullAllowedListCalls = 0;
  let singleAllowedCalls = 0;
  const factsSecret = '0123456789abcdef0123456789abcdef';
  const factsApp = arkFactsRoute({
    secret: () => factsSecret,
    allowed: () => {
      fullAllowedListCalls++;
      return [sn1];
    },
    hasAllowed: (s) => {
      singleAllowedCalls++;
      return s === sn1;
    },
    facts: async () => ({ prompt: 'ark-ok' }),
  });
  const factsRes = await factsApp.request('/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Ark-Internal-Token': factsSecret },
    body: JSON.stringify({ subject: sn1 }),
  });
  assert.equal(factsRes.status, 200);
  assert.equal((await factsRes.json()).prompt, 'ark-ok');
  assert.equal(singleAllowedCalls, 2);
  assert.equal(fullAllowedListCalls, 0, 'arkFactsRoute must use hasAllowed single-SN lookup instead of full allowed()');

  // 3. AnalyticsDeviceReader persistent RO handles, atomic inode swap recovery, missing-file recovery, and overview pure HMAC
  const roDevPath = join(dir, 'ro-devices.db');
  const roCfgPath = join(dir, 'ro-config.db');
  const roArkPath = join(dir, 'ro-ark.db');
  const initRoDevices = (target: string, status: 'active' | 'disabled') => {
    const db = new DatabaseSync(target);
    db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE device_registry (sn TEXT PRIMARY KEY, status TEXT NOT NULL, account_id TEXT, binding_policy TEXT NOT NULL DEFAULT 'legacy', binding_version INTEGER NOT NULL DEFAULT 0, parent_account_id TEXT);
      CREATE TABLE device_binding_state (sn TEXT PRIMARY KEY, binding_policy TEXT NOT NULL, binding_version INTEGER NOT NULL);
      CREATE TABLE device_credential_revocation (sn TEXT PRIMARY KEY, not_before_sec INTEGER NOT NULL);
    `);
    db.prepare('INSERT INTO device_registry (sn, status) VALUES (?, ?)').run(sn1, status);
    db.close();
  };
  initRoDevices(roDevPath, 'active');
  {
    const cfg = new DatabaseSync(roCfgPath);
    cfg.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE device_config (scope TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, PRIMARY KEY(scope, key));
      CREATE TABLE runtime_flag (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    cfg.prepare('INSERT INTO device_config VALUES (?, ?, ?)').run('(global)', 'analytics.event_upload_enabled', 'true');
    cfg.close();
  }

  const reader = new AnalyticsDeviceReader({
    devicesPath: roDevPath,
    configPath: roCfgPath,
    arkPath: roArkPath,
    deviceKeySecret: 'analytics-device-key-secret-0123456789',
    envAllow: [],
  });
  assert.equal(reader.readiness(), true);
  assert.equal(reader.readAnalyticsDeviceContext(sn1).active, true);
  assert.equal(reader.readAnalyticsDeviceContext(sn1).uploadEnabled, true);
  const handlesMap = (reader as unknown as { handles: Map<string, { db: DatabaseSync; ino: number }> }).handles;
  assert.equal(handlesMap.size, 2, 'devices.db and config.db handles should stay cached');
  const firstDevDb = handlesMap.get(roDevPath)!.db;
  assert.equal(reader.readAnalyticsDeviceContext(sn1).active, true);
  assert.equal(handlesMap.get(roDevPath)!.db, firstDevDb, 'same inode must reuse cached read-only DatabaseSync');
  assert.equal(firstDevDb.isTransaction, false, 'cached read-only handle must never leave an open transaction');

  // Missing ark.db throws AnalyticsDependencyUnavailable lazily without breaking startup, and recovers once created
  const devWithEpoch = new DatabaseSync(roDevPath);
  const { installArkIdentityEpoch } = await import('../src/ark/identity.js');
  installArkIdentityEpoch(devWithEpoch);
  devWithEpoch.prepare("UPDATE device_registry SET account_id='acc_1' WHERE sn=?").run(sn1);
  devWithEpoch.close();
  assert.throws(() => reader.readArkAuthorization(sn1), AnalyticsDependencyUnavailable);
  const currentEpoch = reader.readArkIdentity(sn1)!.epoch;
  {
    const arkDb = new DatabaseSync(roArkPath);
    arkDb.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE ark_settings (id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL);
      CREATE TABLE ark_grant (sn TEXT PRIMARY KEY, account_id TEXT NOT NULL, epoch INTEGER NOT NULL, not_before_ms INTEGER NOT NULL);
      INSERT INTO ark_settings VALUES (1, 1);
      INSERT INTO ark_grant VALUES ('${sn1}', 'acc_1', ${currentEpoch}, 5000);
    `);
    arkDb.close();
  }
  assert.equal(reader.readArkAuthorization(sn1)?.not_before_ms, 5000, 'lazy ark.db creation must recover without restarting reader');
  assert.equal(handlesMap.has(roArkPath), true);
  // Deleting cached ark.db must evict & close cached handle even when statSync throws ENOENT before getHandle returns
  unlinkSync(roArkPath);
  for (const suffix of ['-wal', '-shm']) {
    try { unlinkSync(roArkPath + suffix); } catch {}
  }
  assert.throws(() => reader.readArkAuthorization(sn1), AnalyticsDependencyUnavailable);
  assert.equal(handlesMap.has(roArkPath), false, 'ENOENT on statSync must evict and close previously cached DatabaseSync handle');

  // Atomic file replacement (new inode via renameSync) must auto-reopen and see new status='disabled'
  const replacementPath = join(dir, 'ro-devices-new.db');
  initRoDevices(replacementPath, 'disabled');
  // Ensure replacement gets a distinct file; unlink WAL/SHM of old file after rename if present
  renameSync(replacementPath, roDevPath);
  for (const suffix of ['-wal', '-shm']) {
    try { unlinkSync(roDevPath + suffix); } catch {}
  }
  assert.equal(reader.readAnalyticsDeviceContext(sn1).active, false, 'inode change on atomic DB replacement must reopen handle');
  assert.notEqual(handlesMap.get(roDevPath)!.db, firstDevDb, 'old DatabaseSync handle must be replaced on inode change');

  // Verify overview uses pure HMAC arkDeviceKey without calling readAnalyticsDeviceContext
  const analyticsStore = new AnalyticsStore(join(dir, 'analytics.db'));
  assert.equal(
    analyticsStore.db.prepare('PRAGMA journal_size_limit').get()!.journal_size_limit,
    ANALYTICS_JOURNAL_SIZE_LIMIT_BYTES,
    'AnalyticsStore must configure 16MiB journal_size_limit',
  );
  const controlPath = join(dir, 'control.json');
  writeFileSync(controlPath, '{"enabled":true}', { mode: 0o600 });
  let ctxReads = 0;
  let hmacCalls = 0;
  const overviewApp = createAnalyticsApp({
    store: analyticsStore,
    reader: {
      acceptsCredential: () => true,
      readCredentialState: () => ({ binding: null, revokedThroughSec: null }),
      readiness: () => true,
      arkDeviceKey: (s) => {
        hmacCalls++;
        return reader.arkDeviceKey(s);
      },
      readAnalyticsDeviceContext: (s) => {
        ctxReads++;
        return reader.readAnalyticsDeviceContext(s);
      },
    },
    authSecret: secret,
    internalSecret: 'internal-secret-0123456789abcdef',
    controlPath,
    allowSubjects: [sn1, sn2],
    diskFreeBytes: () => 20 * 1024 ** 3,
  });
  const overviewRes = await overviewApp.request('/internal/analytics/overview?from=2026-12-01&to=2026-12-10', {
    headers: { 'X-Analytics-Internal-Token': 'internal-secret-0123456789abcdef' },
  });
  assert.equal(overviewRes.status, 200);
  assert.equal((await overviewRes.json()).allowlist_count, 2);
  assert.equal(hmacCalls, 2);
  assert.equal(ctxReads, 0, 'overview must derive device keys via arkDeviceKey without opening SQLite');

  // Verify overview fallback when mock reader omits optional arkDeviceKey
  let fallbackCtxReads = 0;
  const fallbackOverviewApp = createAnalyticsApp({
    store: analyticsStore,
    reader: {
      acceptsCredential: () => true,
      readCredentialState: () => ({ binding: null, revokedThroughSec: null }),
      readiness: () => true,
      readAnalyticsDeviceContext: (s) => {
        fallbackCtxReads++;
        return { deviceKey: reader.arkDeviceKey(s), active: true, uploadEnabled: true, uploadHourCst: 0 };
      },
    },
    authSecret: secret,
    internalSecret: 'internal-secret-0123456789abcdef',
    controlPath,
    allowSubjects: [sn1],
    diskFreeBytes: () => 20 * 1024 ** 3,
  });
  const fbRes = await fallbackOverviewApp.request('/internal/analytics/overview?from=2026-12-01&to=2026-12-10', {
    headers: { 'X-Analytics-Internal-Token': 'internal-secret-0123456789abcdef' },
  });
  assert.equal(fbRes.status, 200);
  assert.equal(fallbackCtxReads, 1, 'overview must safely fall back when mock reader omits arkDeviceKey');

  reader.close();
  assert.equal(handlesMap.size, 0, 'reader.close() must release all cached handles');

  // 4. Extended SQLite BUSY errcodes (517 / 261) in store.transaction() + rollup meta/prune retryWriter
  let busyThrows = 0;
  const origExec = analyticsStore.db.exec.bind(analyticsStore.db);
  analyticsStore.db.exec = ((sql: string) => {
    if (sql === 'BEGIN IMMEDIATE' && busyThrows === 0) {
      busyThrows++;
      throw Object.assign(new Error('database is locked (snapshot)'), { errcode: 517 });
    }
    return origExec(sql);
  }) as typeof analyticsStore.db.exec;
  try {
    assert.throws(
      () => analyticsStore.transaction(() => 1),
      (err: unknown) => err instanceof AnalyticsStorageUnavailable && err.busy === true,
      'extended SQLITE_BUSY_SNAPSHOT (517) must set AnalyticsStorageUnavailable.busy = true',
    );
  } finally {
    analyticsStore.db.exec = origExec;
  }

  // Test rollup final analytics_meta retry AND pruneAnalyticsCycle retry under transient extended SQLITE_BUSY (261/517)
  const now = Date.now();
  const today = cstDay(now);
  const expiredDay = cstDay(now - 95 * DAY_MS);
  analyticsStore.transaction(() => {
    analyticsStore.db
      .prepare('INSERT INTO analytics_rollup_fact VALUES (?,?,?,?,?,?,?,?,?)')
      .run('received', today, 'devkey1', 'id_1', 'app.session_started', 'sess_1', 0, '{}', now);
    analyticsStore.db.prepare('INSERT OR IGNORE INTO analytics_dirty_day VALUES (?,?)').run('received', expiredDay);
  });

  let injectedExpiredBusy = false;
  let injectedMetaBusy = false;
  let inExpiredDelete = false;
  let inMetaWrite = false;
  const origPrepare = analyticsStore.db.prepare.bind(analyticsStore.db);
  analyticsStore.db.prepare = ((sql: string) => {
    if (sql.includes('DELETE FROM analytics_dirty_day') && !injectedExpiredBusy) inExpiredDelete = true;
    if (sql.includes('INSERT INTO analytics_meta') && !injectedMetaBusy) inMetaWrite = true;
    return origPrepare(sql);
  }) as typeof analyticsStore.db.prepare;
  analyticsStore.db.exec = ((sql: string) => {
    if (sql === 'COMMIT' && inExpiredDelete && !injectedExpiredBusy) {
      injectedExpiredBusy = true;
      inExpiredDelete = false;
      throw Object.assign(new Error('busy recovery on expired dirty cleanup'), { errcode: 261 });
    }
    if (sql === 'COMMIT' && inMetaWrite && !injectedMetaBusy) {
      injectedMetaBusy = true;
      inMetaWrite = false;
      throw Object.assign(new Error('busy snapshot on final meta write'), { errcode: 517 });
    }
    return origExec(sql);
  }) as typeof analyticsStore.db.exec;
  try {
    const rollupStatus = rollupDirtyDaysWithStatus(analyticsStore, now);
    assert.equal(injectedExpiredBusy, true);
    assert.equal(injectedMetaBusy, true);
    assert.equal(rollupStatus.rebuilt_days, 1);
    assert.equal(rollupStatus.partial, false);
    const metaStatus = analyticsStore.db.prepare("SELECT value FROM analytics_meta WHERE key='last_rollup_status'").get() as { value: string };
    assert.equal(metaStatus.value, 'complete', 'final analytics_meta write must retry and succeed after transient extended BUSY');
  } finally {
    analyticsStore.db.prepare = origPrepare;
    analyticsStore.db.exec = origExec;
  }

  let injectedPruneBusy = false;
  analyticsStore.db.exec = ((sql: string) => {
    if (sql === 'BEGIN IMMEDIATE' && !injectedPruneBusy) {
      injectedPruneBusy = true;
      throw Object.assign(new Error('transient writer lock during pruneChunk'), { errcode: 261 });
    }
    return origExec(sql);
  }) as typeof analyticsStore.db.exec;
  try {
    const pruneRes = await pruneAnalyticsCycle(analyticsStore, now);
    assert.equal(injectedPruneBusy, true);
    assert.ok(pruneRes.chunks >= 1, 'pruneAnalyticsCycle must retry transient BUSY in pruneChunk');
  } finally {
    analyticsStore.db.exec = origExec;
  }

  // 5. settleAnalyticsBatch: verify CPU prep runs BEFORE BEGIN IMMEDIATE and preserves exact mixed-outcome semantics
  let inTx = false;
  let txEntries = 0;
  analyticsStore.db.exec = ((sql: string) => {
    if (sql === 'BEGIN IMMEDIATE') {
      inTx = true;
      txEntries++;
    } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      inTx = false;
    }
    return origExec(sql);
  }) as typeof analyticsStore.db.exec;
  try {
    const baseEvent = (id: string, extra: Record<string, unknown> = {}) => ({
      schema_version: 1,
      client_event_id: id,
      event_name: 'app.session_started',
      occurred_at_ms: now,
      session_id: 'sess-batch-a',
      sequence: 1,
      priority: 'normal',
      context: { screen: 'home', phase: 'idle', external_screen_connected: false },
      properties: { platform: 'Android', entry_mode: 'launcher' },
      ...extra,
    });
    const validatedBatch = validateAnalyticsBatch({
      schema_version: 1,
      batch_id: 'batch-hoisted-1',
      sent_at_ms: now,
      client: { product: 'p003', component: 'godot', protocol_version: '1.0', content_version: 'v371' },
      events: [
        baseEvent('evt-ok'),
        baseEvent('evt-ok'), // in-batch identical duplicate -> accepted once
        baseEvent('evt-conflict', { sequence: 1 }),
        baseEvent('evt-conflict', { sequence: 2 }), // in-batch conflict -> rejected
        baseEvent('evt-bad', { event_name: 'unknown.unregistered' }), // invalid -> rejected
      ],
    });
    const ctx = { deviceKey: 'f'.repeat(64), active: true, uploadEnabled: true, uploadHourCst: 23 };
    const ack1 = settleAnalyticsBatch(analyticsStore, ctx, validatedBatch, 'req-hoist-1', now);
    assert.equal(inTx, false);
    assert.equal(txEntries, 1);
    assert.deepEqual(ack1.accepted_event_ids, ['evt-ok']);
    assert.deepEqual(ack1.duplicated_event_ids, []);
    assert.deepEqual(ack1.rejected, [
      { client_event_id: 'evt-conflict', reason: 'client_event_id_conflict' },
      { client_event_id: 'evt-bad', reason: 'event_not_allowed' },
    ]);

    const replayBatch = validateAnalyticsBatch({
      schema_version: 1,
      batch_id: 'batch-hoisted-2',
      sent_at_ms: now,
      client: { product: 'p003', component: 'godot', protocol_version: '1.0', content_version: 'v371' },
      events: [baseEvent('evt-ok')],
    });
    const ack2 = settleAnalyticsBatch(analyticsStore, ctx, replayBatch, 'req-hoist-2', now);
    assert.deepEqual(ack2.duplicated_event_ids, ['evt-ok']);
  } finally {
    analyticsStore.db.exec = origExec;
  }

  analyticsStore.close();
  console.log('prnas batch-a optimizations: PASS (point-lookup authority, Ark TOCTOU/403, persistent RO inode-aware reader, pure-HMAC overview, 16MiB WAL limit, extended BUSY rollup/prune retry, hoisted ingest prep)');
} finally {
  for (const [k, v] of Object.entries(envBackup)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(dir, { recursive: true, force: true });
}
