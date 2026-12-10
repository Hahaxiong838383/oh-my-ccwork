/** Deterministic statistics for T5 harness: nearest-rank percentiles, block bootstrap CI, Poisson arrivals, and phase tagging. */
import assert from 'node:assert/strict';

export type TimeInterval = { startMs: number; endMs: number };
export type QueryPhase = 'daily_upload' | 'maintenance_rollup' | 'backup_or_export' | 'idle';
export type PhaseWindows = {
 daily?: readonly TimeInterval[];
 maintenance?: readonly TimeInterval[];
 archiveOrBackup?: readonly TimeInterval[];
};

export type QuerySampleRecord = {
 scheduled_at_ms?: number | null;
 sent_at_ms?: number | null;
 done_at_ms?: number | null;
 at_ms?: number | null;
 ms: number | null;
 scheduled_to_done_ms?: number | null;
 send_to_done_ms?: number | null;
 skipped_overload?: boolean;
 correct?: boolean;
 status?: number | null;
 body_complete?: boolean;
 receiver_pid?: number | null;
 cycle?: string | number | null;
};

export type BlockBootstrapResult = {
 point_estimate: number | null;
 ci_low: number | null;
 ci_high: number | null;
 blocks: number;
 samples: number;
 iterations: number;
 seed: number;
 alpha: number;
 p: number;
 method: 'block-bootstrap-percentile-nearest-rank';
};

export type PhaseSummary = {
 n: number;
 skipped_overload: number;
 p95_ms: number | null;
 p99_ms: number | null;
};

/** Deterministic mulberry32 PRNG in [0, 1). Accepts any uint32 seed including 0 without fixed points. */
export function createSeededRng(seed: number): () => number {
 assert(Number.isFinite(seed), 'seed must be finite');
 let state = seed >>> 0;
 return () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
 };
}

/** Exponential inter-arrival time in ms for a homogeneous Poisson process at `ratePerSec` req/s. */
export function poissonInterArrivalMs(rng: () => number, ratePerSec: number): number {
 assert(Number.isFinite(ratePerSec) && ratePerSec > 0, 'positive Poisson rate required');
 const u = rng();
 const oneMinusU = Math.max(1e-12, 1 - u);
 return (-Math.log(oneMinusU) / ratePerSec) * 1000;
}

/** Exact nearest-rank percentile matching existing harness formula: sorted[min(n-1, floor(n*p))]. */
export function nearestRankPercentile(sortedAsc: ArrayLike<number>, p: number): number | null {
 assert(Number.isFinite(p) && p >= 0 && p <= 1, 'percentile p must be in [0, 1]');
 const n = sortedAsc.length;
 if (n === 0) return null;
 const idx = Math.min(n - 1, Math.floor(n * p));
 return sortedAsc[idx];
}

export function percentile(values: readonly number[], p: number): number | null {
 assert(Number.isFinite(p) && p >= 0 && p <= 1, 'percentile p must be in [0, 1]');
 if (values.length === 0) return null;
 const copy = Float64Array.from(values);
 copy.sort();
 return nearestRankPercentile(copy, p);
}

/** In-place 3-way Dutch National Flag quickselect on arr[0..len-1]. Exact match to sorted[k]. */
export function quickselectFloat64(arr: Float64Array, len: number, k: number): number {
 assert(len > 0 && k >= 0 && k < len, 'quickselect bounds');
 let lo = 0;
 let hi = len - 1;
 while (lo < hi) {
  const mid = (lo + hi) >>> 1;
  // Median-of-three pivot
  const a = arr[lo], b = arr[mid], c = arr[hi];
  const pivot = (a <= b && b <= c) || (c <= b && b <= a) ? b : (b <= a && a <= c) || (c <= a && a <= b) ? a : c;
  let lt = lo, i = lo, gt = hi;
  while (i <= gt) {
   const v = arr[i];
   if (v < pivot) {
    arr[i] = arr[lt];
    arr[lt] = v;
    lt++;
    i++;
   } else if (v > pivot) {
    arr[i] = arr[gt];
    arr[gt] = v;
    gt--;
   } else {
    i++;
   }
  }
  if (k < lt) hi = lt - 1;
  else if (k > gt) lo = gt + 1;
  else return pivot;
 }
 return arr[lo];
}

