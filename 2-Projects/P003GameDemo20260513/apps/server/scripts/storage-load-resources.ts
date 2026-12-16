import assert from 'node:assert/strict';
import {existsSync,readFileSync,statfsSync} from 'node:fs';
import {join} from 'node:path';

export type PsiMetric = { avg10: number; total: number };
export type PsiPair = { some: PsiMetric | null; full: PsiMetric | null };
export type CgroupPsi = { cpu: PsiPair | null; memory: PsiPair | null; io: PsiPair | null };

function parseNonNegativeInt(raw: string | undefined, label: string): number {
 assert(typeof raw === 'string' && /^\d+$/.test(raw.trim()), `missing or invalid ${label}`);
 const v = Number(raw.trim());
 assert(Number.isSafeInteger(v) && v >= 0, `invalid ${label}`);
 return v;
}

function parseOptionalNonNegativeInt(raw: string | undefined, label: string): number | null {
 if (raw === undefined) return null;
 return parseNonNegativeInt(raw, label);
}

function parseKv(text: string): Record<string, string> {
 const out: Record<string, string> = {};
 for (const line of text.trim().split('\n')) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const parts = trimmed.split(/\s+/);
  if (parts.length >= 2) out[parts[0]] = parts[1];
 }
 return out;
}

export function parseLinuxResources(stat: string, meminfo: string) {
 const cpu = stat.split('\n')[0].trim().split(/\s+/);
 assert.equal(cpu.shift(), 'cpu');
 const ticks = cpu.slice(0, 8).map(Number);
 assert.equal(ticks.length, 8);
 assert(ticks.every(n => Number.isSafeInteger(n) && n >= 0));
 const mem = Object.fromEntries(
  meminfo
   .split('\n')
   .map(line => line.match(/^(MemTotal|MemAvailable):\s+(\d+) kB$/))
   .filter(Boolean)
   .map(m => [m![1], Number(m![2]) * 1024]),
 );
 assert(mem.MemTotal > 0 && Number.isFinite(mem.MemAvailable) && mem.MemAvailable >= 0 && mem.MemAvailable <= mem.MemTotal, 'Linux memory evidence required');
 return { cpu_total: ticks.reduce((a, b) => a + b, 0), cpu_idle: ticks[3] + ticks[4], mem_total_bytes: mem.MemTotal, mem_available_bytes: mem.MemAvailable };
}

export function parseCgroupMemoryStat(text: string) {
 const values = parseKv(text);
 const required = {
  cgroup_inactive_file_bytes: parseNonNegativeInt(values.inactive_file, 'memory.stat inactive_file'),
  cgroup_file_dirty_bytes: parseNonNegativeInt(values.file_dirty, 'memory.stat file_dirty'),
  cgroup_file_writeback_bytes: parseNonNegativeInt(values.file_writeback, 'memory.stat file_writeback'),
 };
 return {
  cgroup_anon_bytes: parseOptionalNonNegativeInt(values.anon, 'memory.stat anon'),
  cgroup_file_bytes: parseOptionalNonNegativeInt(values.file, 'memory.stat file'),
  cgroup_active_file_bytes: parseOptionalNonNegativeInt(values.active_file, 'memory.stat active_file'),
  ...required,
  cgroup_pgscan_direct: parseOptionalNonNegativeInt(values.pgscan_direct, 'memory.stat pgscan_direct'),
  cgroup_workingset_refault_file: parseOptionalNonNegativeInt(values.workingset_refault_file, 'memory.stat workingset_refault_file'),
 };
}

export function parseCgroupCpuMax(text: string) {
 const parts = text.trim().split(/\s+/);
 assert(parts.length >= 2, 'cpu.max requires quota and period');
 const [rawQuota, rawPeriod] = parts;
 const period = parseNonNegativeInt(rawPeriod, 'cpu.max period');
 assert(period > 0, 'cpu.max period must be positive');
 if (rawQuota === 'max') {
  return { cgroup_cpu_quota_usec: null as number | null, cgroup_cpu_period_usec: period, cgroup_cpu_quota_cores: null as number | null };
 }
 const quota = parseNonNegativeInt(rawQuota, 'cpu.max quota');
 assert(quota > 0, 'cpu.max quota must be positive');
 return { cgroup_cpu_quota_usec: quota, cgroup_cpu_period_usec: period, cgroup_cpu_quota_cores: quota / period };
}

export function parseCgroupCpuStat(text: string) {
 const values = parseKv(text);
 return {
  cgroup_cpu_usage_usec: parseNonNegativeInt(values.usage_usec, 'cpu.stat usage_usec'),
  cgroup_cpu_nr_periods: parseOptionalNonNegativeInt(values.nr_periods, 'cpu.stat nr_periods'),
  cgroup_cpu_nr_throttled: parseOptionalNonNegativeInt(values.nr_throttled, 'cpu.stat nr_throttled'),
  cgroup_cpu_throttled_usec: parseOptionalNonNegativeInt(values.throttled_usec, 'cpu.stat throttled_usec'),
 };
}

