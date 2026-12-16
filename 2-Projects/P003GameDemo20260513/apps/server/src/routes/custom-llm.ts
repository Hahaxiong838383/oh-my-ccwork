import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import '../net-tuning.js';
import {resolveClock,answerClock,stripClockTurns} from '../tools/clock-query.js';
import {arkConversationPolicy,unfinishedUtterance,createArkControlFilter} from '../ark/language.js';
import {answerArk,arkDirectReplyAllowed} from '../ark/answer.js';
import {arkContext} from '../ark/service.js';
import {isArkStateQuestion,deferArkDirectReply} from '../xiaoke-kb.js';
import {isArkFollowup,stripArkDynamicTurns} from '../ark/memory-policy.js';
import { searchDialogueClarification } from '../tools/search-dialogue-context.js';
import { searchCapabilityBase, searchChatPolicy, createSearchClaimFilter } from '../tools/search-chat-policy.js';
import { searchSettings, searchDeviceAllowed, currentSearchDialogue } from '../tools/search-runtime.js';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { FEEDBACK_PERSONA_SUFFIX } from '../prompts.js';
import { buildAiLiteracyGuide } from '../ai-literacy.js';
import { getDevicePromptConfig, buildDeviceBase, deviceAddendum, deviceIntentProtocol, resolveDeviceIdentity } from '../device-brain-prompt.js';
import { assembleSystemPrompt, buildOnboardingGuide } from '../prompt-orchestrator.js';
import { detectStyleIntent, applyVoiceStyle, previewVoiceStyle, isPureStyleCommand, type StyleIntentKey } from '../style-intent.js';
import { personaTraitEnabled } from '../relation-state-store.js';
import { curriculumKG } from '../curriculum-kg.js';
import { companionKG } from '../companion-kg.js';
import { createGeminiLlmClient, type ChatHistoryTurn } from '../providers/gemini-llm.js';
import { createDeepseekLlmClient } from '../providers/deepseek-llm.js';
import { createMinimaxLlmClient } from '../providers/minimax-llm.js';
import { createRaceLlmClient } from '../providers/race-llm.js';
import { verifyAuthToken } from '../auth-jwt.js';
import { localAudioStore } from '../local-audio-store.js';
import { profileStore, needsOnboarding } from '../profile-store.js';
import { extractOnboarding } from '../onboarding-extractor.js';
import { ensureDeviceProfile, extractAndPersist } from '../memory-extractor.js';
import { resolveExtractLlmStrict, type ResolvedExtractLlm } from '../llm-extract.js';
import { memoryItemStore } from '../memory-item-store.js';
import * as extractScheduler from '../extract-scheduler.js';
import {
  conversationStore,
  isCompatibleGeneratedLineage,
  isValidTurnKey,
  pickBetterGeneratedText,
  stripUnspokenStageDirectionsForHistory,
  type TurnLedgerState,
} from '../conversation-store.js';
import { createParenFilter } from '../paren-filter.js';
import { createExitMarkerStripper } from '../exit-intent.js';
import { buildKnowledgeRecall,answerArkResourceUse } from '../xiaoke-kb.js';
import { feedbackStore } from '../feedback-store.js';
import { consumeFeedbackArmByGen, isIssuedFeedbackArmGen, peekFeedbackArmGen } from '../feedback-arm.js';
import { getPromptOverride } from '../rtc-prompt-override.js';

/**
 * 火山 RTC 实时对话「CustomLLM」回调端点（docs/34 D 方案）。
 *
 * 火山 AIGC-RTC Server 把 ASR 转出的文本 + 对话历史，以 **OpenAI ChatCompletion 格式** POST 到此端点，
 * 我们以 **SSE 流**（text/event-stream + data:[DONE]）返回小可的回复；火山再把文本送 TTS 播给孩子。
 * 即：火山只当「语音 I/O + 编排管道」，**小可的大脑（内置世界观 + AI 安全基座 + 课程护栏 + AI 启蒙 + 自己的 LLM）全留在这里**。
 *
 * 与 WS pipeline 复用同一套大脑常量/函数（ARK_WORLDVIEW_BASE / AI_SAFETY_BASELINE / assembleSystemPrompt /
 * curriculumKG / buildAiLiteracyGuide / streamChat），避免两条入口人设漂移。
 *
 * ⚠️ 待 docs/35 解决：会话 ↔ 记忆映射。火山回调默认不带我们的 accountId/session，
 *    故记忆注入(meta/auth)暂为 null（匿名 + 内置世界观）。落地时拟由 StartVoiceChat 给本端点 Url 带 token/query 透传身份。
 */
const customLlmRoute = new Hono();

type OpenAiMessage = { role: string; content: unknown };

/** OpenAI content 可能是 string 或 content-parts 数组；火山 ASR 出的是纯文本，这里兜底两种形态。 */
function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part
          ? String((part as { text: unknown }).text ?? '')
          : '',
      )
      .join('');
  }
  return content == null ? '' : String(content);
}

function verifyCustomLlmApiKey(authHeader: string | undefined): boolean {
  const requiredKey = process.env.CUSTOM_LLM_API_KEY?.trim();
  if (!requiredKey) return true;
  const wanted = `Bearer ${requiredKey}`;
  const got = (authHeader ?? '').trim().replace(/^bearer\s+/i, 'Bearer ');
  if (Buffer.byteLength(got) !== Buffer.byteLength(wanted)) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(wanted));
}

// P1-07 Round-7: 投机请求吐槽代次绑定全量下沉至 conversationStore SQLite (`feedback_spec_binding`)，
// 确保子进程预热退出或跨进程负载均衡后，结算进程仍能精确读取绑定代次。
function bindSpeculativeFeedbackState(accountId: string, specReqId: string, gen: number): void {
  conversationStore.bindSpecFeedbackStateInDb(accountId, specReqId, gen);
}

function lookupSpeculativeFeedbackState(accountId: string, specReqId: string): number | null {
  return conversationStore.lookupSpecFeedbackStateInDb(accountId, specReqId);
}

function clearSpeculativeFeedbackState(accountId: string, specReqId: string, gen: number): void {
  conversationStore.clearSpecFeedbackStateInDb(accountId, specReqId, gen);
}

/**
 * 解析客户端显式回传的 feedback_gen 状态：
 * - 0 / "0" -> { explicit: true, gen: 0 }（发起时刻明确未开启吐槽，禁止任何回退）
 * - 正整数 -> { explicit: true, gen: N }（发起时刻绑定的吐槽代次 N）
 * - 未传 / null -> { explicit: false, gen: null }
 */
function parseExplicitFeedbackState(raw: unknown): { explicit: boolean; gen: number | null } {
  if (raw === 0 || (typeof raw === 'string' && raw.trim() === '0')) {
    return { explicit: true, gen: 0 };
  }
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
    return { explicit: true, gen: raw };
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isSafeInteger(n) && n > 0) return { explicit: true, gen: n };
  }
  return { explicit: false, gen: null };
}

function verifyOnboardingWindowIntact(
  accountId: string,
  snap: Array<{ role: 'user' | 'assistant'; content: string; id: string }>,
): boolean {
  if (!snap.length) return false;
  return snap.every((t) => {
    const live = conversationStore.getById(t.id);
    return (
      live !== null &&
      live.account_id === accountId &&
      live.role === t.role &&
      !live.memory_excluded &&
      live.text === t.content
    );
  });
}

function launchPreparedOnboardingExtraction(
  accountId: string,
  liveProfile: ReturnType<typeof profileStore.getProfile>,
  snap1: Array<{ role: 'user' | 'assistant'; content: string; id: string }> | null,
  anchorUserId: string | undefined,
  fallbackHistory: Array<{ role: 'user' | 'assistant'; content: string }>,
  userText: string,
  llmConfig?: ResolvedExtractLlm,
): void {
  if (!needsOnboarding(liveProfile)) return;
  if (anchorUserId && (!snap1 || !snap1.some((t) => t.role === 'user'))) return;
  const input1 = snap1
    ? snap1.map((t) => ({ role: t.role, content: t.content }))
    : [...fallbackHistory, { role: 'user' as const, content: userText }];

  void (async () => {
    let patch = await extractOnboarding(input1, liveProfile, { llmConfig });
    if (snap1) {
      if (!verifyOnboardingWindowIntact(accountId, snap1)) {
        // P2-04 Round-5: 抽取期间历史窗口任意消息被撤回/排除/截断 → 重建最新可信窗口重抽一次，再次变化则直接丢弃
        if (anchorUserId) {
          const liveAnchor = conversationStore.getById(anchorUserId);
          if (!liveAnchor || liveAnchor.memory_excluded || liveAnchor.account_id !== accountId) return;
        }
        const snap2 = conversationStore.buildVerifiedMemoryWindow(accountId, 16);
        if (!snap2.some((t) => t.role === 'user')) return;
        const refreshedProfile = profileStore.getProfile(accountId);
        if (!needsOnboarding(refreshedProfile)) return;
        patch = await extractOnboarding(
          snap2.map((t) => ({ role: t.role, content: t.content })),
          refreshedProfile,
          { llmConfig },
        );
        if (!patch || !verifyOnboardingWindowIntact(accountId, snap2)) return;
      }
    } else if (anchorUserId) {
      const liveAnchor = conversationStore.getById(anchorUserId);
      if (!liveAnchor || liveAnchor.memory_excluded || liveAnchor.account_id !== accountId) return;
    }
    if (!patch) return;
    console.log(`[custom-llm][onboarding] account=${accountId} patch=${JSON.stringify(patch)}`);
    profileStore.upsertBasics(accountId, patch);
  })().catch(() => {});
}

