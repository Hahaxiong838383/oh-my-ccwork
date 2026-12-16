/** Independent cgroup v2 resource sampler for T5 external-loadgen mode. Runs outside the SUT event loop and cgroup. */
import assert from 'node:assert/strict';
import {appendFileSync,existsSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {sampleSystemAndCgroupV2} from './storage-load-resources.js';

function writeJsonAtomic(filePath: string, value: unknown, mode = 0o600) {
 const tmp = `${filePath}.${process.pid}.tmp`;
 writeFileSync(tmp, JSON.stringify(value, null, 2), { mode });
 renameSync(tmp, filePath);
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export type ResourceSamplerOptions = {
 cgroupDir: string;
 cgroupLabel?: string;
 outFile: string;
 root?: string;
 diskPath?: string;
 intervalMs?: number;
 readyFile?: string;
 stopFile?: string;
 doneFile?: string;
 receiverPid?: number;
 waitLoadgenRequest?: boolean;
 readyTimeoutMs?: number;
 once?: boolean;
 forceLinuxMock?: {
  readFile: (path: string) => string;
  readOptional?: (path: string) => string | null;
  statfs: (path: string) => { bavail: number | bigint; bsize: number | bigint };
 };
};

export function deriveCgroupLabel(cgroupDir: string): string {
 const norm = resolve(cgroupDir);
 const prefix = '/sys/fs/cgroup';
 if (norm === prefix) return '/';
 if (norm.startsWith(prefix + '/')) return norm.slice(prefix.length);
 return norm.startsWith('/') ? norm : '/' + norm;
}

export async function runResourceSampler(opts: ResourceSamplerOptions) {
 const intervalMs = opts.intervalMs ?? 1000;
 assert(Number.isSafeInteger(intervalMs) && intervalMs >= 20 && intervalMs <= 60000, 'invalid sampler interval_ms');
 const root = opts.root ? resolve(opts.root) : undefined;
 const waitRequest = opts.waitLoadgenRequest ?? Boolean(root);
 const envReadyTimeout = Number(process.env.T5_EXTERNAL_READY_TIMEOUT_MS ?? 120_000);
 const readyTimeoutMs = opts.readyTimeoutMs ?? (Number.isSafeInteger(envReadyTimeout) && envReadyTimeout >= 1000 ? envReadyTimeout : 120_000);
 let receiverPid = opts.receiverPid ?? 0;

 if (root && waitRequest) {
  const reqPath = join(root, 'loadgen-request.json');
  const failPath = join(root, 'FAILURE.json');
  const deadline = Date.now() + readyTimeoutMs;
  while (!existsSync(reqPath)) {
   if (existsSync(failPath)) throw new Error('sampler aborted: FAILURE.json detected before loadgen-request.json');
   assert(Date.now() < deadline, `sampler timed out waiting for ${reqPath}`);
   await sleep(100);
  }
  const req = JSON.parse(readFileSync(reqPath, 'utf8'));
  if (Number.isSafeInteger(req.receiver_pid) && req.receiver_pid > 0) receiverPid = req.receiver_pid;
 }

 const cgroupDir = resolve(opts.cgroupDir);
 const cgroupLabel = opts.cgroupLabel ?? deriveCgroupLabel(cgroupDir);
 const outFile = resolve(opts.outFile);
 const diskPath = resolve(opts.diskPath ?? root ?? '.');
 const readyFile = opts.readyFile ? resolve(opts.readyFile) : root ? join(root, 'sampler-ready.json') : undefined;
 const stopFile = opts.stopFile ? resolve(opts.stopFile) : root ? join(root, 'sampler-stop.json') : undefined;
 const doneFile = opts.doneFile ? resolve(opts.doneFile) : root ? join(root, 'sampler-done.json') : undefined;
 const failFile = root ? join(root, 'FAILURE.json') : undefined;

 if (readyFile) {
  writeJsonAtomic(readyFile, {
   pid: process.pid,
   cgroup_dir: cgroupDir,
   cgroup_label: cgroupLabel,
   out_file: outFile,
   interval_ms: intervalMs,
   started_at_ms: Date.now(),
  });
 }

 let stopping = false;
 const onSignal = () => { stopping = true; };
 process.on('SIGTERM', onSignal);
 process.on('SIGINT', onSignal);

 const t0 = performance.now();
 let samples = 0;

 const collectOnce = () => {
  const nowMono = performance.now() - t0;
  const at = Date.now();
  let sample: Record<string, unknown>;
  if (opts.forceLinuxMock || process.platform === 'linux') {
   if (!opts.forceLinuxMock && !existsSync(cgroupDir)) {
    sample = {
     supported: false,
     platform: process.platform,
     reason: `cgroup directory unavailable: ${cgroupDir}`,
     cgroup: cgroupLabel,
     monotonic_ms: nowMono,
     at,
     sampler_pid: process.pid,
    };
   } else {
    try {
     const raw = sampleSystemAndCgroupV2({
      cgroupDir,
      cgroupLabel,
      diskPath,
      pid: receiverPid,
      readFile: opts.forceLinuxMock?.readFile,
      readOptional: opts.forceLinuxMock?.readOptional,
      statfs: opts.forceLinuxMock?.statfs,
     });
     sample = { ...raw, monotonic_ms: nowMono, at, sampler_pid: process.pid };
    } catch (err: any) {
     if (err && (err.code === 'ENOENT' || err.code === 'ENODEV')) {
      sample = {
       supported: false,
       platform: process.platform,
       reason: `cgroup disappeared during sampling (${err.code}): ${cgroupDir}`,
       cgroup: cgroupLabel,
       monotonic_ms: nowMono,
       at,
       sampler_pid: process.pid,
      };
     } else {
      throw err;
     }
    }
   }
  } else {
   sample = {
    supported: false,
    platform: process.platform,
    reason: 'Linux /proc and cgroup evidence required',
    cgroup: cgroupLabel,
    monotonic_ms: nowMono,
    at,
    sampler_pid: process.pid,
   };
  }
  appendFileSync(outFile, JSON.stringify(sample) + '\n', { mode: 0o600 });
  samples++;
 };

 try {
  collectOnce();
  if (!opts.once) {
   let nextDue = performance.now() + intervalMs;
   while (!stopping) {
    if (stopFile && existsSync(stopFile)) break;
    if (failFile && existsSync(failFile)) break;
    const waitMs = Math.max(0, nextDue - performance.now());
    if (waitMs > 0) await sleep(Math.min(100, waitMs));
    if (stopping || (stopFile && existsSync(stopFile)) || (failFile && existsSync(failFile))) break;
    if (performance.now() >= nextDue) {
     collectOnce();
     nextDue += intervalMs;
     if (nextDue < performance.now() - intervalMs) nextDue = performance.now() + intervalMs;
    }
   }
   // Final boundary sample on clean stop
   collectOnce();
  }
  const summary = { ok: true, pid: process.pid, samples, cgroup_dir: cgroupDir, cgroup_label: cgroupLabel, out_file: outFile, stopped_at_ms: Date.now() };
  if (doneFile) writeJsonAtomic(doneFile, summary);
  return summary;
 } finally {
  process.off('SIGTERM', onSignal);
  process.off('SIGINT', onSignal);
 }
}

function parseCliArgs(argv: string[]): ResourceSamplerOptions {
 const opts: Partial<ResourceSamplerOptions> = {};
 for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  const next = () => {
   const v = argv[++i];
   assert(v !== undefined, `missing value for ${arg}`);
   return v;
  };
  if (arg === '--cgroup') opts.cgroupDir = next();
  else if (arg === '--cgroup-label') opts.cgroupLabel = next();
  else if (arg === '--out') opts.outFile = next();
  else if (arg === '--root') opts.root = next();
  else if (arg === '--disk-path') opts.diskPath = next();
  else if (arg === '--interval-ms') opts.intervalMs = Number(next());
  else if (arg === '--ready-file') opts.readyFile = next();
  else if (arg === '--stop-file') opts.stopFile = next();
  else if (arg === '--done-file') opts.doneFile = next();
  else if (arg === '--receiver-pid') opts.receiverPid = Number(next());
  else if (arg === '--ready-timeout-ms') opts.readyTimeoutMs = Number(next());
  else if (arg === '--no-wait-request') opts.waitLoadgenRequest = false;
  else if (arg === '--once') opts.once = true;
  else throw new Error(`unknown argument: ${arg}`);
 }
 assert(opts.cgroupDir && opts.outFile, 'usage: storage-resource-sampler.ts --cgroup <dir> --out <file> [--root <dir>] [--interval-ms 1000]');
 return opts as ResourceSamplerOptions;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
 const res = await runResourceSampler(parseCliArgs(process.argv.slice(2)));
 console.log(JSON.stringify(res));
}
