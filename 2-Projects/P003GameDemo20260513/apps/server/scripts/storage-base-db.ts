/** Read-only mature DB copy/verification (P1-E) and pre-registered T5 harness v2 policy validation. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {constants as fsConstants,copyFileSync,createReadStream,existsSync,realpathSync,statSync} from 'node:fs';
import {resolve} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

export async function sha256File(filePath: string): Promise<string> {
 const hash = createHash('sha256');
 for await (const chunk of createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
  hash.update(chunk);
 }
 return hash.digest('hex');
}

export type BaseDbMetadata = {
 source_path: string;
 target_path: string;
 source_bytes: number;
 source_sha256: string;
 source_verified_unchanged: boolean;
 copy_verified_sha256: boolean;
 source_analytics_event_rows: number;
 source_analytics_seen_rows: number;
 source_analytics_rollup_fact_rows: number;
 min_rows_table: 'analytics_rollup_fact';
 min_rows_required: number;
};

/** Copy a read-only mature SQLite DB into the run root, verifying source SHA/size unchanged before and after copy. */
export async function prepareBaseDatabase(opts: {
 sourcePath: string;
 targetPath: string;
 minRows: number;
}): Promise<BaseDbMetadata> {
 const sourcePath = resolve(opts.sourcePath);
 const targetPath = resolve(opts.targetPath);
 assert(!sourcePath.includes('/server/data'), 'T5_BASE_DB must never point to production /server/data');
 assert(existsSync(sourcePath), `T5_BASE_DB does not exist: ${sourcePath}`);
 const realSource = realpathSync(sourcePath);
 assert(!realSource.includes('/server/data'), 'T5_BASE_DB realpath must never point to production /server/data');
 assert(realSource !== targetPath, 'T5_BASE_DB must not equal target database path');
 assert(!existsSync(targetPath), `target DB already exists: ${targetPath}`);
 assert(Number.isSafeInteger(opts.minRows) && opts.minRows >= 0, 'invalid T5_BASE_DB_MIN_ROWS');

 const beforeStat = statSync(realSource);
 assert(beforeStat.isFile() && beforeStat.size > 0, 'T5_BASE_DB must be a non-empty regular file');
 const walPath = realSource + '-wal';
 if (existsSync(walPath) && statSync(walPath).size > 0) {
  throw new Error(`T5_BASE_DB must be a cleanly checkpointed SQLite file (non-empty -wal found at ${walPath})`);
 }

 const beforeSha = await sha256File(realSource);
 copyFileSync(realSource, targetPath, fsConstants.COPYFILE_EXCL);
 const afterStat = statSync(realSource);
 const afterSha = await sha256File(realSource);
 assert.equal(afterStat.size, beforeStat.size, 'T5_BASE_DB source file size changed during copy');
 assert.equal(afterSha, beforeSha, 'T5_BASE_DB source SHA256 changed during copy');

 const copySha = await sha256File(targetPath);
 assert.equal(copySha, beforeSha, 'copied analytics.db SHA256 mismatch');

 // Count core tables on the verified copy in read-only mode so sourcePath is never opened by SQLite.
 // For a 90-day 50-device mature DB (14d raw TTL, 90d fact/seen TTL):
 // analytics_event ≈ 4.2M, analytics_event_seen ≈ 27M, analytics_rollup_fact ≈ 54M.
 const ro = new DatabaseSync(targetPath, { readOnly: true });
 let eventRows = 0;
 let seenRows = 0;
 let factRows = 0;
 try {
  const countTable = (table: string) => {
   const row = ro.prepare(`SELECT count(*) n FROM "${table}"`).get() as { n: number } | undefined;
   assert(row && Number.isSafeInteger(Number(row.n)) && Number(row.n) >= 0, `${table} table missing or invalid in T5_BASE_DB`);
   return Number(row.n);
  };
  eventRows = countTable('analytics_event');
  seenRows = countTable('analytics_event_seen');
  factRows = countTable('analytics_rollup_fact');
 } finally {
  ro.close();
 }

 assert(
  factRows >= opts.minRows,
  `T5_BASE_DB analytics_rollup_fact rows (${factRows}) below T5_BASE_DB_MIN_ROWS (${opts.minRows})`,
 );

 return {
  source_path: realSource,
  target_path: targetPath,
  source_bytes: beforeStat.size,
  source_sha256: beforeSha,
  source_verified_unchanged: true,
  copy_verified_sha256: true,
  source_analytics_event_rows: eventRows,
  source_analytics_seen_rows: seenRows,
  source_analytics_rollup_fact_rows: factRows,
  min_rows_table: 'analytics_rollup_fact',
  min_rows_required: opts.minRows,
 };
}

export type SoakPlanLike = {
 fullDay: boolean;
 preflight: boolean;
 durationMs: number;
 dailyDelayMs: number;
 maintenanceIntervalMs: number;
 arkIntervalMs: number;
 monitorIntervalMs: number;
} | null;