/**
 * P1-07 Round-7: 严格反馈落库（不吞 SQLITE_BUSY 等数据库异常）：
 * 必须在 feedbackStore.add 成功后才调用 markFeedbackGenRecorded 置 1；
 * 若中途抛错则向上冒泡返回 HTTP 500，由客户端重试并通过 dedup_key 保证 100% 幂等不丢不重。
 */
function recordRtcFeedbackStrict(accountId: string, userText: string, dedupKey: string): void {
  if (!accountId || !userText.trim()) return;
  const profile = profileStore.getProfile(accountId);
  feedbackStore.add({
    session_id: accountId,
    turn_id: Math.floor(Date.now() / 1000),
    source: 'rtc',
    nickname: profile?.nickname ?? '',
    gender: profile?.gender ?? '',
    age: '',
    scene_id: null,
    text: userText,
    ip_hash: '',
    account_id: accountId,
    dedup_key: dedupKey,
  });
  console.log(`[custom-llm][feedback] 落库 account=${accountId} dedup=${dedupKey} text=${userText.slice(0, 30)}`);
}

function reconcileTurnMemoryAndAck(
  accountId: string,
  turnKey: unknown,
  opts: {
    state?: TurnLedgerState;
    spokenText?: string;
    generatedText?: string | null;
    userId?: string;
    assistantId?: string;
    stateSeq: number;
  },
): number {
  const histIds = conversationStore.listTurnHistoricalMsgIds(accountId, turnKey);
  const liveIds = conversationStore.getTurnLiveMsgIds(accountId, turnKey);
  const allUserIds = Array.from(new Set([...(opts.userId ? [opts.userId] : []), ...histIds.userIds]));
  const allAssistantIds = Array.from(new Set([...(opts.assistantId ? [opts.assistantId] : []), ...histIds.assistantIds]));
  const deletedUserIds = allUserIds.filter((id) => id !== liveIds.liveUserId);
  const deletedAssistantIds = allAssistantIds.filter((id) => id !== liveIds.liveAssistantId);
  let retractedMemory = 0;
  if (opts.state === 'truncated') {
    const activeAsstId = liveIds.liveAssistantId ?? opts.assistantId;
    if (activeAsstId && activeAsstId === liveIds.liveAssistantId) {
      retractedMemory += memoryItemStore.retractInvalidatedAssistantQuotes(
        accountId,
        activeAsstId,
        opts.spokenText ?? '',
        opts.generatedText ?? null,
      );
    }
    if (deletedUserIds.length || deletedAssistantIds.length) {
      retractedMemory += memoryItemStore.retractBySourceMsgIds(
        accountId,
        [...deletedUserIds, ...deletedAssistantIds],
        'spec_alias_merge',
      );
    }
  } else if (opts.state === 'completed') {
    if (deletedUserIds.length || deletedAssistantIds.length) {
      retractedMemory += memoryItemStore.retractBySourceMsgIds(
        accountId,
        [...deletedUserIds, ...deletedAssistantIds],
        'spec_alias_merge',
      );
    }
  } else if (opts.state === 'deleted_unheard') {
    if (deletedUserIds.length) {
      retractedMemory += memoryItemStore.retractBySourceMsgIds(
        accountId,
        deletedUserIds,
        'spec_alias_merge',
      );
    }
    if (allAssistantIds.length) {
      retractedMemory += memoryItemStore.retractBySourceMsgIds(
        accountId,
        allAssistantIds,
        'spoken_truncate_unheard',
      );
    }
  } else if (opts.state === 'retracted') {
    if (allUserIds.length || allAssistantIds.length) {
      retractedMemory += memoryItemStore.retractBySourceMsgIds(
        accountId,
        [...allUserIds, ...allAssistantIds],
        'search_handoff_retract',
      );
    }
  } else if (opts.state === 'excluded_feedback') {
    if (allUserIds.length || allAssistantIds.length) {
      retractedMemory += memoryItemStore.retractBySourceMsgIds(
        accountId,
        [...allUserIds, ...allAssistantIds],
        'excluded_feedback',
      );
    }
  }
  if (opts.stateSeq > 0) {
    conversationStore.ackTurnMemoryReconciled(accountId, turnKey, opts.stateSeq);
  }
  return retractedMemory;
}

