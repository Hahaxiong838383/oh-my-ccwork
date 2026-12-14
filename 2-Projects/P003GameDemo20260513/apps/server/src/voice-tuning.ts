import { configStore, type RuntimeFlag } from './config-store.js';

export const VOICE_CHAIN_TUNING_KEY = 'xiaoke.voice_chain_tuning_v1';

export type VoiceChainTuning = {
  /** 离线唤醒首轮静默观察窗（ms）：默认 600，范围 320..=1600 */
  greeting_speech_grace_ms: number;
  /** 纯唤醒 0 样本秒切 RTC 开关：默认 true */
  empty_greet_handoff_enabled: boolean;
  /** 唤醒词尾音静稳护栏窗（ms）：默认 320，范围 200..=600，且须 <= greeting_speech_grace_ms */
  greeting_fresh_quiet_ms: number;
  /** 慢轮自适应思考垫音触发延时（ms）：默认 580，0=关闭 或 300..=1500 */
  filler_hedge_delay_ms: number;
  /** TTS 首句逗号/冒号早切最少字数：默认 4，0=关闭 或 2..=20 */
  tts_first_clause_min: number;
  /** 讯飞 TTS 句间 Lookahead=1 双缓冲并行预合成开关：默认 true */
  tts_lookahead_enabled: boolean;
  /** 控设成功退房确认语合并缓冲窗（ms）：默认 140，范围 0..=500 */
  device_reply_exit_coalesce_ms: number;
};

export type DeviceVoiceTuningPayload = {
  version: 1;
  greeting_speech_grace_ms: number;
  empty_greet_handoff_enabled: boolean;
  greeting_fresh_quiet_ms: number;
};

export type WorkerVoiceTuningPayload = {
  version: 1;
  empty_greet_shortcut_enabled: boolean;
  filler_hedge_delay_ms: number;
  tts_first_clause_min: number;
  tts_lookahead_enabled: boolean;
  device_reply_exit_coalesce_ms: number;
};

export type VoiceTuningPreset = {
  id: string;
  label: string;
  badge: string;
  recommended?: boolean;
  summary: string;
  tuning: VoiceChainTuning;
};

export const DEFAULT_VOICE_CHAIN_TUNING: VoiceChainTuning = Object.freeze({
  greeting_speech_grace_ms: 600,
  empty_greet_handoff_enabled: true,
  greeting_fresh_quiet_ms: 320,
  filler_hedge_delay_ms: 580,
  tts_first_clause_min: 4,
  tts_lookahead_enabled: true,
  device_reply_exit_coalesce_ms: 140,
});

export const VOICE_TUNING_PRESETS: readonly VoiceTuningPreset[] = Object.freeze([
  {
    id: 'fast_420',
    label: '420ms 极速应答档',
    badge: '极速应答 · 干脆连说',
    summary: '纯唤醒约 0.68s 出声、约 1.23s 开麦；适合语速干脆（词后 0.62s 内连说或等「在呢」播完再说）的场景。',
    tuning: {
      greeting_speech_grace_ms: 420,
      empty_greet_handoff_enabled: true,
      greeting_fresh_quiet_ms: 320,
      filler_hedge_delay_ms: 520,
      tts_first_clause_min: 4,
      tts_lookahead_enabled: true,
      device_reply_exit_coalesce_ms: 140,
    },
  },
  {
    id: 'agile_500',
    label: '500ms 灵动甜点档',
    badge: '灵动甜点 · 轻快低盲区',
    summary: '纯唤醒约 0.76s 出声、约 1.31s 开麦；词后留出约 0.70s 换气窗，体感比 600ms 更轻快。',
    tuning: {
      greeting_speech_grace_ms: 500,
      empty_greet_handoff_enabled: true,
      greeting_fresh_quiet_ms: 320,
      filler_hedge_delay_ms: 550,
      tts_first_clause_min: 4,
      tts_lookahead_enabled: true,
      device_reply_exit_coalesce_ms: 140,
    },
  },
  {
    id: 'balanced_600',
    label: '600ms 均衡推荐档',
    badge: '官方推荐 · 速度与防吞平衡',
    recommended: true,
    summary: '纯唤醒约 0.86s 出声、约 1.41s 开麦；词后兼容约 0.80s 自然换气停顿，配合 0 样本秒切消除播后 754ms 捂麦盲区。',
    tuning: { ...DEFAULT_VOICE_CHAIN_TUNING },
  },
  {
    id: 'safe_680',
    label: '680ms 稳健防吞档',
    badge: '稳健防吞 · 慢换气友好',
    summary: '纯唤醒约 0.94s 出声、约 1.49s 开麦；词后兼容约 0.88s 深吸气/慢起音，进一步压低儿童慢连说撞播报窗概率。',
    tuning: {
      greeting_speech_grace_ms: 680,
      empty_greet_handoff_enabled: true,
      greeting_fresh_quiet_ms: 320,
      filler_hedge_delay_ms: 580,
      tts_first_clause_min: 4,
      tts_lookahead_enabled: true,
      device_reply_exit_coalesce_ms: 140,
    },
  },
  {
    id: 'conservative_1200',
    label: '1200ms 保守长窗档',
    badge: '保守长窗 · 慢思考儿童',
    summary: '纯唤醒约 1.46s 出声、约 2.01s 开麦；词后留足约 1.40s 思考换气窗，适合低龄儿童边想边问，代价是纯唤醒应答偏慢。',
    tuning: {
      greeting_speech_grace_ms: 1200,
      empty_greet_handoff_enabled: true,
      greeting_fresh_quiet_ms: 340,
      filler_hedge_delay_ms: 650,
      tts_first_clause_min: 6,
      tts_lookahead_enabled: true,
      device_reply_exit_coalesce_ms: 140,
    },
  },
]);