export function parseCgroupMemoryEvents(text: string) {
 const values = parseKv(text);
 const low = parseNonNegativeInt(values.low, 'memory.events low');
 const high = parseNonNegativeInt(values.high, 'memory.events high');
 const max = parseNonNegativeInt(values.max, 'memory.events max');
 const oom = parseNonNegativeInt(values.oom, 'memory.events oom');
 const oom_kill = parseNonNegativeInt(values.oom_kill, 'memory.events oom_kill');
 return {
  oom,
  oom_kill,
  cgroup_memory_max_events: max,
  cgroup_memory_events: { low, high, max, oom, oom_kill },
 };
}

export function parseCgroupPressure(text: string): PsiPair {
 let some: PsiMetric | null = null;
 let full: PsiMetric | null = null;
 for (const line of text.trim().split('\n')) {
  const m = line.trim().match(/^(some|full)\s+avg10=([0-9.]+)\s+avg60=[0-9.]+\s+avg300=[0-9.]+\s+total=(\d+)$/);
  if (!m) continue;
  const avg10 = Number(m[2]);
  const total = Number(m[3]);
  assert(Number.isFinite(avg10) && avg10 >= 0 && Number.isSafeInteger(total) && total >= 0, 'invalid PSI line');
  if (m[1] === 'some') some = { avg10, total };
  else full = { avg10, total };
 }
 return { some, full };
}

function defaultReadOptional(filePath: string): string | null {
 if (!existsSync(filePath)) return null;
 return readFileSync(filePath, 'utf8');
}

/** Shared cgroup v2 directory reader used by both linuxResources() and storage-resource-sampler.ts. */
export function readCgroupV2(groupDir: string, cgroupLabel: string, readOptional: (path: string) => string | null = defaultReadOptional) {
 const requireFile = (name: string) => {
  const txt = readOptional(join(groupDir, name));
  assert(txt !== null, `missing cgroup v2 file ${name} in ${groupDir}`);
  return txt;
 };
 const cpuMax = parseCgroupCpuMax(requireFile('cpu.max'));
 const cpuStat = parseCgroupCpuStat(requireFile('cpu.stat'));
 const memStat = parseCgroupMemoryStat(requireFile('memory.stat'));
 const memEvents = parseCgroupMemoryEvents(requireFile('memory.events'));
 const memCurrent = parseNonNegativeInt(requireFile('memory.current'), 'memory.current');
 const rawMemMax = requireFile('memory.max').trim();
 const memLimit = rawMemMax === 'max' ? null : parseNonNegativeInt(rawMemMax, 'memory.max');
 const rawMemPeak = readOptional(join(groupDir, 'memory.peak'));
 const memPeak = rawMemPeak === null ? null : parseNonNegativeInt(rawMemPeak, 'memory.peak');
 const readPsi = (name: string): PsiPair | null => {
  const raw = readOptional(join(groupDir, name));
  return raw === null ? null : parseCgroupPressure(raw);
 };
 const cgroup_psi: CgroupPsi = {
  cpu: readPsi('cpu.pressure'),
  memory: readPsi('memory.pressure'),
  io: readPsi('io.pressure'),
 };
 return {
  cgroup_version: 2 as const,
  cgroup: cgroupLabel,
  ...cpuMax,
  ...cpuStat,
  ...memStat,
  ...memEvents,
  cgroup_memory_bytes: memCurrent,
  cgroup_memory_limit_bytes: memLimit,
  cgroup_memory_peak_bytes: memPeak,
  cgroup_psi,
 };
}

/** Parse /proc/<pid>/cgroup for cgroup v2 unified hierarchy path ("0::/..."). */
export function parseProcCgroupV2(text: string): string {
 const line = text.split('\n').find(x => x.startsWith('0::'));
 assert(line !== undefined, 'cgroup v2 0:: entry required');
 const path = line.slice(3).trim();
 assert(path.startsWith('/') && !path.split('/').includes('..'), `invalid cgroup v2 path: ${path}`);
 return path;
}

function normalizeCgroupPath(path: string): string {
 assert(path.startsWith('/') && !path.split('/').includes('..'), `invalid cgroup path: ${path}`);
 return path.length > 1 && path.endsWith('/') ? path.replace(/\/+$/, '') : path;
}

export function isCgroupInSubtree(candidate: string, subtree: string): boolean {
 const c = normalizeCgroupPath(candidate);
 const s = normalizeCgroupPath(subtree);
 if (s === '/') return true;
 return c === s || c.startsWith(s + '/');
}