/** Block bootstrap percentile confidence interval (fixed seed, default 2000 iterations, 95% CI). */
export function blockBootstrapPercentileCI(
 blocks: readonly (readonly number[])[],
 opts: { p: number; iterations?: number; seed: number; alpha?: number },
): BlockBootstrapResult {
 const iterations = opts.iterations ?? 2000;
 const alpha = opts.alpha ?? 0.05;
 assert(Number.isFinite(opts.p) && opts.p >= 0 && opts.p <= 1, 'invalid percentile p');
 assert(Number.isSafeInteger(iterations) && iterations >= 1, 'iterations must be a positive integer');
 assert(Number.isFinite(alpha) && alpha > 0 && alpha < 1, 'alpha must be in (0, 1)');
 const nonEmpty = blocks.filter(b => b.length > 0).map(b => Float64Array.from(b));
 const blockCount = nonEmpty.length;
 let totalSamples = 0;
 let maxBlockLen = 0;
 for (const b of nonEmpty) {
  totalSamples += b.length;
  if (b.length > maxBlockLen) maxBlockLen = b.length;
 }
 if (blockCount === 0 || totalSamples === 0) {
  return {
   point_estimate: null,
   ci_low: null,
   ci_high: null,
   blocks: 0,
   samples: 0,
   iterations,
   seed: opts.seed,
   alpha,
   p: opts.p,
   method: 'block-bootstrap-percentile-nearest-rank',
  };
 }
 const all = new Float64Array(totalSamples);
 let pos = 0;
 for (const b of nonEmpty) {
  all.set(b, pos);
  pos += b.length;
 }
 const pointK = Math.min(totalSamples - 1, Math.floor(totalSamples * opts.p));
 const pointEstimate = quickselectFloat64(all, totalSamples, pointK);
 if (blockCount < 2) {
  return {
   point_estimate: pointEstimate,
   ci_low: null,
   ci_high: null,
   blocks: blockCount,
   samples: totalSamples,
   iterations,
   seed: opts.seed,
   alpha,
   p: opts.p,
   method: 'block-bootstrap-percentile-nearest-rank',
  };
 }

 const rng = createSeededRng(opts.seed);
 const estimates = new Float64Array(iterations);
 let resampleBuf = new Float64Array(totalSamples);
 const chosen = new Int32Array(blockCount);

 for (let iter = 0; iter < iterations; iter++) {
  let len = 0;
  for (let i = 0; i < blockCount; i++) {
   const idx = Math.floor(rng() * blockCount);
   chosen[i] = idx;
   len += nonEmpty[idx].length;
  }
  if (len > resampleBuf.length) resampleBuf = new Float64Array(len);
  let offset = 0;
  for (let i = 0; i < blockCount; i++) {
   const blk = nonEmpty[chosen[i]];
   resampleBuf.set(blk, offset);
   offset += blk.length;
  }
  const k = Math.min(len - 1, Math.floor(len * opts.p));
  estimates[iter] = quickselectFloat64(resampleBuf, len, k);
 }
 estimates.sort();
 return {
  point_estimate: pointEstimate,
  ci_low: nearestRankPercentile(estimates, alpha / 2),
  ci_high: nearestRankPercentile(estimates, 1 - alpha / 2),
  blocks: blockCount,
  samples: totalSamples,
  iterations,
  seed: opts.seed,
  alpha,
  p: opts.p,
  method: 'block-bootstrap-percentile-nearest-rank',
 };
}

function overlapsAny(startMs: number, endMs: number, intervals?: readonly TimeInterval[]): boolean {
 if (!intervals || intervals.length === 0) return false;
 for (const w of intervals) {
  if (!Number.isFinite(w.startMs) || !Number.isFinite(w.endMs) || w.endMs < w.startMs) continue;
  if (startMs <= w.endMs && endMs >= w.startMs) return true;
 }
 return false;
}

/** Multi-label phase tagging based on time interval overlap. */
export function tagQueryPhases(sample: { startMs: number; endMs: number }, windows: PhaseWindows): QueryPhase[] {
 const startMs = sample.startMs;
 const endMs = Math.max(startMs, sample.endMs);
 const tags: QueryPhase[] = [];
 if (overlapsAny(startMs, endMs, windows.daily)) tags.push('daily_upload');
 if (overlapsAny(startMs, endMs, windows.maintenance)) tags.push('maintenance_rollup');
 if (overlapsAny(startMs, endMs, windows.archiveOrBackup)) tags.push('backup_or_export');
 if (tags.length === 0) tags.push('idle');
 return tags;
}