customLlmRoute.post('/chat/completions', async (c) => {
  const requestStarted = performance.now();
  // P1-4b (2026-12-11): rust-worker 投机预热请求带 X-Xiaoke-Speculative: 1。
  // 投机流在未命中被取消时绝不落 conversation.db、绝不触发记忆/onboarding 抽取、绝不消费一次性吐槽开关，
  // 且客户端断开时立即 abort 上游双路 LLM；真正命中播完后由 worker 回调 /internal/speculative-persist 补落库。
  const isSpeculative = c.req.header('x-xiaoke-speculative') === '1';
  const rawTurnKey = c.req.header('x-xiaoke-turn-key')?.trim() ?? '';
  const rawSpecReqId = c.req.header('x-xiaoke-spec-id')?.trim() ?? '';
  // 可选鉴权：配了 CUSTOM_LLM_API_KEY 就校验 Bearer（须与火山 CustomLLM.APIKey 一致）；未配则放行（本地验证方便）。
  if (!verifyCustomLlmApiKey(c.req.header('authorization'))) {
    return c.json({ error: { message: 'unauthorized', type: 'invalid_request_error' } }, 401);
  }
  if (rawTurnKey && !isValidTurnKey(rawTurnKey)) {
    return c.json({ error: { message: 'invalid x-xiaoke-turn-key', type: 'invalid_request_error' } }, 400);
  }
  if (rawSpecReqId && !isValidTurnKey(rawSpecReqId)) {
    return c.json({ error: { message: 'invalid x-xiaoke-spec-id', type: 'invalid_request_error' } }, 400);
  }

  let body: { messages?: OpenAiMessage[]; model?: string; search_dialogue_context?: unknown };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: { message: 'invalid json body' } }, 400);
  }

  const messages = Array.isArray(body.messages) ? body.messages : [];
  const chat = messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  const lastUserIdx = chat.map((m) => m.role).lastIndexOf('user');
  const userText = lastUserIdx >= 0 ? extractText(chat[lastUserIdx]!.content) : '';
  const rawHistory: ChatHistoryTurn[] = chat
    .slice(0, Math.max(lastUserIdx, 0))
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: extractText(m.content) }));

  const dynamicArk = isArkStateQuestion(userText) || isArkFollowup(userText,rawHistory);
  const history = unfinishedUtterance(userText) ? [] : stripArkDynamicTurns(stripClockTurns(rawHistory));

  // 复用与 WS pipeline 同一个大脑：内置世界观 + AI 安全基座 + 课程护栏 + AI 启蒙门控 + 尾部人设锚点。
  curriculumKG.load();
  const curriculumGuardrail = curriculumKG.buildGuardrail(userText);
  const aiLiteracyGuide = buildAiLiteracyGuide(userText);
  // 从回调 Url 的 ?token= 拿登录态 → accountId → 注入这个孩子的 profile 记忆（昵称/年龄/兴趣/近况/方舟经历）。
  // 无 token / 无效 token → authContext=null → 降级匿名（仅世界观，无个性化记忆）。
  // ?room=sn-<SN>-<ts>（rust worker 传）→ per-device 身份路由：按 SN 反查该设备 brain 账号（多设备防串号）。
  const roomQuery = (c.req.query('room') ?? '').trim();
  const isSnRoom = /^sn-(BJP003\d{14})-\d+$/.test(roomQuery);
  const workerAuth = await verifyAuthToken(c.req.query('token'));
  const resolvedAuth = resolveDeviceIdentity(workerAuth, roomQuery);
  const authContext =
    isSnRoom && (workerAuth?.role !== 'device' || resolvedAuth?.role !== 'device')
      ? null
      : resolvedAuth;
  // turn_key 仅对已认证的真实设备会话启用
  const turnKey = workerAuth?.role === 'device' && authContext?.role === 'device' ? rawTurnKey : '';
  // per-device prompt 配置（Worker Brain 编辑 tab）：设备账号可 override 世界观 / 追加规则；
  // 非设备账号（Web 家长）/异常 → null → base 即默认世界观 + 安全基座（buildDeviceBase 与运营台预览同源）。
  const deviceCfg = authContext ? getDevicePromptConfig(authContext.accountId) : null;
  const base = buildDeviceBase(deviceCfg);
  const profile = authContext ? profileStore.getProfile(authContext.accountId) : null;
  // 工作台「实时对话」双模式（?session=roomId）：用工作台调好的 composed prompt 作 systemPrompt，看 prompt 真实效果。
  // 它自带变量/世界观/场景，故不叠加记忆/onboarding/召回，也不触发 onboarding 抽取（不污染真实 profile）。
  const overridePrompt = getPromptOverride(c.req.query('session'));
  // P1-07 Round-5: 吐槽模式按请求发起时刻的唯一请求 ID + arm 代次精确绑定（gen=0 显式表示无吐槽，gen>0 表示绑定代次）：
  // 1) 投机预热轮（isSpeculative）只读探测 fbGen，无条件通过 X-Xiaoke-Feedback-Gen（0 或 N）与 (accountId, specReqId) 5min 绑定表回传；
  // 2) 非投机真实轮先在 SQLite 提交 excluded_feedback 墓碑，成功后再按代次消费开关（若 SQLITE_BUSY 抛错则 500 不丢开关，重试照常排除）。
  // P1-07 Round-9:
  // 1) 纯空白用户消息（!userText.trim()）绝不探测、认领、绑定或核销吐槽开关，保持开关留给用户下一句真实语音；
  // 2) 非投机真实轮通过单事务原子方法 resolveOrClaimLiveFeedbackForTurn 在 BEGIN IMMEDIATE 内一次性完成「已有认领恢复 / 新开关探测认领」，
  //    彻底消除同 turn_key 并发交错时请求 A 在事务外先读空再落回普通对话的竞态；
  // 3) 仅在非空吐槽真正写入 feedbackStore 成功后才标记 feedback_recorded=1 与核销开关！
  const hasNonEmptyUserText = userText.trim().length > 0;
  let alreadyTurnExcluded = false;
  let fbGen: number | null = null;
  let fbAlreadyRecorded = false;
  let fbClaimedNew = false;
  let nonSpecClaimKey = '';
  const specTurnConflictInChat = Boolean(
    authContext &&
      turnKey &&
      rawSpecReqId &&
      conversationStore.hasSpecRealTurnKeyConflict(authContext.accountId, turnKey, rawSpecReqId),
  );
  if (authContext && hasNonEmptyUserText) {
    if (isSpeculative) {
      if (specTurnConflictInChat) {
        fbGen = null;
      } else {
        alreadyTurnExcluded = Boolean(turnKey) && conversationStore.isTurnExcludedFeedback(authContext.accountId, turnKey);
        const existingTurnClaim =
          turnKey || rawSpecReqId
            ? conversationStore.findClaimedFeedbackGenForTurn(
                authContext.accountId,
                turnKey,
                rawSpecReqId,
                Boolean(turnKey),
              )
            : null;
        const existingSpecState = rawSpecReqId ? lookupSpeculativeFeedbackState(authContext.accountId, rawSpecReqId) : null;
        const existingTurnDecision = turnKey ? conversationStore.lookupTurnFeedbackDecision(authContext.accountId, turnKey) : null;
        if (existingTurnClaim) {
          fbGen = existingTurnClaim.gen;
        } else if (existingSpecState !== null) {
          fbGen = existingSpecState > 0 ? existingSpecState : null;
        } else if (existingTurnDecision !== null) {
          fbGen = existingTurnDecision > 0 ? existingTurnDecision : null;
        } else {
          fbGen = !alreadyTurnExcluded ? peekFeedbackArmGen(authContext.accountId) : null;
        }
      }
    } else if (specTurnConflictInChat) {
      fbGen = null;
    } else {
      nonSpecClaimKey = turnKey || `chat\t${randomUUID()}`;
      try {
        const resolved = conversationStore.resolveOrClaimLiveFeedbackForTurn(
          authContext.accountId,
          nonSpecClaimKey,
          turnKey,
        );
        alreadyTurnExcluded = resolved.status === 'already_excluded';
        fbGen = resolved.gen;
        fbClaimedNew = resolved.status === 'claimed_new';
        fbAlreadyRecorded = resolved.feedbackRecorded;
      } catch (e) {
        console.log(`[custom-llm][feedback] 原子恢复/认领失败，返回 500 待重试: ${(e as Error)?.message ?? e}`);
        return c.json({ error: { message: 'feedback_claim_failed' } }, 500);
      }
    }
  }
  const isFeedback = Boolean(authContext && hasNonEmptyUserText && (alreadyTurnExcluded || fbGen !== null));
  if (authContext) {
    const headerGen = fbGen ?? 0;
    c.header('x-xiaoke-feedback-gen', String(headerGen));
    // P1-07-A Round-10: 纯空白投机请求严禁写入或覆盖 feedback_spec_binding（保护同 spec_req_id 已绑定的有效代次）
    if (isSpeculative && rawSpecReqId && hasNonEmptyUserText && !specTurnConflictInChat) {
      try {
        bindSpeculativeFeedbackState(authContext.accountId, rawSpecReqId, headerGen);
      } catch (e) {
        console.log(`[custom-llm][feedback] spec bind 失败: ${(e as Error)?.message ?? e}`);
        return c.json({ error: { message: 'feedback_spec_bind_failed' } }, 500);
      }
    }
  }
  if (!isSpeculative && isFeedback && authContext) {
    try {
      if (turnKey) {
        const fb = conversationStore.markTurnExcludedFeedback(authContext.accountId, turnKey, rawSpecReqId);
        if (fb.needsMemoryReconcile) {
          reconcileTurnMemoryAndAck(authContext.accountId, turnKey, {
            state: 'excluded_feedback',
            userId: fb.userId,
            assistantId: fb.assistantId,
            stateSeq: fb.stateSeq,
          });
        }
      }
      if (fbGen !== null && hasNonEmptyUserText) {
        if (!fbAlreadyRecorded) {
          recordRtcFeedbackStrict(authContext.accountId, userText, `${authContext.accountId}:fbgen:${fbGen}`);
        }
        if (nonSpecClaimKey) {
          conversationStore.markFeedbackGenRecorded(authContext.accountId, fbGen, nonSpecClaimKey);
        }
        consumeFeedbackArmByGen(authContext.accountId, fbGen);
        if (rawSpecReqId) {
          clearSpeculativeFeedbackState(authContext.accountId, rawSpecReqId, fbGen);
        }
      }
    } catch (e) {
      if (fbClaimedNew && !turnKey && fbGen !== null && nonSpecClaimKey) {
        try {
          conversationStore.unclaimFeedbackGenIfUnrecorded(authContext.accountId, fbGen, nonSpecClaimKey);
        } catch {
          /* ignore */
        }
      }
      console.log(`[custom-llm][feedback] 写排除墓碑或反馈落盘失败，保留认领待重试: ${(e as Error)?.message ?? e}`);
      return c.json({ error: { message: 'feedback_exclude_persist_failed' } }, 500);
    }
  }
  const clock = process.env.P003_CLOCK_ENABLED !== '0' && !overridePrompt && !isFeedback && workerAuth?.role === 'device' && authContext?.role === 'device'
    ? resolveClock(userText,rawHistory.filter(t=>t.role==='user').map(t=>t.content)) : null;
  // 投机只预览，正式轮在组装 prompt 前切档。纯口令与报时共用直接回复。
  let styleAnswer = '';
  let stylePrefix = '';
  let previewStyle: StyleIntentKey | undefined;
  if (!clock && !overridePrompt && !isFeedback && !specTurnConflictInChat && authContext?.role === 'device' && personaTraitEnabled(authContext.accountId)) {
    const hit = detectStyleIntent(userText);
    if (hit) {
      const result = isSpeculative
        ? previewVoiceStyle(authContext.accountId, hit)
        : applyVoiceStyle(authContext.accountId, hit, userText);
      if (result.reply && isPureStyleCommand(userText, hit)) {
        styleAnswer = result.reply;
      } else if (result.reply && (result.outcome === 'executed' || result.outcome === 'wouldExecute')) {
        stylePrefix = result.reply;
        if (isSpeculative) previewStyle = hit.key;
      }
    }
  }
  if (clock || styleAnswer) {
    const now = Date.now(), answer = clock ? answerClock(clock, now) : styleAnswer;
    const id = `chatcmpl-${clock ? 'clock' : 'style'}-${now}-${Math.random().toString(36).slice(2,8)}`;
    if (clock) console.info('[clock-direct]',JSON.stringify({response_id:id,room:c.req.query('room'),kind:clock.kind,iana:clock.kind==='clock'?clock.iana:undefined,at_ms:now,speculative:isSpeculative}));
    return streamSSE(c,async stream=>{
      if(stream.aborted||c.req.raw.signal.aborted)return;
      const chunk=(delta:Record<string,unknown>,finish:string|null)=>JSON.stringify({id,object:'chat.completion.chunk',created:Math.floor(now/1000),model:body.model??'xiaoke-ark',choices:[{index:0,delta,finish_reason:finish}]});
      await stream.writeSSE({data:chunk({role:'assistant',content:answer},null)});
      await stream.writeSSE({data:chunk({},'stop')});
      if(stream.aborted||c.req.raw.signal.aborted)return;
      if(!isSpeculative){
        try{
          conversationStore.persistTurnByKey({
            accountId: authContext!.accountId,
            sessionId: 'rtc',
            turnKey,
            specReqId: rawSpecReqId,
            recordZeroFeedbackDecision: Boolean(turnKey),
            userText,
            assistantText: answer,
            memoryExcluded: true,
          });
        }catch{/* Audit failure does not interrupt speech. */}
      }
      await stream.writeSSE({data:'[DONE]'});
    });
  }
  const staticArkAnswer = !overridePrompt && !isFeedback && workerAuth?.role==='device' && authContext?.role==='device' ? answerArkResourceUse(userText,rawHistory) : null;
  const directArkQuestion = Boolean(staticArkAnswer) || arkDirectReplyAllowed(workerAuth,c.req.query('room')??'',Boolean(overridePrompt),isFeedback) && answerArk(userText,undefined,rawHistory)!==null;
  const voiceStylePolicy = stylePrefix
    ? `【本轮特别说明】系统已在回复开头向用户播报「${stylePrefix}」，请不要重复确认切换，直接按新的说话风格回应用户的后续问题。`
    : '';
  const searchConfig = searchSettings();
  const searchRoom=c.req.query('room')??'',searchSn=/^sn-(BJP003\d{14})-\d+$/.exec(searchRoom)?.[1];
  const searchPolicy = searchChatPolicy({candidate:Boolean(process.env.SEARCH_CANARY_ROOT),live:!process.env.SEARCH_CANARY_ROOT,enabled:searchConfig.enabled,role:authContext?.role ?? '',room:searchRoom,allowed:searchSn&&searchDeviceAllowed(searchSn)?[searchSn]:[]});
  const inOnboarding = !dynamicArk && !directArkQuestion && !searchPolicy.suppressOnboarding && !overridePrompt && !isFeedback && Boolean(authContext) && needsOnboarding(profile);
  const onboardingGuide = inOnboarding ? buildOnboardingGuide(profile) : null;
  // 世界观知识按需召回（xiaoke-kb，对齐 pipeline）：孩子本轮聊到经济/身世/藏品/生态缸/夜航等才召回；吐槽/override 时不召回。
  const knowledgeRecall = (overridePrompt || isFeedback) ? null : buildKnowledgeRecall(dynamicArk ? '当前方舟进度 '+userText : userText, rawHistory);
  // P1-1 (2026-12-11): companionKG 向量检索与 arkContext 互不依赖，改为 Promise.all 并发等待，消除串行叠加。
  const companionPromise = (directArkQuestion || overridePrompt || isFeedback || curriculumGuardrail || aiLiteracyGuide)
    ? Promise.resolve<string | null>(null)
    : companionKG.buildGuardrail(userText, true);
  const arkPromise = staticArkAnswer
    ? Promise.resolve<{ prompt: string; facts_v1: undefined }>({ prompt: '', facts_v1: undefined })
    : arkContext({ auth: workerAuth, room: c.req.query('room') ?? '', text: userText, history: rawHistory, override: Boolean(overridePrompt), feedback: isFeedback });
  const [companionGuardrail, ark] = await Promise.all([companionPromise, arkPromise]);
  console.log(`[custom-llm] ${authContext ? '记忆注入 account=' + authContext.accountId : '匿名（无 token）'}${isSpeculative ? ' [spec]' : ''}${overridePrompt ? ' [override]' : ''}${isFeedback ? ' [feedback]' : ''}${inOnboarding ? ' [onboarding]' : ''}${knowledgeRecall ? ' [kb]' : ''}`);
  // override（工作台调的 prompt）优先：直接用它（自带完整内容）；否则走固定大脑组装。
  let systemPrompt = overridePrompt
    ? overridePrompt
    : assembleSystemPrompt(searchCapabilityBase(base,Boolean(searchPolicy.instruction)), null, authContext, curriculumGuardrail, aiLiteracyGuide, onboardingGuide, knowledgeRecall, companionGuardrail,
        previewStyle ? { previewStyle, skipInjectReceipt: true } : undefined);
  // per-device 附加规则（Worker Brain 编辑 tab）：拼在护栏之后（吐槽后缀仍保持绝对最末）。
  const addendumText = overridePrompt ? '' : deviceAddendum(deviceCfg);
  if (addendumText) systemPrompt += `\n\n${addendumText}`;
  if(ark.prompt) systemPrompt += '\n\n'+ark.prompt;
  const arkPolicy=(!overridePrompt&&!isFeedback)?arkConversationPolicy(userText,rawHistory):'';
  if(arkPolicy)systemPrompt+='\n\n'+arkPolicy;
  const protectArkControl=!overridePrompt&&!isFeedback&&authContext?.role==='device'&&!deferArkDirectReply(userText)&&(dynamicArk||!!staticArkAnswer||!!arkPolicy||!!knowledgeRecall?.includes('【方舟资源')||(/多少|多久|什么时候|有什么用|为什么/.test(userText)&&!/灯|亮度|音量|声音|色温|画面|虚像|设备高度|退出|别说|不想聊/.test(userText)));
  if(protectArkControl)systemPrompt+='\n本轮不是设备控制或退出请求，不输出DEV标记，不告别或自行结束。';
  // Incomplete speech needs a clarification, not old worldview/profile examples to complete it.
  if(!overridePrompt&&!isFeedback&&authContext?.role==='device'&&!directArkQuestion&&unfinishedUtterance(userText))systemPrompt='你是陪伴用户的小伙伴小可。这里的方舟指小可读写台的游戏世界，不是其它游戏。用户这句话没有说完整，或没有说明具体对象。只用一句简短自然的中文，请用户接着说，或确认是在问哪个对象。不要猜测物品、数字、玩法、界面位置或能力，不要介绍世界观，不许承诺代操作，不告别、不结束对话、不输出任何控制标记。';
  if (voiceStylePolicy) systemPrompt += `\n\n${voiceStylePolicy}`;
  if (!overridePrompt && searchPolicy.instruction) systemPrompt += `\n\n${searchPolicy.instruction}`;
  const temporarySearch=(!overridePrompt&&!isFeedback)?currentSearchDialogue(body.search_dialogue_context,workerAuth,c.req.query('room')??''):'';
  if(temporarySearch)systemPrompt+='\n\n'+temporarySearch;
  const searchClarification=temporarySearch?searchDialogueClarification(userText):null;
  if(body.search_dialogue_context)console.info('[search-dialogue]',JSON.stringify({room:c.req.query('room'),context_valid:Boolean(temporarySearch),local_clarification:Boolean(searchClarification)}));
  // Phase 2a 设备感知协议（2026-08-20，env DEVICE_INTENT_OBSERVE=1 才注入）：仅设备账号
  // （role=device）——Web 家长/匿名/override 调试轮不注入；worker 剥标记只记日志不执行。
  const intentProtocol = (!overridePrompt && !protectArkControl && authContext?.role === 'device') ? deviceIntentProtocol() : '';
  if (intentProtocol) systemPrompt += `\n\n${intentProtocol}`;
  // 吐槽人格放 systemPrompt 最末尾（近因效应，docs/36 同源）：否则被世界观 + 用户字面意图(如"想听故事")盖过，LLM 会去满足请求而非收集吐槽。
  if (isFeedback) systemPrompt += `\n\n${FEEDBACK_PERSONA_SUFFIX}`;

  const provider = (process.env.LLM_PROVIDER || '').toLowerCase();
  const llm =
    provider === 'race'
      ? createRaceLlmClient()
      : provider === 'minimax'
        ? createMinimaxLlmClient()
        : provider === 'deepseek'
          ? createDeepseekLlmClient()
          : createGeminiLlmClient();

  const id = `chatcmpl-${Math.random().toString(36).slice(2, 12)}`;
  const created = Math.floor(Date.now() / 1000);
  const model = body.model ?? 'xiaoke-ark';

  return streamSSE(c, async (stream) => {
    const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
      JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });

    // 串行写出，保证 SSE chunk 顺序（writeSSE 是 async，并发写会乱序）。
    let chain: Promise<unknown> = Promise.resolve();
    const enqueue = (data: string): void => {
      chain = chain.then(() => stream.writeSSE({ data }));
    };

    // Phase 1(docs/43 §8 F1):RTC 链路补齐对话落库 + 画像/情景记忆抽取——此前只有 WS 链路有,
    // 手机端 /m 的对话既无审计历史也无记忆抽取。累积 assistant 全文,onDone 后 fire-and-forget。
    let assistantText = stylePrefix;
    let rawGeneratedAssistantText = '';
    const abortUpstream = (): void => {
      if ('abort' in llm && typeof (llm as { abort?: () => void }).abort === 'function') {
        (llm as { abort: () => void }).abort();
      }
    };
    const persistTurn = (): void => {
      if (isSpeculative || specTurnConflictInChat || stream.aborted || c.req.raw.signal.aborted) return;
      if (!authContext || overridePrompt || isFeedback || !userText.trim()) return; // override/吐槽/空白消息不落库不抽取(不污染真实 profile)
      const finalAssistant = assistantText.trim();
      const finalRawGenerated = rawGeneratedAssistantText.trim() || finalAssistant;
      const attemptPersistTurn = (attempt: number): void => {
        let userMsgId: string | undefined;
        let assistantMsgId: string | undefined;
        let effectiveAssistant = finalAssistant;
        let terminalBlocked = false;
        let shouldRunSideEffects = false;
        let preparedLiveProfile: ReturnType<typeof profileStore.getProfile> = null;
        let preparedOnbSnap: Array<{ role: 'user' | 'assistant'; content: string; id: string }> | null = null;
        let preparedMemAll: Array<{ role: 'user' | 'assistant'; content: string; id?: string }> | null = null;
        let preparedActivePromises: ReturnType<typeof memoryItemStore.listActivePromises> | undefined;
        let preparedActiveDislikes: string[] | undefined;
        let preparedLlmConfig: ResolvedExtractLlm | undefined;
        try {
          const persisted = conversationStore.persistTurnByKey({
            accountId: authContext.accountId,
            sessionId: 'rtc',
            turnKey,
            specReqId: rawSpecReqId,
            recordZeroFeedbackDecision: Boolean(turnKey),
            userText,
            assistantText: finalAssistant,
            generatedText: finalRawGenerated,
            memoryExcluded: dynamicArk || directArkQuestion,
            deferSideEffectsClaim: Boolean(turnKey),
          });
          userMsgId = persisted.userMsgId;
          assistantMsgId = persisted.assistantMsgId;
          effectiveAssistant = persisted.effectiveAssistant;
          terminalBlocked = persisted.terminalBlocked;
          shouldRunSideEffects = persisted.shouldRunSideEffects;
          if (persisted.needsMemoryReconcile && turnKey) {
            reconcileTurnMemoryAndAck(authContext.accountId, turnKey, {
              state: persisted.effectiveState,
              spokenText: effectiveAssistant,
              generatedText: persisted.effectiveGeneratedText ?? finalAssistant,
              userId: persisted.targetUserId ?? userMsgId,
              assistantId: persisted.targetAssistantId ?? assistantMsgId,
              stateSeq: persisted.stateSeq ?? 0,
            });
          }
          // P1-08 Round-7: 在 claimTurnSideEffects 之前一次性加载完画像、可信对话窗、activePromises 与 activeDislikes，
          // 确保 claim 后零同步 DB 读取；且对已发 200 SSE 头的流式完成路径，若准备读库遇瞬态 SQLITE_BUSY 自动做有界延迟补偿重试！
          const eligibleToClaim =
            !terminalBlocked &&
            !dynamicArk &&
            !directArkQuestion &&
            (shouldRunSideEffects || (Boolean(turnKey) && conversationStore.canClaimTurnSideEffects(authContext.accountId, turnKey)));
          if (eligibleToClaim) {
            preparedLiveProfile = ensureDeviceProfile(authContext.accountId);
            const willRunOnb = inOnboarding && needsOnboarding(preparedLiveProfile);
            const willRunMem = Boolean(effectiveAssistant && process.env.MEMORY_EXTRACT_ENABLED !== '0');
            if (willRunOnb || willRunMem) {
              // P1-08 Round-8: 在 claimTurnSideEffects 之前同步严格预加载 extract_llm_config，
              // 防止冷缓存读 devices.db 遇 SQLITE_BUSY 在 claim 后静默降级至无密钥 env 而永久丢抽取！
              preparedLlmConfig = resolveExtractLlmStrict();
            }
            if (willRunOnb) {
              preparedOnbSnap = userMsgId ? conversationStore.buildVerifiedMemoryWindow(authContext.accountId, 16) : null;
            }
            if (willRunMem) {
              preparedMemAll = userMsgId
                ? conversationStore.buildVerifiedMemoryWindow(authContext.accountId, 60)
                : [
                    ...history,
                    { role: 'user' as const, content: userText, id: userMsgId },
                    { role: 'assistant' as const, content: effectiveAssistant, id: assistantMsgId },
                  ];
              if (preparedLiveProfile) {
                preparedActivePromises = memoryItemStore.listActivePromises(authContext.accountId);
                preparedActiveDislikes = memoryItemStore.listActiveDislikes(authContext.accountId).map((d) => d.content);
              }
            }
            if (!shouldRunSideEffects && turnKey) {
              shouldRunSideEffects = conversationStore.claimTurnSideEffects(authContext.accountId, turnKey);
            }
          }
        } catch (err) {
          // 仅在尚未领取副作用执行权（turnKey 存在且 side_effects_claimed 仍为 0）时做有界后台重试，杜绝 SSE 已发 200 后瞬态锁冲突静默丢抽取
          if (!shouldRunSideEffects && Boolean(turnKey) && attempt < 3) {
            setTimeout(() => attemptPersistTurn(attempt + 1), 50 * (attempt + 1));
          } else {
            console.log(`[custom-llm][persistTurn] 落库或准备失败(attempt=${attempt}): ${(err as Error)?.message ?? err}`);
          }
          return;
        }
        if (!shouldRunSideEffects || terminalBlocked || dynamicArk || directArkQuestion) return;
        if (inOnboarding) {
          launchPreparedOnboardingExtraction(
            authContext.accountId,
            preparedLiveProfile,
            preparedOnbSnap,
            userMsgId,
            history,
            userText,
            preparedLlmConfig,
          );
        }
        if (!preparedMemAll) return;
        const userTurns = preparedMemAll.filter((t) => t.role === 'user').length;
        const decision = extractScheduler.onTurn(authContext.accountId, authContext.role, userText, userTurns);
        if (decision.run) {
          void extractAndPersist(authContext.accountId, preparedMemAll.slice(-decision.windowMessages), 'rtc', {
            reason: decision.reason,
            preloaded: {
              profile: preparedLiveProfile,
              activePromisesFull: preparedActivePromises,
              activeDislikes: preparedActiveDislikes,
              preVerifiedFromDb: Boolean(userMsgId),
              llmConfig: preparedLlmConfig,
            },
          });
        }
      };
      attemptPersistTurn(0);
    };

    if(directArkQuestion){
      if(stream.aborted || c.req.raw.signal.aborted) return;
      console.info('[ark-direct]',JSON.stringify({room:c.req.query('room'),response_id:id,typed_facts:!!ark.facts_v1}));
      assistantText += staticArkAnswer??answerArk(userText,ark.facts_v1,rawHistory)??'这部分方舟数据我暂时查不到。';
      enqueue(chunk({role:'assistant',content:assistantText},null));enqueue(chunk({},'stop'));
      await chain;
      if(stream.aborted || c.req.raw.signal.aborted) return;
      persistTurn();enqueue('[DONE]');await chain;return;
    }

    if(searchClarification){
      assistantText += searchClarification;
      enqueue(chunk({role:'assistant',content:assistantText},null));enqueue(chunk({},'stop'));persistTurn();enqueue('[DONE]');await chain;return;
    }

    // 括号旁白硬防线(paren-filter,2026-07-03):LLM 输出"（挠了挠头）"类状态机旁白会被火山
    // TTS 原样念出——prompt 禁令压不死,这里在流上剥净(字幕/TTS/记忆抽取都吃干净文本)。
    const parenFilter = createParenFilter();
    // [EXIT] 标记剥离(2026-07-03 生产 E2E 抓到):RTC 链路此前没接(只 WS 有),LLM 输出
    // "[EXIT]再见"会被火山 TTS 念出"EXIT"。RTC 退出走火山自己的挂断,标记剥掉即可。
    const exitStripper = createExitMarkerStripper();
    const arkControlFilter=createArkControlFilter(protectArkControl);
    const claimGuardEnabled = Boolean(searchPolicy.instruction) && /查|搜|上网|联网|天气|气温|下雨|空气质量|温度|带伞/.test(userText);
    const searchClaimFilter = createSearchClaimFilter(claimGuardEnabled);
    const modelStarted = performance.now();
    let firstUpstreamAt: number | null = null;
    let firstForwarded = false;
    const observeFirstForwarded = (clean: string) => {
      if (!clean || firstForwarded) return;
      firstForwarded = true;
      if (!process.env.SEARCH_CANARY_ROOT) return;
      const now = performance.now();
      console.info('[search-chat-timing]', JSON.stringify({
        room: c.req.query('room'), response_id: id, claim_guard_enabled: claimGuardEnabled,
        before_model_ms: Math.round(modelStarted - requestStarted),
        upstream_first_delta_ms: firstUpstreamAt === null ? null : Math.round(firstUpstreamAt - modelStarted),
        output_filter_hold_ms: firstUpstreamAt === null ? null : Math.round(now - firstUpstreamAt),
        first_content_enqueued_ms: Math.round(now - requestStarted),
        // SSE enqueue is not PCM publication or device playback. No content or credential is logged.
        first_content_chars: clean.length,
      }));
    };

    if (c.req.raw.signal.aborted || stream.aborted) {
      abortUpstream();
      return;
    }
    stream.onAbort(abortUpstream);
    c.req.raw.signal.addEventListener('abort', abortUpstream, { once: true });
    // OpenAI 规范：首 chunk 带 delta.role=assistant。
    enqueue(chunk({ role: 'assistant', content: '' }, null));
    if (stylePrefix) {
      rawGeneratedAssistantText = stylePrefix;
      enqueue(chunk({ content: stylePrefix }, null));
    }
    const genInstanceId = randomUUID();
    const syncLiveRawGeneration = (): void => {
      if (!authContext || overridePrompt || isFeedback || specTurnConflictInChat) return;
      const trimmedRaw = rawGeneratedAssistantText.trim();
      const trimmedForwarded = assistantText.trim();
      if ((!trimmedRaw && !trimmedForwarded) || (!rawSpecReqId && !turnKey)) return;
      try {
        conversationStore.saveSpecRawGeneratedText(
          authContext.accountId,
          rawSpecReqId,
          turnKey,
          trimmedRaw,
          genInstanceId,
          trimmedForwarded || null,
        );
      } catch {
        /* non-fatal audit cache */
      }
    };
    try {
      await llm.streamChat({
        systemPrompt,
        userText,
        history,
        onDelta: (delta) => {
          if (stream.aborted || c.req.raw.signal.aborted) return;
          if (delta && firstUpstreamAt === null) firstUpstreamAt = performance.now();
          const postExit = exitStripper.feed(arkControlFilter.feed(delta)).text;
          rawGeneratedAssistantText += postExit;
          const clean = searchClaimFilter.feed(parenFilter.feed(postExit)); // EXIT → 括号 两级串联
          if (clean) {
            observeFirstForwarded(clean);
            assistantText += clean;
          }
          if (postExit || clean) {
            syncLiveRawGeneration();
          }
          if (!clean) return; // 整个 delta 都在过滤器扣留中
          enqueue(chunk({ content: clean }, null));
        },
        onDone: () => {
          if (stream.aborted || c.req.raw.signal.aborted) return;
          // 两级过滤器收尾:EXIT 残余 → 括号 feed,再括号 flush(未闭合原样放行,绝不吞正文)
          const postExitTail = exitStripper.feed(arkControlFilter.flush()).text + exitStripper.flush().text;
          rawGeneratedAssistantText += postExitTail;
          const tail = searchClaimFilter.feed(parenFilter.feed(postExitTail) + parenFilter.flush()) + searchClaimFilter.flush();
          if (tail) {
            observeFirstForwarded(tail);
            assistantText += tail;
            enqueue(chunk({ content: tail }, null));
          }
          syncLiveRawGeneration();
          enqueue(chunk({}, 'stop'));
          persistTurn();
        },
        onError: (err) => {
          if (stream.aborted || c.req.raw.signal.aborted) return;
          enqueue(chunk({ content: `（小可有点累了：${err.message}）` }, 'stop'));
        },
      });
    } catch (err) {
      if (!stream.aborted && !c.req.raw.signal.aborted) {
        enqueue(chunk({ content: `（小可暂时连不上大脑：${(err as Error)?.message ?? err}）` }, 'stop'));
      }
    } finally {
      syncLiveRawGeneration();
      c.req.raw.signal.removeEventListener('abort', abortUpstream);
    }
    if (stream.aborted || c.req.raw.signal.aborted) return;
    enqueue('[DONE]'); // 火山要求的终止符
    await chain;
  });
});