export function deriveSutSubtree(selfCgroup: string, configuredSutCgroup?: string | null): string {
 const self = normalizeCgroupPath(selfCgroup);
 if (configuredSutCgroup) {
  const configured = normalizeCgroupPath(configuredSutCgroup);
  assert(isCgroupInSubtree(self, configured), `receiver cgroup ${self} is not inside configured SUT cgroup ${configured}`);
  return configured;
 }
 const parts = self.split('/').filter(Boolean);
 let sutIdx = -1;
 for (let i = parts.length - 1; i >= 0; i--) {
  if (/^p003-t5-sut-[A-Za-z0-9_.-]+\.slice$/.test(parts[i])) { sutIdx = i; break; }
 }
 if (sutIdx !== -1) return '/' + parts.slice(0, sutIdx + 1).join('/');
 return self;
}

/** Verify external loadgen peers (client / producer / sampler) are strictly outside the SUT cgroup subtree. */
export function verifyExternalCgroupIsolation(opts: {
 selfCgroup: string;
 configuredSutCgroup?: string | null;
 peers: ReadonlyArray<{ role: string; pid: number; cgroup: string }>;
}) {
 const selfCgroup = normalizeCgroupPath(opts.selfCgroup);
 const sutSubtree = deriveSutSubtree(selfCgroup, opts.configuredSutCgroup);
 assert(sutSubtree !== '/', 'SUT must not run in root cgroup / when external isolation is required');
 const peers = opts.peers.map(p => {
  const peerCgroup = normalizeCgroupPath(p.cgroup);
  const insideSubtree = isCgroupInSubtree(peerCgroup, sutSubtree) || isCgroupInSubtree(peerCgroup, selfCgroup);
  assert(!insideSubtree, `external ${p.role} (pid=${p.pid}) cgroup ${peerCgroup} is inside SUT cgroup subtree ${sutSubtree}`);
  return { role: p.role, pid: p.pid, cgroup: peerCgroup, outside_sut: true };
 });
 return {
  checked: true,
  sut_cgroup: selfCgroup,
  sut_subtree: sutSubtree,
  peers,
 };
}

/** NAS comparison only. v1 has no cumulative v2 memory.events.oom equivalent. */
export function readCgroupV1(proc: string, mountinfo: string, read: (path: string) => string) {
 const groups = proc.trim().split('\n').map(line => line.split(':'));
 const directory = (controller: string) => {
  const group = groups.find(x => x[1]?.split(',').includes(controller))?.[2];
  assert(group && group.startsWith('/') && !group.split('/').includes('..'), 'missing cgroup v1 controller');
  const mounts = mountinfo.split('\n').map(line => line.split(' - ')).filter(x => x[1]?.split(' ')[0] === 'cgroup' && x[1].split(' ')[2]?.split(',').includes(controller));
  assert.equal(mounts.length, 1, 'ambiguous cgroup mount');
  const fields = mounts[0][0].split(' '), root = fields[3], mount = fields[4];
  assert(mount.startsWith('/sys/fs/cgroup/') && !mount.includes('\\') && !mount.split('/').includes('..'));
  assert(group === root || group.startsWith(root.endsWith('/') ? root : root + '/'), 'controller outside mounted subtree');
  return join(mount, group.slice(root.length));
 };
 const memory = directory('memory'), cpu = directory('cpu'), cpuacct = directory('cpuacct');
 const n = (value: string) => { assert(typeof value === 'string' && /^\d+$/.test(value.trim()), 'missing cgroup v1 counter'); const v = Number(value.trim()); assert(Number.isSafeInteger(v) && v >= 0); return v; };
 const kv = (text: string) => Object.fromEntries(text.trim().split('\n').map(x => x.trim().split(/\s+/)));
 const stat = kv(read(join(memory, 'memory.stat'))), oom = kv(read(join(memory, 'memory.oom_control')));
 const quota = Number(read(join(cpu, 'cpu.cfs_quota_us')).trim()), period = n(read(join(cpu, 'cpu.cfs_period_us')));
 assert(Number.isSafeInteger(quota) && quota > 0 && period > 0, 'finite positive container CPU limit required');
 return {
  cgroup_version: 1, resource_acceptance_supported: false, cgroup: groups.map(x => x.join(':')).join('|'),
  cgroup_memory_bytes: n(read(join(memory, 'memory.usage_in_bytes'))), cgroup_memory_limit_bytes: n(read(join(memory, 'memory.limit_in_bytes'))),
  cgroup_inactive_file_bytes: n(stat.total_inactive_file), cgroup_file_dirty_bytes: n(stat.total_dirty), cgroup_file_writeback_bytes: n(stat.total_writeback),
  cgroup_cpu_usage_usec: Math.floor(n(read(join(cpuacct, 'cpuacct.usage'))) / 1000), cgroup_cpu_quota_usec: quota, cgroup_cpu_period_usec: period, cgroup_cpu_quota_cores: quota / period,
  oom: n(oom.under_oom), oom_kill: n(oom.oom_kill), cgroup_memory_failcnt: n(read(join(memory, 'memory.failcnt'))),
  resource_limitations: ['v1 under_oom is a current state, not cumulative OOM events; comparison only, not 24h acceptance'],
 };
}

