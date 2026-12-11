import dns from 'node:dns';

// P1-0 (2026-12-11):
// 1. 阿里云香港大脑机公网无 IPv6 出口，但 AAAA 解析优先会触发 ~250ms/host 的 Happy-Eyeballs 黑洞超时
//    （冷话轮 SiliconFlow + DeepSeek 串行白等 ~500ms，也是 companion-kg no-vector 与 llm-extract 超时的主因）。
//    全局锁定 ipv4first 彻底消除 IPv6 首包黑洞。
// 2. Node 22 内置 fetch (undici) 默认 keepAliveTimeout 仅 4s，儿童多轮对话思考停顿普遍 5~25s，
//    导致每轮重新走跨海 TLS 握手。通过预取消本地空请求触发内置 undici 懒加载后，
//    将全局连接池保活提升至 60s（零外部 npm 依赖，异常静默回退默认池）。
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // ignore on runtimes without setDefaultResultOrder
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
