// 吐槽 arm 通道（手机端火山 RTC 用）。
// P1-07 Round-7: 全量下沉至 conversationStore SQLite (`feedback_arm_ledger`) 持久化，
// 彻底解决跨进程/PM2 重启/子进程预热退出导致的吐槽开关、已签发代次集合与投机绑定丢失问题，
// 且即使在冻结时钟（mock Date.now）下也保证代次全局严格单调递增不重号。

import { conversationStore } from './conversation-store.js';

const ARM_TTL_MS = 60_000; // arm 后 60s 内的下一轮算吐槽，超时自动失效（防点了不说话永久挂着影响下次正常对话）。

/** 前端点吐槽 → 持久化标记该 accountId 进入吐槽模式（一轮，TTL 兜底），返回全局跨进程唯一单调 arm 代次。 */
export function armFeedback(accountId: string): number {
  return conversationStore.armFeedbackInDb(accountId, ARM_TTL_MS);
}

/** 校验该代次是否真实签发给指定 accountId（跨进程持久化账本，防伪造随机号）。 */
export function isIssuedFeedbackArmGen(accountId: string, gen: number): boolean {
  return conversationStore.isIssuedFeedbackArmGenInDb(accountId, gen);
}

/**
 * 在 /chat/completions 入口只读探测当前有效吐槽代次（不删除）：
 * - 用于投机流装配吐槽人格并通过 X-Xiaoke-Feedback-Gen + feedback_spec_binding 持久化绑定代次；
 * - 用于非投机流先在 SQLite 完成排除墓碑与反馈落库，成功后再标记核销。
 */
export function peekFeedbackArmGen(accountId: string): number | null {
  return conversationStore.peekFeedbackArmGenInDb(accountId);
}

export function peekFeedbackArmed(accountId: string): boolean {
  return peekFeedbackArmGen(accountId) !== null;
}

/**
 * 按请求开始时绑定的 expectedGen 精确消费吐槽开关（幂等跨进程安全）。
 */
export function consumeFeedbackArmByGen(
  accountId: string,
  expectedGen: number,
): { matched: boolean; newlyConsumed: boolean } {
  return conversationStore.consumeFeedbackArmByGenInDb(accountId, expectedGen);
}

/**
 * 兼容旧无代次调用：存在且未过期 → 返回 true 并一次性清除。
 */
export function consumeFeedbackArmed(accountId: string): boolean {
  const gen = peekFeedbackArmGen(accountId);
  if (gen === null) return false;
  return consumeFeedbackArmByGen(accountId, gen).newlyConsumed;
}
