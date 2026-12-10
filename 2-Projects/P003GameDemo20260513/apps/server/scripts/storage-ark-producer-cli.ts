/** Independent external Ark snapshot producer CLI. Runs in LOADGEN cgroup, reading loadgen-request.json. */
import assert from 'node:assert/strict';
import {existsSync,readFileSync,realpathSync,renameSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {runArkProducer} from './storage-ark-producer.mjs';

function writeJsonAtomic(filePath: string, value: unknown) {
 const tmp = `${filePath}.${process.pid}.tmp`;
 writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
 renameSync(tmp, filePath);
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export async function runArkProducerCli(directory: string, opts?: { readyTimeoutMs?: number }) {
 const root = resolve(directory);
 assert(root.includes('p003-t5-') && !root.includes('/server/data'), 'synthetic directory required');
 const envReadyTimeout = Number(process.env.T5_EXTERNAL_READY_TIMEOUT_MS ?? 120_000);
 const readyTimeoutMs = opts?.readyTimeoutMs ?? (Number.isSafeInteger(envReadyTimeout) && envReadyTimeout >= 1000 ? envReadyTimeout : 120_000);
 const reqPath = join(root, 'loadgen-request.json');
 const failPath = join(root, 'FAILURE.json');
 const deadline = Date.now() + readyTimeoutMs;
 while (!existsSync(reqPath)) {
  if (existsSync(failPath)) throw new Error('ark-producer-cli aborted: FAILURE.json detected');
  assert(Date.now() < deadline, `ark-producer-cli timed out waiting for ${reqPath}`);
  await sleep(100);
 }
 const req = JSON.parse(readFileSync(reqPath, 'utf8'));
 assert.equal(req.loadgen, 'external', 'ark-producer-cli requires external loadgen request');
 const realRoot = realpathSync(root);
 const readyFile = req.ark?.ready_file ? resolve(req.ark.ready_file) : join(realRoot, 'ark-producer-ready.json');
 const stopFile = req.ark?.stop_file ? resolve(req.ark.stop_file) : join(realRoot, 'ark-producer-stop.json');
 const progressFile = req.ark?.progress_file ? resolve(req.ark.progress_file) : join(realRoot, 'ark-producer-progress.json');
 const resultFile = req.ark?.result_file ? resolve(req.ark.result_file) : join(realRoot, 'ark-producer-result.json');

 writeJsonAtomic(readyFile, {
  pid: process.pid,
  started_at_ms: Date.now(),
  continuous_ark: Boolean(req.continuous_ark),
 });

 if (!req.continuous_ark) {
  const skipped = { ok: true, skipped: true, rounds: 0, elapsed_ms: 0, stopped: false, producer_pid: process.pid, producer_thread: false };
  writeJsonAtomic(resultFile, skipped);
  return skipped;
 }

 const privateConfig = JSON.parse(readFileSync(resolve(req.tokens_file), 'utf8'));
 let signalStop = false;
 const onSignal = () => { signalStop = true; };
 process.on('SIGTERM', onSignal);
 process.on('SIGINT', onSignal);
 try {
  return await runArkProducer(
   {
    root: realRoot,
    url: req.ark.url,
    brainPid: req.ark.brain_pid,
    receiverPid: req.receiver_pid,
    tokens: privateConfig.tokens,
    startedMs: req.started_ms,
    durationMs: req.ark.duration_ms,
    intervalMs: req.ark.interval_ms,
   },
   {
    producerThread: false,
    resultPath: resultFile,
    shouldStop: () => signalStop || existsSync(stopFile) || existsSync(failPath),
    onRound: (rounds: number) => writeJsonAtomic(progressFile, { rounds, updated_at_ms: Date.now(), pid: process.pid }),
   },
  );
 } finally {
  process.off('SIGTERM', onSignal);
  process.off('SIGINT', onSignal);
 }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
 const arg = process.argv[2] === '--root' ? process.argv[3] : process.argv[2];
 const res = await runArkProducerCli(arg ?? '');
 console.log(JSON.stringify(res));
}