// P1-4b (2026-12-11, 收口 release_todo #2):
// 投机请求在 /chat/completions 阶段带 X-Xiaoke-Speculative: 1 不落库不抽记忆；
// 当且仅当 worker 侧判定投机命中并实际采纳回复后，异步回调本端点补落 conversation.db 与触发记忆/onboarding 抽取。
customLlmRoute.post('/internal/speculative-persist', async (c) => {
  if (!verifyCustomLlmApiKey(c.req.header('authorization'))) {
    return c.json({ error: { message: 'unauthorized', type: 'invalid_request_error' } }, 401);
  }
  const workerAuth = await verifyAuthToken(c.req.query('token'));
  const authContext = resolveDeviceIdentity(workerAuth, c.req.query('room'));
  if (!authContext || workerAuth?.role !== 'device' || authContext.role !== 'device') {
    return c.json({ error: 'unauthorized' }, 401);
  }

  const overridePrompt = getPromptOverride(c.req.query('session'));
  if (overridePrompt) return c.json({ ok: true, persisted: false, reason: 'override' });

  let body: {
    turn_key?: unknown;
    spec_req_id?: unknown;
    user_text?: unknown;
    assistant_text?: unknown;
    generated_text?: unknown;
    feedback_gen?: unknown;
    history?: OpenAiMessage[];
  };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: 'invalid json body' }, 400);
  }
  if (body.turn_key !== undefined && body.turn_key !== null) {
    if (typeof body.turn_key !== 'string') {
      return c.json({ error: 'invalid turn_key' }, 400);
    }
    if (body.turn_key.trim() !== '' && !isValidTurnKey(body.turn_key)) {
      return c.json({ error: 'invalid turn_key' }, 400);
    }
  }
  if (body.spec_req_id !== undefined && body.spec_req_id !== null) {
    if (typeof body.spec_req_id !== 'string' || (body.spec_req_id.trim() !== '' && !isValidTurnKey(body.spec_req_id))) {
      return c.json({ error: 'invalid spec_req_id' }, 400);
    }
  }
  const rawBodyTurnKey = typeof body.turn_key === 'string' ? body.turn_key.trim() : '';
  const specReqId = typeof body.spec_req_id === 'string' ? body.spec_req_id.trim() : '';
  if (rawBodyTurnKey && specReqId && conversationStore.hasSpecRealTurnKeyConflict(authContext.accountId, rawBodyTurnKey, specReqId)) {
    return c.json({ ok: true, persisted: false, memory_excluded: false, reason: 'spec_turn_conflict' });
  }
  const recoveredSpecTurnKey =
    !rawBodyTurnKey && specReqId
      ? conversationStore.lookupSpecSettledTurnKey(authContext.accountId, specReqId)
      : null;
  const turnKey = rawBodyTurnKey || recoveredSpecTurnKey || '';
  const userText = typeof body.user_text === 'string' ? body.user_text.trim() : '';
  const finalAssistant = typeof body.assistant_text === 'string' ? body.assistant_text.trim() : '';
  const bodyGenerated =
    typeof body.generated_text === 'string' && body.generated_text.trim() ? body.generated_text.trim() : finalAssistant;
  const cleanFinalAssistant = stripUnspokenStageDirectionsForHistory(finalAssistant);
  const specSavedRawGen =
    specReqId || turnKey
      ? conversationStore.lookupSpecRawGeneratedText(authContext.accountId, specReqId, turnKey, cleanFinalAssistant)
      : null;
  const validSpecSavedGen =
    specSavedRawGen && isCompatibleGeneratedLineage(cleanFinalAssistant, null, specSavedRawGen, false)
      ? specSavedRawGen
      : null;
  const canExtendSpecSaved = Boolean(
    validSpecSavedGen &&
      bodyGenerated.startsWith(validSpecSavedGen) &&
      [...bodyGenerated].length > [...validSpecSavedGen].length,
  );
  const finalGenerated = validSpecSavedGen
    ? canExtendSpecSaved
      ? bodyGenerated
      : validSpecSavedGen
    : bodyGenerated;
  if (!userText || !finalAssistant) {
    return c.json({ error: 'user_text and assistant_text required' }, 400);
  }

  // P1-07 Round-8 + P1-01 Round-29: 优先恢复同一轮已有认领代次，且已绑定在 feedback_spec_binding 的服务端首次决策（0 或 >0）优先于请求体显式代次！
  const alreadyExcludedFb = turnKey ? conversationStore.isTurnExcludedFeedback(authContext.accountId, turnKey) : false;
  const explicitFb = parseExplicitFeedbackState(body.feedback_gen);
  const pinnedSpecFb = specReqId ? lookupSpeculativeFeedbackState(authContext.accountId, specReqId) : null;
  const resolvedFbState = pinnedSpecFb !== null ? pinnedSpecFb : explicitFb.explicit ? explicitFb.gen : null;
  const hasRealTurnKey = Boolean(turnKey);
  const fbClaimTurnKey = turnKey || (specReqId ? `spec\t${specReqId}` : `anon\t${randomUUID()}`);
  const existingClaim = conversationStore.findClaimedFeedbackGenForTurn(
    authContext.accountId,
    fbClaimTurnKey,
    specReqId,
    hasRealTurnKey,
  );
  const candidateBoundFbGen =
    existingClaim?.gen ?? (resolvedFbState !== null && resolvedFbState > 0 ? resolvedFbState : null);
  let boundFbGen: number | null = null;
  let fbAlreadyRecorded = existingClaim?.feedbackRecorded ?? false;
  let effectiveClaimKey = existingClaim?.claimedTurnKey ?? fbClaimTurnKey;
  let effectiveExcludeTurnKey =
    turnKey || (existingClaim?.isRealTurnKey ? existingClaim.claimedTurnKey : '');
  if (
    alreadyExcludedFb ||
    Boolean(turnKey) ||
    Boolean(specReqId) ||
    (candidateBoundFbGen !== null && isIssuedFeedbackArmGen(authContext.accountId, candidateBoundFbGen))
  ) {
    try {
      const probeGen =
        candidateBoundFbGen !== null && isIssuedFeedbackArmGen(authContext.accountId, candidateBoundFbGen)
          ? candidateBoundFbGen
          : 0;
      const claim = conversationStore.claimFeedbackGenForTurn(
        authContext.accountId,
        probeGen,
        fbClaimTurnKey,
        specReqId,
        hasRealTurnKey,
      );
      if (claim.status === 'claimed_new' || claim.status === 'same_turn') {
        boundFbGen = claim.gen ?? (probeGen > 0 ? probeGen : null);
        fbAlreadyRecorded = claim.feedbackRecorded;
        if (claim.effectiveClaimKey) effectiveClaimKey = claim.effectiveClaimKey;
        if (claim.effectiveRealTurnKey) effectiveExcludeTurnKey = claim.effectiveRealTurnKey;
      } else if (claim.status === 'other_turn' && specReqId && probeGen > 0) {
        clearSpeculativeFeedbackState(authContext.accountId, specReqId, probeGen);
      }
    } catch (e) {
      console.log(`[custom-llm][speculative-persist] feedback claim failed: ${(e as Error)?.message ?? e}`);
      return c.json({ ok: false, error: 'persist_failed' }, 500);
    }
  }
  if (alreadyExcludedFb || boundFbGen !== null) {
    try {
      if (effectiveExcludeTurnKey) {
        const fb = conversationStore.markTurnExcludedFeedback(authContext.accountId, effectiveExcludeTurnKey, specReqId);
        if (fb.needsMemoryReconcile) {
          reconcileTurnMemoryAndAck(authContext.accountId, effectiveExcludeTurnKey, {
            state: 'excluded_feedback',
            userId: fb.userId,
            assistantId: fb.assistantId,
            stateSeq: fb.stateSeq,
          });
        }
      }
      if (boundFbGen !== null) {
        if (!fbAlreadyRecorded && userText.trim()) {
          recordRtcFeedbackStrict(authContext.accountId, userText, `${authContext.accountId}:fbgen:${boundFbGen}`);
        }
        conversationStore.markFeedbackGenRecorded(authContext.accountId, boundFbGen, effectiveClaimKey);
        consumeFeedbackArmByGen(authContext.accountId, boundFbGen);
      }
    } catch (e) {
      console.log(`[custom-llm][speculative-persist] feedback exclude failed: ${(e as Error)?.message ?? e}`);
      return c.json({ ok: false, error: 'persist_failed' }, 500);
    }
    return c.json({ ok: true, persisted: false, memory_excluded: true, reason: 'feedback' });
  }
  // P1-04 Round-28: 绝不删除 feedback_gen=0 的投机绑定（使其在 5min TTL 内持续固定首次零代次决策，阻断投机重放抢占后续新开启的 armFeedback）！

  const rawHistory: ChatHistoryTurn[] = (Array.isArray(body.history) ? body.history : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: extractText(m.content) }));
  const history = unfinishedUtterance(userText) ? [] : stripArkDynamicTurns(stripClockTurns(rawHistory));

  const clockHit =
    process.env.P003_CLOCK_ENABLED !== '0' &&
    workerAuth?.role === 'device' &&
    authContext.role === 'device' &&
    Boolean(resolveClock(userText, rawHistory.filter((t) => t.role === 'user').map((t) => t.content)));
  const dynamicArk = isArkStateQuestion(userText) || isArkFollowup(userText, rawHistory);
  const staticArkAnswer =
    workerAuth?.role === 'device' && authContext.role === 'device' ? answerArkResourceUse(userText, rawHistory) : null;
  const directArkQuestion =
    Boolean(staticArkAnswer) ||
    (arkDirectReplyAllowed(workerAuth, c.req.query('room') ?? '', false, false) &&
      answerArk(userText, undefined, rawHistory) !== null);
  let memoryExcluded = clockHit || dynamicArk || directArkQuestion;

  let userMsgId: string | undefined;
  let assistantMsgId: string | undefined;
  let effectiveAssistant = finalAssistant;
  let terminalBlocked = false;
  let persistedNew = false;
  let shouldRunSideEffects = false;
  let preparedProfile: ReturnType<typeof profileStore.getProfile> = null;
  let preparedOnbSnap: Array<{ role: 'user' | 'assistant'; content: string; id: string }> | null = null;
  let preparedMemAll: Array<{ role: 'user' | 'assistant'; content: string; id?: string }> | null = null;
  let preparedActivePromises: ReturnType<typeof memoryItemStore.listActivePromises> | undefined;
  let preparedActiveDislikes: string[] | undefined;
  let preparedLlmConfig: ResolvedExtractLlm | undefined;
  const isSyntheticPersistKey = !turnKey && Boolean(specReqId);
  const effectivePersistTurnKey: unknown =
    turnKey || (specReqId ? { spec_settle: specReqId } : '');
  const hasEffectivePersistKey = Boolean(turnKey || specReqId);
  try {
    // 吐槽轮已返回。直采只在这里切档，已完成的回调重试不能覆盖后续切换。
    const styleHit = personaTraitEnabled(authContext.accountId) ? detectStyleIntent(userText) : null;
    if (styleHit) {
      const replay = hasEffectivePersistKey &&
        conversationStore.getTurnSummary(authContext.accountId, effectivePersistTurnKey).state === 'completed';
      const result = replay
        ? previewVoiceStyle(authContext.accountId, styleHit)
        : applyVoiceStyle(authContext.accountId, styleHit, userText);
      if (result.reply && isPureStyleCommand(userText, styleHit)) memoryExcluded = true;
    }
    const persisted = conversationStore.persistTurnByKey({
      accountId: authContext.accountId,
      sessionId: 'rtc',
      turnKey: effectivePersistTurnKey,
      isSyntheticTurnKey: isSyntheticPersistKey,
      specReqId,
      recordZeroFeedbackDecision: hasEffectivePersistKey,
      userText,
      assistantText: finalAssistant,
      generatedText: finalGenerated,
      memoryExcluded,
      deferSideEffectsClaim: hasEffectivePersistKey,
    });
    persistedNew = persisted.persisted;
    userMsgId = persisted.userMsgId;
    assistantMsgId = persisted.assistantMsgId;
    effectiveAssistant = persisted.effectiveAssistant;
    terminalBlocked = persisted.terminalBlocked;
    shouldRunSideEffects = persisted.shouldRunSideEffects;
    if (persisted.needsMemoryReconcile && hasEffectivePersistKey) {
      reconcileTurnMemoryAndAck(authContext.accountId, effectivePersistTurnKey, {
        state: persisted.effectiveState,
        spokenText: effectiveAssistant,
        generatedText: persisted.effectiveGeneratedText ?? finalAssistant,
        userId: persisted.targetUserId ?? userMsgId,
        assistantId: persisted.targetAssistantId ?? assistantMsgId,
        stateSeq: persisted.stateSeq ?? 0,
      });
    }
    // P1-08 Round-7: 将 ensureDeviceProfile、buildVerifiedMemoryWindow、listActivePromises 与 listActiveDislikes
    // 全部移至 claimTurnSideEffects 之前并透传 preloaded 给 extractAndPersist，保证 claim 后零同步读库抛错！
    const eligibleToClaim =
      !memoryExcluded &&
      !terminalBlocked &&
      (shouldRunSideEffects ||
        (hasEffectivePersistKey &&
          conversationStore.canClaimTurnSideEffects(authContext.accountId, effectivePersistTurnKey)));
    if (eligibleToClaim) {
      preparedProfile = ensureDeviceProfile(authContext.accountId);
      const willRunOnb = needsOnboarding(preparedProfile);
      const willRunMem = Boolean(process.env.MEMORY_EXTRACT_ENABLED !== '0' && effectiveAssistant);
      if (willRunOnb || willRunMem) {
        // P1-08 Round-8: 在 claimTurnSideEffects 之前严格预加载 extract_llm_config（冷缓存读库若遇 SQLITE_BUSY 直接返 500 且不占执行权）！
        preparedLlmConfig = resolveExtractLlmStrict();
      }
      if (willRunOnb) {
        preparedOnbSnap = userMsgId ? conversationStore.buildVerifiedMemoryWindow(authContext.accountId, 16) : null;
      }
      if (willRunMem) {
        preparedMemAll = userMsgId
          ? conversationStore.buildVerifiedMemoryWindow(authContext.accountId, 60)
          : [
              ...history,
              { role: 'user' as const, content: userText, id: userMsgId },
              { role: 'assistant' as const, content: effectiveAssistant, id: assistantMsgId },
            ];
        if (preparedProfile) {
          preparedActivePromises = memoryItemStore.listActivePromises(authContext.accountId);
          preparedActiveDislikes = memoryItemStore.listActiveDislikes(authContext.accountId).map((d) => d.content);
        }
      }
      if (!shouldRunSideEffects && hasEffectivePersistKey) {
        shouldRunSideEffects = conversationStore.claimTurnSideEffects(authContext.accountId, effectivePersistTurnKey);
      }
    }
  } catch (e) {
    console.log(`[custom-llm][speculative-persist] persist failed: ${(e as Error)?.message ?? e}`);
    return c.json({ ok: false, error: 'persist_failed' }, 500);
  }

  if (!memoryExcluded && !terminalBlocked && shouldRunSideEffects) {
    launchPreparedOnboardingExtraction(
      authContext.accountId,
      preparedProfile,
      preparedOnbSnap,
      userMsgId,
      history,
      userText,
      preparedLlmConfig,
    );
    if (preparedMemAll) {
      const userTurns = preparedMemAll.filter((t) => t.role === 'user').length;
      const decision = extractScheduler.onTurn(authContext.accountId, authContext.role, userText, userTurns);
      if (decision.run) {
        void extractAndPersist(authContext.accountId, preparedMemAll.slice(-decision.windowMessages), 'rtc', {
          reason: decision.reason,
          preloaded: {
            profile: preparedProfile,
            activePromisesFull: preparedActivePromises,
            activeDislikes: preparedActiveDislikes,
            preVerifiedFromDb: Boolean(userMsgId),
            llmConfig: preparedLlmConfig,
          },
        });
      }
    }
  }

  console.log(`[custom-llm][speculative-persist] account=${authContext.accountId} persisted=${persistedNew} memory_excluded=${memoryExcluded}`);
  return c.json({ ok: true, persisted: persistedNew, memory_excluded: memoryExcluded });
});