const TUNING_KEYS: readonly (keyof VoiceChainTuning)[] = [
  'greeting_speech_grace_ms',
  'empty_greet_handoff_enabled',
  'greeting_fresh_quiet_ms',
  'filler_hedge_delay_ms',
  'tts_first_clause_min',
  'tts_lookahead_enabled',
  'device_reply_exit_coalesce_ms',
];

function isIntInRange(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

export function validateVoiceChainTuning(
  value: unknown,
): { ok: true; tuning: VoiceChainTuning } | { ok: false; error: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'tuning 须为参数对象' };
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  for (const k of keys) {
    if (!(TUNING_KEYS as readonly string[]).includes(k)) {
      return { ok: false, error: `未知参数项: ${k}` };
    }
  }
  for (const k of TUNING_KEYS) {
    if (!Object.hasOwn(obj, k)) {
      return { ok: false, error: `缺少必填参数项: ${k}` };
    }
  }
  if (!isIntInRange(obj.greeting_speech_grace_ms, 320, 1600)) {
    return { ok: false, error: 'greeting_speech_grace_ms 须为 320~1600 的整数毫秒' };
  }
  if (typeof obj.empty_greet_handoff_enabled !== 'boolean') {
    return { ok: false, error: 'empty_greet_handoff_enabled 须为布尔值 true/false' };
  }
  if (!isIntInRange(obj.greeting_fresh_quiet_ms, 200, 600)) {
    return { ok: false, error: 'greeting_fresh_quiet_ms 须为 200~600 的整数毫秒' };
  }
  if (obj.greeting_fresh_quiet_ms > obj.greeting_speech_grace_ms) {
    return { ok: false, error: '尾音静稳护栏窗（greeting_fresh_quiet_ms）不得大于首轮静默观察窗（greeting_speech_grace_ms）' };
  }
  if (
    typeof obj.filler_hedge_delay_ms !== 'number' ||
    !Number.isInteger(obj.filler_hedge_delay_ms) ||
    (obj.filler_hedge_delay_ms !== 0 && (obj.filler_hedge_delay_ms < 300 || obj.filler_hedge_delay_ms > 1500))
  ) {
    return { ok: false, error: 'filler_hedge_delay_ms 须为 0（关闭）或 300~1500 的整数毫秒' };
  }
  if (
    typeof obj.tts_first_clause_min !== 'number' ||
    !Number.isInteger(obj.tts_first_clause_min) ||
    (obj.tts_first_clause_min !== 0 && (obj.tts_first_clause_min < 2 || obj.tts_first_clause_min > 20))
  ) {
    return { ok: false, error: 'tts_first_clause_min 须为 0（关闭）或 2~20 的整数字数' };
  }
  if (typeof obj.tts_lookahead_enabled !== 'boolean') {
    return { ok: false, error: 'tts_lookahead_enabled 须为布尔值 true/false' };
  }
  if (!isIntInRange(obj.device_reply_exit_coalesce_ms, 0, 500)) {
    return { ok: false, error: 'device_reply_exit_coalesce_ms 须为 0~500 的整数毫秒' };
  }

  return {
    ok: true,
    tuning: {
      greeting_speech_grace_ms: obj.greeting_speech_grace_ms,
      empty_greet_handoff_enabled: obj.empty_greet_handoff_enabled,
      greeting_fresh_quiet_ms: obj.greeting_fresh_quiet_ms,
      filler_hedge_delay_ms: obj.filler_hedge_delay_ms,
      tts_first_clause_min: obj.tts_first_clause_min,
      tts_lookahead_enabled: obj.tts_lookahead_enabled,
      device_reply_exit_coalesce_ms: obj.device_reply_exit_coalesce_ms,
    },
  };
}