/** Shared full-sample collector for a cgroup v2 directory + host /proc + disk stats. */
export function sampleSystemAndCgroupV2(opts: {
 cgroupDir: string;
 cgroupLabel: string;
 diskPath: string;
 pid: number;
 readFile?: (p: string) => string;
 readOptional?: (p: string) => string | null;
 statfs?: (p: string) => { bavail: number | bigint; bsize: number | bigint };
}) {
 const rf = opts.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
 const ro = opts.readOptional ?? defaultReadOptional;
 const sf = opts.statfs ?? statfsSync;
 const resources = parseLinuxResources(rf('/proc/stat'), rf('/proc/meminfo'));
 const disk = sf(opts.diskPath);
 const v2 = readCgroupV2(opts.cgroupDir, opts.cgroupLabel, ro);
 return {
  supported: true,
  ...resources,
  ...v2,
  boot_id: rf('/proc/sys/kernel/random/boot_id').trim(),
  pid: opts.pid,
  disk_free_bytes: Number(disk.bavail) * Number(disk.bsize),
 };
}

/** Observation only. Non-Linux evidence is explicitly unavailable, never a pass. */
export function linuxResources(root: string) {
 if (process.platform !== 'linux') return { supported: false, platform: process.platform, reason: 'Linux /proc and cgroup evidence required' };
 const read = (p: string) => readFileSync(p, 'utf8');
 const proc = read('/proc/self/cgroup');
 const path = proc.split('\n').find(x => x.startsWith('0::'))?.slice(3)?.trim();
 if (!path) {
  const resources = parseLinuxResources(read('/proc/stat'), read('/proc/meminfo'));
  const disk = statfsSync(root);
  return { supported: true, ...resources, ...readCgroupV1(proc, read('/proc/self/mountinfo'), read), boot_id: read('/proc/sys/kernel/random/boot_id').trim(), pid: process.pid, disk_free_bytes: Number(disk.bavail) * Number(disk.bsize) };
 }
 assert(path.startsWith('/') && !path.split('/').includes('..'), 'cgroup v2 evidence required');
 return sampleSystemAndCgroupV2({
  cgroupDir: join('/sys/fs/cgroup', path),
  cgroupLabel: path,
  diskPath: root,
  pid: process.pid,
 });
}

type PsiAccumulator = {
 someAvg10Max: number | null;
 fullAvg10Max: number | null;
 someFirstTotal: number | null;
 someLastTotal: number | null;
 fullFirstTotal: number | null;
 fullLastTotal: number | null;
};

function makePsiAcc(): PsiAccumulator {
 return { someAvg10Max: null, fullAvg10Max: null, someFirstTotal: null, someLastTotal: null, fullFirstTotal: null, fullLastTotal: null };
}

function updatePsiAcc(acc: PsiAccumulator, pair: PsiPair | null | undefined): boolean {
 if (!pair) return false;
 let regressed = false;
 if (pair.some) {
  if (Number.isFinite(pair.some.avg10)) acc.someAvg10Max = Math.max(acc.someAvg10Max ?? pair.some.avg10, pair.some.avg10);
  if (Number.isSafeInteger(pair.some.total)) {
   if (acc.someLastTotal !== null && pair.some.total < acc.someLastTotal) regressed = true;
   if (acc.someFirstTotal === null) acc.someFirstTotal = pair.some.total;
   acc.someLastTotal = pair.some.total;
  }
 }
 if (pair.full) {
  if (Number.isFinite(pair.full.avg10)) acc.fullAvg10Max = Math.max(acc.fullAvg10Max ?? pair.full.avg10, pair.full.avg10);
  if (Number.isSafeInteger(pair.full.total)) {
   if (acc.fullLastTotal !== null && pair.full.total < acc.fullLastTotal) regressed = true;
   if (acc.fullFirstTotal === null) acc.fullFirstTotal = pair.full.total;
   acc.fullLastTotal = pair.full.total;
  }
 }
 return regressed;
}