// P2 Item 5 (2026-12-15):
// Worker 端在普通回复轮(TurnKind::Reply)被打断/急停/退房或 split-ASR 搜索接管时，按唯一 turn_key 回调本端点
// 将 conversation.db 与 memory_item 中的实播终态事务化收敛，消除未播文本对对话历史及长期记忆的污染。
customLlmRoute.post('/internal/spoken-truncate', async (c) => {
  if (!verifyCustomLlmApiKey(c.req.header('authorization'))) {
    return c.json({ error: { message: 'unauthorized', type: 'invalid_request_error' } }, 401);
  }
  const workerAuth = await verifyAuthToken(c.req.query('token'));
  const authContext = resolveDeviceIdentity(workerAuth, c.req.query('room'));
  if (!authContext || workerAuth?.role !== 'device' || authContext.role !== 'device') {
    return c.json({ error: 'unauthorized' }, 401);
  }

  const overridePrompt = getPromptOverride(c.req.query('session'));
  if (overridePrompt) return c.json({ ok: true, action: 'skipped_override' });

  let body: {
    turn_key?: unknown;
    spec_req_id?: unknown;
    user_text?: unknown;
    spoken_text?: unknown;
    generated_text?: unknown;
    turn_ts_ms?: unknown;
    allow_insert_if_missing?: unknown;
    retract_turn?: unknown;
    feedback_gen?: unknown;
    history?: OpenAiMessage[];
  };
  try {
    body = (await c.req.json()) as typeof body;
  } catch {
    return c.json({ error: 'invalid json body' }, 400);
  }
  if (!isValidTurnKey(body.turn_key)) {
    return c.json({ error: 'valid turn_key and user_text required' }, 400);
  }
  if (body.spec_req_id !== undefined && body.spec_req_id !== null) {
    if (typeof body.spec_req_id !== 'string' || (body.spec_req_id.trim() !== '' && !isValidTurnKey(body.spec_req_id))) {
      return c.json({ error: 'invalid spec_req_id' }, 400);
    }
  }
  const turnKey = body.turn_key.trim();
  const specReqId = typeof body.spec_req_id === 'string' ? body.spec_req_id.trim() : '';
  const userText = typeof body.user_text === 'string' ? body.user_text.trim() : '';
  const spokenText = typeof body.spoken_text === 'string' ? body.spoken_text.trim() : '';
  const bodyGeneratedText = typeof body.generated_text === 'string' ? body.generated_text.trim() : null;
  const specSavedTruncGen =
    specReqId || turnKey
      ? conversationStore.lookupSpecRawGeneratedText(authContext.accountId, specReqId, turnKey, spokenText)
      : null;
  const validSpecTruncGen =
    specSavedTruncGen && isCompatibleGeneratedLineage(spokenText, null, specSavedTruncGen, false)
      ? specSavedTruncGen
      : null;
  const canExtendSpecTrunc = Boolean(
    validSpecTruncGen &&
      bodyGeneratedText &&
      bodyGeneratedText.startsWith(validSpecTruncGen) &&
      [...bodyGeneratedText].length > [...validSpecTruncGen].length,
  );
  const generatedText = validSpecTruncGen
    ? canExtendSpecTrunc
      ? bodyGeneratedText
      : validSpecTruncGen
    : bodyGeneratedText;
  const turnTsMs = typeof body.turn_ts_ms === 'number' && Number.isFinite(body.turn_ts_ms) ? body.turn_ts_ms : null;
  const allowInsertIfMissing = body.allow_insert_if_missing === true;
  const retractTurn = body.retract_turn === true;

  if (!userText) {
    return c.json({ error: 'valid turn_key and user_text required' }, 400);
  }
  if (turnKey && specReqId && conversationStore.hasSpecRealTurnKeyConflict(authContext.accountId, turnKey, specReqId)) {
    const summary = conversationStore.getTurnSummary(authContext.accountId, turnKey);
    if (summary.exists) {
      return c.json({
        ok: true,
        action: 'unchanged',
        previousChars: summary.spokenChars,
        spokenChars: summary.spokenChars,
        retractedMemory: 0,
      });
    }
    return c.json({ ok: true, action: 'already_absent', previousChars: 0, spokenChars: 0, retractedMemory: 0 });
  }

  const explicitFbForTrunc = parseExplicitFeedbackState(body.feedback_gen);
  const pinnedSpecFbForTrunc = specReqId ? lookupSpeculativeFeedbackState(authContext.accountId, specReqId) : null;
  const resolvedFbStateForTrunc =
    pinnedSpecFbForTrunc !== null ? pinnedSpecFbForTrunc : explicitFbForTrunc.explicit ? explicitFbForTrunc.gen : null;
  const alreadyClaimedFbForRetract =
    retractTurn &&
    (conversationStore.isTurnExcludedFeedback(authContext.accountId, turnKey) ||
      Boolean(conversationStore.findClaimedFeedbackGenForTurn(authContext.accountId, turnKey, specReqId, true)));
  const shouldRecordZeroDecision = retractTurn
    ? Boolean(turnKey) && !alreadyClaimedFbForRetract && !(resolvedFbStateForTrunc !== null && resolvedFbStateForTrunc > 0)
    : Boolean(turnKey);

  // P1-07 Round-8: spoken-truncate 同样优先恢复本轮已有认领代次，严格分离认领与核销！
  if (!retractTurn) {
    const alreadyExcludedFb = conversationStore.isTurnExcludedFeedback(authContext.accountId, turnKey);
    const resolvedFbState = resolvedFbStateForTrunc;
    const existingClaim = conversationStore.findClaimedFeedbackGenForTurn(
      authContext.accountId,
      turnKey,
      specReqId,
      true,
    );
    const candidateBoundFbGen =
      existingClaim?.gen ?? (resolvedFbState !== null && resolvedFbState > 0 ? resolvedFbState : null);
    let boundFbGen: number | null = null;
    let fbAlreadyRecorded = existingClaim?.feedbackRecorded ?? false;
    let effectiveClaimKey = existingClaim?.claimedTurnKey ?? turnKey;
    try {
      const probeGen =
        candidateBoundFbGen !== null && isIssuedFeedbackArmGen(authContext.accountId, candidateBoundFbGen)
          ? candidateBoundFbGen
          : 0;
      const claim = conversationStore.claimFeedbackGenForTurn(
        authContext.accountId,
        probeGen,
        turnKey,
        specReqId,
        true,
      );
      if (claim.status === 'claimed_new' || claim.status === 'same_turn') {
        boundFbGen = claim.gen ?? (probeGen > 0 ? probeGen : null);
        fbAlreadyRecorded = claim.feedbackRecorded;
        if (claim.effectiveClaimKey) effectiveClaimKey = claim.effectiveClaimKey;
      } else if (claim.status === 'other_turn' && specReqId && probeGen > 0) {
        clearSpeculativeFeedbackState(authContext.accountId, specReqId, probeGen);
      }
    } catch (e) {
      console.log(`[custom-llm][spoken-truncate] feedback claim failed: ${(e as Error)?.message ?? e}`);
      return c.json({ ok: false, error: 'reconcile_failed' }, 500);
    }
    if (alreadyExcludedFb || boundFbGen !== null) {
      try {
        const fb = conversationStore.markTurnExcludedFeedback(authContext.accountId, turnKey, specReqId);
        let retractedMemory = 0;
        if (fb.needsMemoryReconcile) {
          retractedMemory = reconcileTurnMemoryAndAck(authContext.accountId, turnKey, {
            state: 'excluded_feedback',
            userId: fb.userId,
            assistantId: fb.assistantId,
            stateSeq: fb.stateSeq,
          });
        }
        if (boundFbGen !== null) {
          if (!fbAlreadyRecorded && userText.trim()) {
            recordRtcFeedbackStrict(authContext.accountId, userText, `${authContext.accountId}:fbgen:${boundFbGen}`);
          }
          conversationStore.markFeedbackGenRecorded(authContext.accountId, boundFbGen, effectiveClaimKey);
          consumeFeedbackArmByGen(authContext.accountId, boundFbGen);
        }
        return c.json({ ok: true, action: 'excluded_feedback', spokenChars: 0, retractedMemory });
      } catch (e) {
        console.log(`[custom-llm][spoken-truncate] feedback exclude failed: ${(e as Error)?.message ?? e}`);
        return c.json({ ok: false, error: 'reconcile_failed' }, 500);
      }
    }
    // P1-04 Round-28: 保持零代次投机绑定在 TTL 内有效，不提前删除！
  }

  const rawHistory: ChatHistoryTurn[] = (Array.isArray(body.history) ? body.history : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({ role: m.role as 'user' | 'assistant', content: extractText(m.content) }));

  const clockHit =
    process.env.P003_CLOCK_ENABLED !== '0' &&
    workerAuth.role === 'device' &&
    authContext.role === 'device' &&
    Boolean(resolveClock(userText, rawHistory.filter((t) => t.role === 'user').map((t) => t.content)));
  const dynamicArk = isArkStateQuestion(userText) || isArkFollowup(userText, rawHistory);
  const staticArkAnswer =
    workerAuth.role === 'device' && authContext.role === 'device' ? answerArkResourceUse(userText, rawHistory) : null;
  const directArkQuestion =
    Boolean(staticArkAnswer) ||
    (arkDirectReplyAllowed(workerAuth, c.req.query('room') ?? '', false, false) &&
      answerArk(userText, undefined, rawHistory) !== null);
  const memoryExcluded = clockHit || dynamicArk || directArkQuestion;

  try {
    const res = conversationStore.reconcileInterruptedAssistant({
      accountId: authContext.accountId,
      sessionId: 'rtc',
      turnKey,
      specReqId,
      recordZeroFeedbackDecision: shouldRecordZeroDecision,
      userText,
      spokenText,
      generatedText,
      clientGeneratedText: bodyGeneratedText,
      turnTsMs,
      memoryExcluded,
      allowInsertIfMissing,
      retractTurn,
    });
    let retractedMemory = 0;
    if (res.needsMemoryReconcile) {
      retractedMemory = reconcileTurnMemoryAndAck(authContext.accountId, turnKey, {
        state: res.effectiveState,
        spokenText: res.effectiveSpokenText ?? spokenText,
        generatedText: res.effectiveGeneratedText ?? generatedText,
        userId: res.targetUserId ?? res.userId,
        assistantId: res.targetAssistantId ?? res.assistantId,
        stateSeq: res.stateSeq ?? 0,
      });
    }
    console.log(
      `[custom-llm][spoken-truncate] account=${authContext.accountId} turn=${turnKey} action=${res.action} prev=${res.previousChars ?? 0} spoken=${res.spokenChars ?? 0} retracted_mem=${retractedMemory}`,
    );
    return c.json({ ...res, retractedMemory });
  } catch (e) {
    console.log(`[custom-llm][spoken-truncate] reconcile failed(non-fatal): ${(e as Error)?.message ?? e}`);
    return c.json({ ok: false, error: 'reconcile_failed' }, 500);
  }
});

// worker 回声对撞库拉取（2026-09-01 招呼语回声第三次实证「刚打了个盹儿」幽灵轮后）：
// 设备本地招呼语 WAV 不进 WebRTC render reference（端侧 AEC 消不掉）、文案也不在 worker
// 自身 TTS 对撞库里——worker 每通会话开始经本端点拉该设备文案，开场窗内对撞 ASR commit。
// 鉴权与 /chat/completions 同款：brain 通行证 ?token= + sn- 房名路由（非设备房天然拒）。
customLlmRoute.get('/internal/local-audio-texts', async (c) => {
  const workerAuth = await verifyAuthToken(c.req.query('token'));
  const authContext = resolveDeviceIdentity(workerAuth, c.req.query('room'));
  if (!authContext || workerAuth?.role !== 'device' || authContext.role !== 'device') {
    return c.json({ error: 'unauthorized' }, 401);
  }
  try {
    const texts = localAudioStore.listTextsForEcho(authContext.accountId);
    return c.json({ ok: true, texts });
  } catch {
    return c.json({ ok: true, texts: [] });
  }
});

export { customLlmRoute };