export function resolveHarnessPolicy(env: Record<string, string | undefined>, soak: SoakPlanLike) {
 const strictMode = Boolean(soak?.preflight || soak?.fullDay);

 const loadgen = env.T5_LOADGEN ?? 'embedded';
 assert(loadgen === 'embedded' || loadgen === 'external', `invalid T5_LOADGEN: ${loadgen} (expected embedded|external)`);
 if (strictMode) {
  assert.equal(loadgen, 'external', 'preflight and fullDay require T5_LOADGEN=external');
 }

 const queryMode = env.T5_QUERY_MODE ?? 'closed';
 assert(queryMode === 'closed' || queryMode === 'open', `invalid T5_QUERY_MODE: ${queryMode} (expected closed|open)`);
 if (strictMode) {
  assert.equal(queryMode, 'open', 'preflight and fullDay require T5_QUERY_MODE=open');
 }

 const queryRateRaw = env.T5_QUERY_RATE_PER_SEC ?? '1';
 const queryRate = Number(queryRateRaw);
 assert(queryRateRaw.trim() !== '' && Number.isFinite(queryRate) && queryRate > 0 && queryRate <= 500, `invalid T5_QUERY_RATE_PER_SEC: ${queryRateRaw}`);
 // Fail fast if the configured open-loop rate would exceed the 250,000-sample evidence bound over soak.durationMs.
 const maxQueryEvidenceSamples = 250_000;
 if (soak && queryMode === 'open') {
  const projectedWithMargin = Math.ceil((soak.durationMs / 1000) * queryRate * 1.15);
  assert(
   projectedWithMargin <= maxQueryEvidenceSamples,
   `T5_QUERY_RATE_PER_SEC (${queryRate}) over ${soak.durationMs}ms would exceed bounded query evidence limit (${maxQueryEvidenceSamples})`,
  );
 }

 const queryMaxConcRaw = env.T5_QUERY_MAX_CONCURRENCY ?? '8';
 const queryMaxConcurrency = Number(queryMaxConcRaw);
 // ArkRuntime enforces a hard production in-flight cap of 8 (this.pending < 8).
 assert(Number.isSafeInteger(queryMaxConcurrency) && queryMaxConcurrency >= 1 && queryMaxConcurrency <= 8, `invalid T5_QUERY_MAX_CONCURRENCY: ${queryMaxConcRaw} (must be 1..8 to match ArkRuntime cap)`);

 const bootIterRaw = env.T5_QUERY_BOOTSTRAP_ITERATIONS ?? '2000';
 const queryBootstrapIterations = Number(bootIterRaw);
 assert(Number.isSafeInteger(queryBootstrapIterations) && queryBootstrapIterations >= 100 && queryBootstrapIterations <= 20000, `invalid T5_QUERY_BOOTSTRAP_ITERATIONS: ${bootIterRaw}`);

 let maxRejectRatio: number | null = null;
 if (env.T5_MAX_REJECT_RATIO !== undefined) {
  const raw = env.T5_MAX_REJECT_RATIO.trim();
  const parsed = Number(raw);
  assert(raw !== '' && Number.isFinite(parsed) && parsed >= 0 && parsed <= 1, `invalid T5_MAX_REJECT_RATIO: ${env.T5_MAX_REJECT_RATIO} (must be 0..1)`);
  maxRejectRatio = parsed;
 }
 if (strictMode) {
  assert(maxRejectRatio !== null, 'preflight and fullDay require explicit pre-registered T5_MAX_REJECT_RATIO (0..1)');
 }

 const baseDbPath = env.T5_BASE_DB && env.T5_BASE_DB.trim() !== '' ? env.T5_BASE_DB.trim() : null;
 if (soak?.fullDay) {
  assert(baseDbPath !== null, 'fullDay mode requires T5_BASE_DB pointing to a mature database fixture');
 }
 const defaultMinRows = soak?.fullDay ? 50_000_000 : 0;
 const minRowsRaw = env.T5_BASE_DB_MIN_ROWS;
 const baseDbMinRows = minRowsRaw !== undefined && minRowsRaw.trim() !== '' ? Number(minRowsRaw) : defaultMinRows;
 assert(Number.isSafeInteger(baseDbMinRows) && baseDbMinRows >= 0, `invalid T5_BASE_DB_MIN_ROWS: ${minRowsRaw}`);

 return {
  loadgen: loadgen as 'embedded' | 'external',
  query_mode: queryMode as 'closed' | 'open',
  query_rate_per_sec: queryRate,
  query_max_concurrency: queryMaxConcurrency,
  query_bootstrap_iterations: queryBootstrapIterations,
  max_reject_ratio: maxRejectRatio,
  base_db_path: baseDbPath,
  base_db_min_rows: baseDbMinRows,
  sut_slice: env.T5_SUT_SLICE ?? null,
  sut_cgroup: env.T5_SUT_CGROUP ?? null,
  sut_cpu_quota: env.T5_SUT_CPU_QUOTA ?? null,
  sut_cpu_period: env.T5_SUT_CPU_PERIOD ?? null,
  sut_memory_max: env.T5_SUT_MEMORY_MAX ?? null,
  gates: {
   ack_e2e_p95_max_ms: 500,
   ack_e2e_p99_max_ms: 2000,
   ack_max_reject_ratio: maxRejectRatio,
   query_p99_gate_mode: strictMode ? ('bootstrap_ci_high_le_100ms' as const) : ('smoke_validity_only' as const),
   query_p99_ci_high_max_ms: 100,
   query_min_samples: soak?.fullDay ? 10000 : soak?.preflight ? 1000 : 1,
   query_max_skipped_overload: strictMode ? 0 : null,
   working_set_gate_formula: 'ws_conservative' as const,
   working_set_max_fraction: 0.8,
   memory_events_max_delta_max: strictMode ? 0 : null,
   memory_events_oom_kill_delta_max: strictMode ? 0 : null,
   cgroup_isolation_required: strictMode,
  },
 };
}