/** Bounded totals and extrema; raw samples are persisted by the caller. */
export function createResourceRecorder(options?: { foregroundWindow?: { startMs: number; endMs: number } | null }) {
 const fgWindow = options?.foregroundWindow ?? null;
 let first: any, last: any;
 let samples = 0, unavailable = 0, acceptanceUnsupported = 0, cpuBusy = 0, cpuTotal = 0;
 let minMemory: number | null = null, minDisk: number | null = null;
 let identityChanged = false, counterRegressed = false, oom = false, maxGap = 0, groupMissing = 0;
 let groupMemoryMax = 0, workingSetConservativeMax = 0, workingSetCadvisorMax = 0;
 let groupUsec = 0, groupWallMs = 0;
 let wsConservativeOver80Ms = 0, wsConservativeOver80Samples = 0, wsCadvisorOver80Ms = 0;
 let memPeakBytesMax: number | null = null;
 let memMaxEventsSeen = false, memMaxEventsMissing = 0;
 let memMaxEventsFirst: number | null = null, memMaxEventsLast: number | null = null, memMaxEventsPeakDelta: number | null = null;
 let memOomFirst: number | null = null, memOomLast: number | null = null;
 let memOomKillFirst: number | null = null, memOomKillLast: number | null = null;
 let memHighFirst: number | null = null, memHighLast: number | null = null;
 let memLowFirst: number | null = null, memLowLast: number | null = null;
 let nrPeriodsSamples = 0, nrPeriodsFirst: number | null = null, nrPeriodsLast: number | null = null;
 let nrThrottledFirst: number | null = null, nrThrottledLast: number | null = null;
 let throttledUsecFirst: number | null = null, throttledUsecLast: number | null = null;
 let fgActive = false;
 let fgPeriodsSamples = 0, fgPeriodsFirst: number | null = null, fgPeriodsLast: number | null = null;
 let fgThrottledFirst: number | null = null, fgThrottledLast: number | null = null;
 let fgThrottledUsecFirst: number | null = null, fgThrottledUsecLast: number | null = null;
 const psiCpu = makePsiAcc(), psiMem = makePsiAcc(), psiIo = makePsiAcc();

 return {
  markForegroundStart() { fgActive = true; },
  markForegroundEnd() { fgActive = false; },
  record(sample: any) {
   samples++;
   if (sample.supported !== true) { unavailable++; return; }
   if (sample.resource_acceptance_supported === false) acceptanceUnsupported++;
   assert(Number.isFinite(sample.monotonic_ms) && sample.monotonic_ms >= 0);
   assert(Number.isFinite(sample.mem_available_bytes) && sample.mem_total_bytes > 0 && sample.disk_free_bytes >= 0, 'invalid resource sample');
   if (!first) first = sample;

   const gap = last ? sample.monotonic_ms - last.monotonic_ms : 0;
   const groupValid =
    ['cgroup_memory_bytes', 'cgroup_inactive_file_bytes', 'cgroup_file_dirty_bytes', 'cgroup_file_writeback_bytes', 'oom', 'oom_kill'].every(k => Number.isSafeInteger(sample[k]) && sample[k] >= 0) &&
    Number.isSafeInteger(sample.cgroup_memory_limit_bytes) && sample.cgroup_memory_limit_bytes > 0 &&
    Number.isSafeInteger(sample.cgroup_cpu_usage_usec) && sample.cgroup_cpu_usage_usec >= 0 &&
    Number.isFinite(sample.cgroup_cpu_quota_cores) && sample.cgroup_cpu_quota_cores > 0;

   if (!groupValid) {
    groupMissing++;
   } else {
    // Dual working set formulas:
    // 1) ws_conservative (gate): retains file_dirty + file_writeback as non-reclaimable.
    // 2) ws_cadvisor (diagnostic): current - inactive_file (matches cAdvisor working_set_bytes).
    const reclaimable = Math.max(0, Math.min(sample.cgroup_memory_bytes, sample.cgroup_inactive_file_bytes) - sample.cgroup_file_dirty_bytes - sample.cgroup_file_writeback_bytes);
    const wsConservativeFrac = (sample.cgroup_memory_bytes - reclaimable) / sample.cgroup_memory_limit_bytes;
    const wsCadvisorFrac = Math.max(0, sample.cgroup_memory_bytes - sample.cgroup_inactive_file_bytes) / sample.cgroup_memory_limit_bytes;
    groupMemoryMax = Math.max(groupMemoryMax, sample.cgroup_memory_bytes / sample.cgroup_memory_limit_bytes);
    workingSetConservativeMax = Math.max(workingSetConservativeMax, wsConservativeFrac);
    workingSetCadvisorMax = Math.max(workingSetCadvisorMax, wsCadvisorFrac);
    if (wsConservativeFrac > 0.8) {
     wsConservativeOver80Samples++;
     if (last && gap > 0) wsConservativeOver80Ms += gap;
    }
    if (wsCadvisorFrac > 0.8 && last && gap > 0) wsCadvisorOver80Ms += gap;
   }

   if (Number.isSafeInteger(sample.cgroup_memory_peak_bytes) && sample.cgroup_memory_peak_bytes >= 0) {
    memPeakBytesMax = Math.max(memPeakBytesMax ?? sample.cgroup_memory_peak_bytes, sample.cgroup_memory_peak_bytes);
   }

   const maxEv = sample.cgroup_memory_events?.max ?? sample.cgroup_memory_max_events;
   if (Number.isSafeInteger(maxEv) && maxEv >= 0) {
    memMaxEventsSeen = true;
    if (memMaxEventsLast !== null && maxEv < memMaxEventsLast) counterRegressed = true;
    if (memMaxEventsFirst === null) memMaxEventsFirst = maxEv;
    memMaxEventsLast = maxEv;
    memMaxEventsPeakDelta = Math.max(memMaxEventsPeakDelta ?? 0, maxEv - memMaxEventsFirst!);
   } else if (memMaxEventsSeen) {
    memMaxEventsMissing++;
   }
   if (Number.isSafeInteger(sample.oom) && sample.oom >= 0) {
    if (memOomLast !== null && sample.oom < memOomLast) counterRegressed = true;
    if (memOomFirst === null) memOomFirst = sample.oom;
    memOomLast = sample.oom;
   }
   if (Number.isSafeInteger(sample.oom_kill) && sample.oom_kill >= 0) {
    if (memOomKillLast !== null && sample.oom_kill < memOomKillLast) counterRegressed = true;
    if (memOomKillFirst === null) memOomKillFirst = sample.oom_kill;
    memOomKillLast = sample.oom_kill;
   }
   const highEv = sample.cgroup_memory_events?.high;
   if (Number.isSafeInteger(highEv) && highEv >= 0) {
    if (memHighLast !== null && highEv < memHighLast) counterRegressed = true;
    if (memHighFirst === null) memHighFirst = highEv;
    memHighLast = highEv;
   }
   const lowEv = sample.cgroup_memory_events?.low;
   if (Number.isSafeInteger(lowEv) && lowEv >= 0) {
    if (memLowLast !== null && lowEv < memLowLast) counterRegressed = true;
    if (memLowFirst === null) memLowFirst = lowEv;
    memLowLast = lowEv;
   }

   if (Number.isSafeInteger(sample.cgroup_cpu_nr_periods) && sample.cgroup_cpu_nr_periods >= 0 &&
       Number.isSafeInteger(sample.cgroup_cpu_nr_throttled) && sample.cgroup_cpu_nr_throttled >= 0) {
    if (nrPeriodsLast !== null && sample.cgroup_cpu_nr_periods < nrPeriodsLast) counterRegressed = true;
    if (nrThrottledLast !== null && sample.cgroup_cpu_nr_throttled < nrThrottledLast) counterRegressed = true;
    if (Number.isSafeInteger(sample.cgroup_cpu_throttled_usec) && throttledUsecLast !== null && sample.cgroup_cpu_throttled_usec < throttledUsecLast) counterRegressed = true;
    nrPeriodsSamples++;
    if (nrPeriodsFirst === null) {
     nrPeriodsFirst = sample.cgroup_cpu_nr_periods;
     nrThrottledFirst = sample.cgroup_cpu_nr_throttled;
     throttledUsecFirst = Number.isSafeInteger(sample.cgroup_cpu_throttled_usec) ? sample.cgroup_cpu_throttled_usec : null;
    }
    nrPeriodsLast = sample.cgroup_cpu_nr_periods;
    nrThrottledLast = sample.cgroup_cpu_nr_throttled;
    throttledUsecLast = Number.isSafeInteger(sample.cgroup_cpu_throttled_usec) ? sample.cgroup_cpu_throttled_usec : throttledUsecLast;

    const inFg = fgActive || (fgWindow !== null && Number.isFinite(sample.at) && sample.at >= fgWindow.startMs && sample.at <= fgWindow.endMs);
    if (inFg) {
     fgPeriodsSamples++;
     if (fgPeriodsFirst === null) {
      fgPeriodsFirst = sample.cgroup_cpu_nr_periods;
      fgThrottledFirst = sample.cgroup_cpu_nr_throttled;
      fgThrottledUsecFirst = Number.isSafeInteger(sample.cgroup_cpu_throttled_usec) ? sample.cgroup_cpu_throttled_usec : null;
     }
     fgPeriodsLast = sample.cgroup_cpu_nr_periods;
     fgThrottledLast = sample.cgroup_cpu_nr_throttled;
     fgThrottledUsecLast = Number.isSafeInteger(sample.cgroup_cpu_throttled_usec) ? sample.cgroup_cpu_throttled_usec : fgThrottledUsecLast;
    }
   }

   if (sample.cgroup_psi) {
    if (updatePsiAcc(psiCpu, sample.cgroup_psi.cpu)) counterRegressed = true;
    if (updatePsiAcc(psiMem, sample.cgroup_psi.memory)) counterRegressed = true;
    if (updatePsiAcc(psiIo, sample.cgroup_psi.io)) counterRegressed = true;
   }

   if (counterRegressed) identityChanged = true;

   if (last) {
    const total = sample.cpu_total - last.cpu_total, idle = sample.cpu_idle - last.cpu_idle;
    assert(total >= 0 && idle >= 0 && idle <= total && gap >= 0, 'resource counters regressed');
    cpuTotal += total; cpuBusy += total - idle; maxGap = Math.max(maxGap, gap);
    if (groupValid && Number.isSafeInteger(last.cgroup_cpu_usage_usec)) {
     const usec = sample.cgroup_cpu_usage_usec - last.cgroup_cpu_usage_usec;
     assert(usec >= 0, 'cgroup CPU counter regressed');
     groupUsec += usec; groupWallMs += gap;
    }
   }
   identityChanged ||= ['boot_id', 'pid', 'cgroup', 'cgroup_memory_limit_bytes', 'cgroup_cpu_quota_cores', 'cgroup_cpu_period_usec'].some(k => sample[k] !== first[k]);
   oom ||= sample.oom > first.oom || sample.oom_kill > first.oom_kill;
   minMemory = Math.min(minMemory ?? 1, sample.mem_available_bytes / sample.mem_total_bytes);
   minDisk = Math.min(minDisk ?? Infinity, sample.disk_free_bytes);
   last = sample;
  },
  summary(requiredMs: number) {
   const elapsed = first && last ? last.monotonic_ms - first.monotonic_ms : 0;
   const avg = cpuTotal ? 100 * cpuBusy / cpuTotal : null;
   const groupAvg = groupWallMs && first?.cgroup_cpu_quota_cores > 0 ? 100 * groupUsec / (groupWallMs * 1000 * first.cgroup_cpu_quota_cores) : null;
   const noGroupSamples = groupMissing + unavailable === samples;

   const nrPeriodsDelta = !counterRegressed && nrPeriodsSamples >= 2 && nrPeriodsFirst !== null && nrPeriodsLast !== null ? nrPeriodsLast - nrPeriodsFirst : null;
   const nrThrottledDelta = !counterRegressed && nrPeriodsSamples >= 2 && nrThrottledFirst !== null && nrThrottledLast !== null ? nrThrottledLast - nrThrottledFirst : null;
   const throttledUsecDelta = !counterRegressed && nrPeriodsSamples >= 2 && throttledUsecFirst !== null && throttledUsecLast !== null ? throttledUsecLast - throttledUsecFirst : null;
   const cpuThrottleRatio = nrPeriodsDelta !== null && nrThrottledDelta !== null && nrPeriodsDelta > 0 ? nrThrottledDelta / nrPeriodsDelta : null;

   const fgPeriodsDelta = !counterRegressed && fgPeriodsSamples >= 2 && fgPeriodsFirst !== null && fgPeriodsLast !== null ? fgPeriodsLast - fgPeriodsFirst : null;
   const fgThrottledDelta = !counterRegressed && fgPeriodsSamples >= 2 && fgThrottledFirst !== null && fgThrottledLast !== null ? fgThrottledLast - fgThrottledFirst : null;
   const fgThrottledUsecDelta = !counterRegressed && fgPeriodsSamples >= 2 && fgThrottledUsecFirst !== null && fgThrottledUsecLast !== null ? fgThrottledUsecLast - fgThrottledUsecFirst : null;
   const fgCpuThrottleRatio = fgPeriodsDelta !== null && fgThrottledDelta !== null && fgPeriodsDelta > 0 ? fgThrottledDelta / fgPeriodsDelta : null;

   const memMaxDelta = !counterRegressed && memMaxEventsFirst !== null && memMaxEventsLast !== null ? Math.max(memMaxEventsPeakDelta ?? 0, memMaxEventsLast - memMaxEventsFirst) : null;
   const memOomDelta = !counterRegressed && memOomFirst !== null && memOomLast !== null ? memOomLast - memOomFirst : null;
   const memOomKillDelta = !counterRegressed && memOomKillFirst !== null && memOomKillLast !== null ? memOomKillLast - memOomKillFirst : null;
   const memHighDelta = !counterRegressed && memHighFirst !== null && memHighLast !== null ? memHighLast - memHighFirst : null;
   const memLowDelta = !counterRegressed && memLowFirst !== null && memLowLast !== null ? memLowLast - memLowFirst : null;

   const memoryEventsZeroGate =
    samples > 1 &&
    unavailable === 0 &&
    acceptanceUnsupported === 0 &&
    groupMissing === 0 &&
    memMaxEventsMissing === 0 &&
    !identityChanged &&
    !counterRegressed &&
    memMaxDelta === 0 &&
    memOomKillDelta === 0;

   const complete = requiredMs >= 86400000 && elapsed >= requiredMs && samples > 1 && unavailable === 0 && acceptanceUnsupported === 0 && groupMissing === 0 && maxGap <= 10000 && avg !== null && !identityChanged && !oom;

   const deltaTotal = (a: number | null, b: number | null) => a !== null && b !== null ? b - a : null;
   return {
    samples,
    unavailable_samples: unavailable,
    acceptance_unsupported_samples: acceptanceUnsupported,
    cgroup_missing_samples: groupMissing,
    observed_ms: elapsed,
    required_ms: requiredMs,
    max_sample_gap_ms: maxGap,
    cpu_average_percent: avg,
    mem_available_min_fraction: minMemory,
    cgroup_memory_peak_fraction: noGroupSamples ? null : groupMemoryMax,
    cgroup_memory_peak_bytes_max: memPeakBytesMax,
    cgroup_working_set_peak_fraction: noGroupSamples ? null : workingSetConservativeMax,
    cgroup_working_set_conservative_peak_fraction: noGroupSamples ? null : workingSetConservativeMax,
    cgroup_working_set_cadvisor_peak_fraction: noGroupSamples ? null : workingSetCadvisorMax,
    working_set_gate_formula: 'ws_conservative' as const,
    working_set_formulas: {
     ws_conservative: 'current - max(0, min(current, inactive_file) - file_dirty - file_writeback)',
     ws_cadvisor: 'max(0, current - inactive_file)',
    },
    working_set_over_80_seconds: wsConservativeOver80Ms / 1000,
    working_set_over_80_samples: wsConservativeOver80Samples,
    working_set_cadvisor_over_80_seconds: wsCadvisorOver80Ms / 1000,
    cgroup_cpu_average_one_core_percent: groupWallMs ? 100 * groupUsec / (groupWallMs * 1000) : null,
    cgroup_cpu_average_quota_percent: groupAvg,
    cgroup_cpu_quota_cores: last?.cgroup_cpu_quota_cores ?? null,
    cgroup_cpu_quota_usec: last?.cgroup_cpu_quota_usec ?? null,
    cgroup_cpu_period_usec: last?.cgroup_cpu_period_usec ?? null,
    cgroup_cpu_nr_periods_delta: nrPeriodsDelta,
    cgroup_cpu_nr_throttled_delta: nrThrottledDelta,
    cgroup_cpu_throttled_usec_delta: throttledUsecDelta,
    cgroup_cpu_throttle_ratio: cpuThrottleRatio,
    foreground_cpu_nr_periods_delta: fgPeriodsDelta,
    foreground_cpu_nr_throttled_delta: fgThrottledDelta,
    foreground_cpu_throttled_usec_delta: fgThrottledUsecDelta,
    foreground_cpu_throttle_ratio: fgCpuThrottleRatio,
    memory_events_max_delta: memMaxDelta,
    memory_events_oom_delta: memOomDelta,
    memory_events_oom_kill_delta: memOomKillDelta,
    memory_events_high_delta: memHighDelta,
    memory_events_low_delta: memLowDelta,
    memory_events_zero_gate: memoryEventsZeroGate,
    psi_peaks: {
     cpu_some_avg10_max: psiCpu.someAvg10Max,
     cpu_full_avg10_max: psiCpu.fullAvg10Max,
     cpu_some_total_delta_usec: deltaTotal(psiCpu.someFirstTotal, psiCpu.someLastTotal),
     cpu_full_total_delta_usec: deltaTotal(psiCpu.fullFirstTotal, psiCpu.fullLastTotal),
     memory_some_avg10_max: psiMem.someAvg10Max,
     memory_full_avg10_max: psiMem.fullAvg10Max,
     memory_some_total_delta_usec: deltaTotal(psiMem.someFirstTotal, psiMem.someLastTotal),
     memory_full_total_delta_usec: deltaTotal(psiMem.fullFirstTotal, psiMem.fullLastTotal),
     io_some_avg10_max: psiIo.someAvg10Max,
     io_full_avg10_max: psiIo.fullAvg10Max,
     io_some_total_delta_usec: deltaTotal(psiIo.someFirstTotal, psiIo.someLastTotal),
     io_full_total_delta_usec: deltaTotal(psiIo.fullFirstTotal, psiIo.fullLastTotal),
    },
    disk_free_min_bytes: minDisk,
    identity_changed: identityChanged,
    counter_regressed: counterRegressed,
    oom_seen: oom,
    complete_24h_evidence: complete,
    local_resource_gate: complete && avg! < 70 && groupAvg !== null && groupAvg < 70 && workingSetConservativeMax <= 0.8 && memoryEventsZeroGate && minMemory! >= 0.2 && minDisk! >= 4.5 * 1024 ** 3,
    not_covered: ['NAS budget', 'voice A/B', 'maintenance backlog', 'external service restart counters'],
   };
  },
 };
}
