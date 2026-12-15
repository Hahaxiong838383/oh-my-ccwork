import {DEFAULT_VOICE_PROGRESS_WINDOWS, fromLegacy, defaultVoiceCues, matchScene, type CueReceipt, type SceneLibrary, type VoiceCues} from './cue-scenes.js';
import {isAsciiAbbreviationBeforeDot} from './brief-speech.js';
export {DEFAULT_VOICE_PROGRESS_WINDOWS, defaultVoiceCues, type VoiceCues} from './cue-scenes.js';

type Write = (text: string) => Promise<void>;
const defaultLibrary = fromLegacy(defaultVoiceCues);
let library=defaultLibrary;
const next=new Map<string,number>();
export function applySceneLibrary(settings:SceneLibrary) {
  library=settings;
  next.clear();
}
export function applyVoiceCues(settings:VoiceCues) { applySceneLibrary(fromLegacy(settings)); }
const chatCooldowns = new Map<string, ReturnType<typeof setTimeout>>();
const maxCooldowns = 128;

function pick(mode: string, room: string, choices: string[]): string | undefined {
  if (!choices.length) return;
  if (mode !== 'search') {
    if (chatCooldowns.has(room)) return undefined;
    if (chatCooldowns.size >= maxCooldowns) {
      const oldest = chatCooldowns.keys().next().value!;
      clearTimeout(chatCooldowns.get(oldest));
      chatCooldowns.delete(oldest);
    }
    // Remove even when the caller hangs up and the process sits idle.
    const expiry = setTimeout(() => chatCooldowns.delete(room), 8_000);
    expiry.unref();
    chatCooldowns.set(room, expiry);
  }
  const index = (next.get(mode) ?? 0) % choices.length;
  next.set(mode,(index+1) % choices.length);
  return choices[index];
}

// Match the personal worker’s first segment: six scalars at a sentence ending,
// or three at a full-width / space-followed ASCII clause separator (e.g. “好呀，”, “故事——”, “D'accord, ”).
function hasAsciiDotSentenceEnd(chars: string[]): boolean {
  for (let i = 5; i < chars.length - 1; i++) {
    if (chars[i] === '.' && /\s/u.test(chars[i + 1]!) && !isAsciiAbbreviationBeforeDot(chars.slice(0, i).join(''))) {
      return true;
    }
  }
  return false;
}

function hasAsciiClauseEnd(chars: string[]): boolean {
  for (let i = 2; i < chars.length - 1; i++) {
    if ((chars[i] === ',' || chars[i] === ':') && /\s/u.test(chars[i + 1]!)) {
      return true;
    }
  }
  return false;
}

function speakable(text: string): boolean {
  const chars = Array.from(text);
  return /[。！？；!?;…~～\n]/u.test(chars.slice(5).join(''))
    || /[，：]/u.test(chars.slice(2).join(''))
    || chars.slice(2).join('').includes('——')
    || hasAsciiDotSentenceEnd(chars)
    || hasAsciiClauseEnd(chars);
}

export function isVoiceCompletion(room: string | undefined, fromHeader: boolean): boolean {
  // The registered worker adds its signed room as a query. Text and admin use the session header.
  return !fromHeader && /^pv-[a-f0-9]{32}$/.test(room ?? '');
}

export async function withVoiceProgress<T>(
  room: string,
  run: (body: Write, searchStarted: () => void, suppressCue: () => void) => Promise<T>,
  write: Write,
  signal: AbortSignal,
  options: {chatWaitMs?:number;searchWaitMs?:number;text?:string;writeCue?:Write;onCue?:(receipt:CueReceipt)=>void;useDefaultLibrary?:boolean} = {},
): Promise<T> {
  const snapshot=options.useDefaultLibrary ? defaultLibrary : library;
  let {scene,keyword}=matchScene(snapshot.scenes,options.text??'');
  const resolvedWait = (s: typeof scene) => s.id === 'chat' && s.waitMs === 950 ? DEFAULT_VOICE_PROGRESS_WINDOWS.chatWaitMs : s.waitMs;
  let first = true;
  let buffer = '';
  let queue = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function send(text: string, output = write, onSent?:()=>void) {
    if (!text) return queue;
    queue = queue.then(async () => {
      signal.throwIfAborted();
      await output(text);
      onSent?.();
    });
    // A timer write may reject before the model completes. The primary stream
    // still observes that same rejection on its next write or final drain.
    void queue.catch(() => {});
    return queue;
  }
  function flush() {
    clearTimeout(timer);
    first = false;
    const text = buffer;
    buffer = '';
    return send(text);
  }
  function deadline() {
    if (!first || signal.aborted) return;
    const phrase = scene.enabled ? pick(scene.id,room,scene.phrases) : undefined;
    if (phrase) void send(phrase,options.writeCue ?? write,()=>options.onCue?.({sceneId:scene.id,sceneName:scene.name,keyword,
      trigger:scene.id==='search'?'lookup':keyword?'keyword':'default',phrase,revision:snapshot.revision,at:Date.now()}));
    void flush();
  }
  function schedule(ms: number) {
    clearTimeout(timer);
    timer = setTimeout(deadline, ms);
  }
  schedule(options.chatWaitMs??resolvedWait(scene));
  try {
    const result = await run(async text => {
      signal.throwIfAborted();
      if (!first) { await send(text); return; }
      buffer += text;
      if (speakable(buffer) || buffer.length >= 256) await flush();
    }, () => {
      if (first && scene.id !== 'search') {
        scene=snapshot.scenes.find(s=>s.id==='search')!;
        keyword=null;
        schedule(options.searchWaitMs??scene.waitMs);
      }
    }, () => {
      // The caller resolves the style before its first write or network await.
      clearTimeout(timer);
      first = false;
    });
    signal.throwIfAborted();
    await flush();
    return result;
  } finally {
    clearTimeout(timer);
    first = false;
  }
}