export function resolveVoiceChainTuning(): {
  tuning: VoiceChainTuning;
  source: 'default' | 'override';
  override: RuntimeFlag | null;
} {
  let flag: RuntimeFlag | null = null;
  try {
    flag = configStore.getFlag(VOICE_CHAIN_TUNING_KEY);
  } catch (e) {
    console.error(`[voice-tuning] runtime_flag 读取失败，回落内置推荐默认: ${(e as Error).message}`);
  }
  if (flag) {
    try {
      const parsed: unknown = JSON.parse(flag.value);
      const v = validateVoiceChainTuning(parsed);
      if (v.ok) {
        return { tuning: v.tuning, source: 'override', override: flag };
      }
      console.warn(`[voice-tuning] runtime_flag 内容校验未通过(${v.error})，回落内置推荐默认`);
    } catch {
      console.warn('[voice-tuning] runtime_flag JSON 解析失败，回落内置推荐默认');
    }
  }
  return { tuning: { ...DEFAULT_VOICE_CHAIN_TUNING }, source: 'default', override: null };
}

export function getVoiceChainTuningView() {
  const resolved = resolveVoiceChainTuning();
  return {
    tuning: resolved.tuning,
    defaults: DEFAULT_VOICE_CHAIN_TUNING,
    presets: VOICE_TUNING_PRESETS,
    source: resolved.source,
    override: resolved.override
      ? {
          updated_at: resolved.override.updated_at,
          updated_by: resolved.override.updated_by,
          note: resolved.override.note,
        }
      : null,
    effective: 'next_session' as const,
  };
}

export function saveVoiceChainTuning(value: unknown, updatedBy: string, note = '') {
  const v = validateVoiceChainTuning(value);
  if (!v.ok) {
    throw new Error(v.error);
  }
  const cleanNote = typeof note === 'string' ? note.trim().slice(0, 200) : '';
  configStore.setFlag(VOICE_CHAIN_TUNING_KEY, JSON.stringify(v.tuning), updatedBy, cleanNote);
  return getVoiceChainTuningView();
}

export function resetVoiceChainTuning() {
  const removed = configStore.clearFlag(VOICE_CHAIN_TUNING_KEY);
  return { removed, ...getVoiceChainTuningView() };
}

export function buildDeviceVoiceTuning(t: VoiceChainTuning): DeviceVoiceTuningPayload {
  return {
    version: 1,
    greeting_speech_grace_ms: t.greeting_speech_grace_ms,
    empty_greet_handoff_enabled: t.empty_greet_handoff_enabled,
    greeting_fresh_quiet_ms: t.greeting_fresh_quiet_ms,
  };
}

export function buildWorkerVoiceTuning(t: VoiceChainTuning): WorkerVoiceTuningPayload {
  return {
    version: 1,
    empty_greet_shortcut_enabled: t.empty_greet_handoff_enabled,
    filler_hedge_delay_ms: t.filler_hedge_delay_ms,
    tts_first_clause_min: t.tts_first_clause_min,
    tts_lookahead_enabled: t.tts_lookahead_enabled,
    device_reply_exit_coalesce_ms: t.device_reply_exit_coalesce_ms,
  };
}
