import dns from 'node:dns';
import net from 'node:net';

// P1-0 & P2-2 (2026-12-11):
// 1. 阿里云香港大脑机公网无 IPv6 出口：仅设 ipv4first 仍会被 Node 20+/22 默认开启的
//    net.Socket Happy-Eyeballs (autoSelectFamily=true) 在冷连接时交错探测 AAAA 导致长尾抖动。
//    同时锁定 ipv4first + setDefaultAutoSelectFamily(false) 彻底封死 IPv6 探测。
// 2. Node 22 内置 fetch (undici) 默认 keepAliveTimeout 仅 4s，儿童多轮对话思考停顿普遍 5~25s，
//    导致每轮重新走跨海 TLS 握手。通过预取消本地空请求触发内置 undici 懒加载后，
//    将全局连接池保活提升至 60s（零外部 npm 依赖，异常静默回退默认池）。
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // ignore on runtimes without setDefaultResultOrder
}
try {
  net.setDefaultAutoSelectFamily?.(false);
} catch {
  // ignore on runtimes without setDefaultAutoSelectFamily
}

const UNDICI_GLOBAL_DISPATCHER = Symbol.for('undici.globalDispatcher.1');
let tunePromise: Promise<boolean> | null = null;

export function tuneGlobalUndiciPool(opts?: {
  keepAliveTimeout?: number;
  keepAliveMaxTimeout?: number;
  connections?: number;
}): Promise<boolean> {
  if (tunePromise) return tunePromise;
  tunePromise = (async () => {
    try {
      const g = globalThis as Record<symbol, unknown>;
      if (!g[UNDICI_GLOBAL_DISPATCHER] && typeof fetch === 'function') {
        const ac = new AbortController();
        ac.abort();
        await fetch('http://127.0.0.1:1/', { signal: ac.signal }).catch(() => {});
      }
      const current = g[UNDICI_GLOBAL_DISPATCHER] as
        | { constructor?: new (o: Record<string, unknown>) => unknown; close?: () => Promise<unknown> }
        | undefined;
      if (!current || typeof current.constructor !== 'function' || current.constructor === Object) {
        return false;
      }
      const next = new current.constructor({
        keepAliveTimeout: opts?.keepAliveTimeout ?? 60_000,
        keepAliveMaxTimeout: opts?.keepAliveMaxTimeout ?? 120_000,
        connections: opts?.connections ?? 64,
      });
      g[UNDICI_GLOBAL_DISPATCHER] = next;
      await current.close?.().catch(() => {});
      return true;
    } catch {
      return false;
    }
  })();
  return tunePromise;
}

void tuneGlobalUndiciPool();

export interface UpstreamPrewarmTarget {
  name: string;
  url: string;
  apiKey?: string;
}

const DEFAULT_PREWARM_COOLDOWN_MS = 35_000;
const DEFAULT_PREWARM_TIMEOUT_MS = 2_000;
const lastWarmedAtByOrigin = new Map<string, number>();
const inflightByOrigin = new Map<string, Promise<boolean>>();

export function resetUpstreamPrewarmStateForTest(): void {
  lastWarmedAtByOrigin.clear();
  inflightByOrigin.clear();
}

export function buildDefaultUpstreamPrewarmTargets(
  env: NodeJS.ProcessEnv = process.env,
): UpstreamPrewarmTarget[] {
  const targets: UpstreamPrewarmTarget[] = [];
  const trimSlash = (u: string) => u.trim().replace(/\/+$/, '');

  const dsKey = env.DEEPSEEK_API_KEY?.trim();
  if (dsKey) {
    const base = trimSlash(env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1');
    targets.push({ name: 'deepseek', url: `${base}/models`, apiKey: dsKey });
  }
  const volcKey = env.VOLC_LLM_API_KEY?.trim();
  if (volcKey) {
    const base = trimSlash(env.VOLC_LLM_BASE_URL || 'https://ark.cn-beijing.volces.com/api/coding/v3');
    targets.push({ name: 'volc', url: `${base}/models`, apiKey: volcKey });
  }
  const sfKey = env.SILICONFLOW_API_KEY?.trim();
  if (sfKey) {
    const base = trimSlash(env.SILICONFLOW_BASE_URL || 'https://api.siliconflow.cn/v1');
    targets.push({ name: 'siliconflow', url: `${base}/models`, apiKey: sfKey });
  }
  return targets;
}

/**
 * P2-2 (2026-12-11): 在设备进房签票/预热窗口异步完成主备双路 LLM 与知识向量网关的零 token TLS 建连预热。
 * 必须完整消费响应体 (arrayBuffer) 使 undici 将底层 TLS Socket 归还到 60s 全局保活池；
 * 带 35s 同源冷却与并发去重，静默吞掉超时/网络异常，绝不阻塞主链路或打印任何凭据。
 */
export async function prewarmUpstreamPools(opts?: {
  cooldownMs?: number;
  timeoutMs?: number;
  force?: boolean;
  targets?: UpstreamPrewarmTarget[];
}): Promise<number> {
  await tuneGlobalUndiciPool().catch(() => false);
  const cooldownMs = opts?.cooldownMs ?? DEFAULT_PREWARM_COOLDOWN_MS;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PREWARM_TIMEOUT_MS;
  const targets = opts?.targets ?? buildDefaultUpstreamPrewarmTargets();
  if (targets.length === 0) return 0;

  const now = Date.now();
  const tasks = targets.map(async (t): Promise<boolean> => {
    let originKey = t.url;
    try {
      originKey = new URL(t.url).origin;
    } catch {
      return false;
    }
    if (!opts?.force) {
      const prev = lastWarmedAtByOrigin.get(originKey);
      if (prev !== undefined && now - prev < cooldownMs) {
        return false;
      }
    }
    const existing = inflightByOrigin.get(originKey);
    if (existing) return existing;

    const p = (async () => {
      try {
        const headers: Record<string, string> = {};
        if (t.apiKey) headers.Authorization = `Bearer ${t.apiKey}`;
        const res = await fetch(t.url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
        await res.arrayBuffer();
        await new Promise<void>((r) => setImmediate(r));
        lastWarmedAtByOrigin.set(originKey, Date.now());
        return true;
      } catch {
        return false;
      } finally {
        inflightByOrigin.delete(originKey);
      }
    })();
    inflightByOrigin.set(originKey, p);
    return p;
  });

  const results = await Promise.all(tasks);
  return results.filter(Boolean).length;
}