export function summarizeQuerySamples(
 samples: readonly QuerySampleRecord[],
 opts: {
  mode: 'open' | 'closed';
  receiverPid: number;
  runStartMs: number;
  windows: PhaseWindows;
  bootstrapSeed: number;
  bootstrapIterations?: number;
  blockWindowMs?: number;
  coldWindowMs?: number;
 },
) {
 const blockWindowMs = opts.blockWindowMs ?? 60_000;
 const coldWindowMs = opts.coldWindowMs ?? 60_000;
 const coldCutoffMs = opts.runStartMs + coldWindowMs;

 const phaseValues: Record<QueryPhase, number[]> = {
  daily_upload: [],
  maintenance_rollup: [],
  backup_or_export: [],
  idle: [],
 };
 const phaseSkipped: Record<QueryPhase, number> = {
  daily_upload: 0,
  maintenance_rollup: 0,
  backup_or_export: 0,
  idle: 0,
 };

 const allPrimary: number[] = [];
 const allSendToDone: number[] = [];
 const cold60s: number[] = [];
 const post60s: number[] = [];

 let skippedOverload = 0;
 let invalid = 0;
 let firstStart = Infinity;
 let lastStart = -Infinity;

 const sampleStarts: number[] = [];
 const completedForBlocks: Array<{ startMs: number; primaryMs: number; cycle: string }> = [];

 for (const s of samples) {
  const startMs = Number.isFinite(s.scheduled_at_ms) ? (s.scheduled_at_ms as number) : Number.isFinite(s.sent_at_ms) ? (s.sent_at_ms as number) : (s.at_ms ?? opts.runStartMs);
  const endMs = Number.isFinite(s.done_at_ms) ? (s.done_at_ms as number) : Number.isFinite(s.at_ms) ? (s.at_ms as number) : startMs;
  const phases = tagQueryPhases({ startMs, endMs }, opts.windows);
  if (s.skipped_overload === true) {
   skippedOverload++;
   for (const ph of phases) phaseSkipped[ph]++;
   continue;
  }
  if (Number.isFinite(startMs)) {
   if (startMs < firstStart) firstStart = startMs;
   if (startMs > lastStart) lastStart = startMs;
   sampleStarts.push(startMs);
  }
  const primaryMs = opts.mode === 'open' ? (s.scheduled_to_done_ms ?? s.ms) : s.ms;
  const sendMs = s.send_to_done_ms ?? s.ms;
  const validLatency = typeof primaryMs === 'number' && Number.isFinite(primaryMs) && primaryMs >= 0;
  const ok = Boolean(s.correct) && s.status === 200 && Boolean(s.body_complete) && s.receiver_pid === opts.receiverPid && validLatency;
  if (!ok) invalid++;
  if (validLatency) {
   allPrimary.push(primaryMs);
   if (typeof sendMs === 'number' && Number.isFinite(sendMs) && sendMs >= 0) allSendToDone.push(sendMs);
   if (startMs < coldCutoffMs) cold60s.push(primaryMs);
   else post60s.push(primaryMs);
   for (const ph of phases) phaseValues[ph].push(primaryMs);
   completedForBlocks.push({ startMs, primaryMs, cycle: String(s.cycle ?? 'cycle-0') });
  }
 }

 // Group completed samples into blocks for block bootstrap
 const blocks: number[][] = [];
 if (opts.mode === 'open') {
  const byBucket = new Map<number, number[]>();
  const base = Number.isFinite(firstStart) ? firstStart : opts.runStartMs;
  for (const item of completedForBlocks) {
   const bucket = Math.floor((item.startMs - base) / blockWindowMs);
   let arr = byBucket.get(bucket);
   if (!arr) { arr = []; byBucket.set(bucket, arr); }
   arr.push(item.primaryMs);
  }
  for (const key of [...byBucket.keys()].sort((a, b) => a - b)) blocks.push(byBucket.get(key)!);
 } else {
  const byCycle = new Map<string, number[]>();
  for (const item of completedForBlocks) {
   let arr = byCycle.get(item.cycle);
   if (!arr) { arr = []; byCycle.set(item.cycle, arr); }
   arr.push(item.primaryMs);
  }
  for (const arr of byCycle.values()) blocks.push(arr);
 }

 const bootstrap = blockBootstrapPercentileCI(blocks, {
  p: 0.99,
  iterations: opts.bootstrapIterations ?? 2000,
  seed: opts.bootstrapSeed,
  alpha: 0.05,
 });

 const by_phase = Object.fromEntries(
  (['daily_upload', 'maintenance_rollup', 'backup_or_export', 'idle'] as const).map(ph => [
   ph,
   {
    n: phaseValues[ph].length,
    skipped_overload: phaseSkipped[ph],
    p95_ms: percentile(phaseValues[ph], 0.95),
    p99_ms: percentile(phaseValues[ph], 0.99),
   },
  ]),
 ) as Record<QueryPhase, PhaseSummary>;

 const spanMs = sampleStarts.length > 1 && Number.isFinite(firstStart) && Number.isFinite(lastStart) ? Math.max(0, lastStart - firstStart) : 0;

 return {
  mode: opts.mode,
  total_scheduled: samples.length,
  samples: samples.length - skippedOverload,
  skipped_overload: skippedOverload,
  invalid,
  span_ms: spanMs,
  p95_ms: percentile(allPrimary, 0.95),
  p99_ms: bootstrap.point_estimate,
  p99_ci_low_ms: bootstrap.ci_low,
  p99_ci_high_ms: bootstrap.ci_high,
  send_to_done_p95_ms: percentile(allSendToDone, 0.95),
  send_to_done_p99_ms: percentile(allSendToDone, 0.99),
  cold_60s_samples: cold60s.length,
  cold_60s_p99_ms: percentile(cold60s, 0.99),
  post_60s_samples: post60s.length,
  post_60s_p99_ms: percentile(post60s, 0.99),
  cold_cutoff_ms: coldCutoffMs,
  bootstrap,
  by_phase,
  latency_definition: opts.mode === 'open' ? 'primary=scheduled_to_done_ms (prevents coordinated omission); diagnostic=send_to_done_ms; cold first 60s included in gate' : 'closed-loop call ms; cold first 60s included in gate',
 };
}
