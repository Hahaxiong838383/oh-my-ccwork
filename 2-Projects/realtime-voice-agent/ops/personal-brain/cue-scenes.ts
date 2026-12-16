import type {DatabaseSync} from 'node:sqlite';
import {z} from 'zod';

const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER-1);
const wait = z.number().int().min(100).max(3000);
const phrase = z.string().trim().min(6).max(40).regex(/^[^\p{Cc}<>。！？!?]+[。！？!?]$/u);
const phrases = z.array(phrase).max(12);
const label = z.string().trim().min(1).max(32).regex(/^[^\p{Cc}<>]+$/u);
export const cuesSchema = z.object({revision, chat:phrases, search:phrases, chatWaitMs:wait, searchWaitMs:wait}).strict();
export type VoiceCues = z.infer<typeof cuesSchema>;
export const DEFAULT_VOICE_PROGRESS_WINDOWS = {chatWaitMs:350, searchWaitMs:250} as const;
export const defaultVoiceCues:VoiceCues = {...DEFAULT_VOICE_PROGRESS_WINDOWS,revision:0,
  chat:['让我想一想。','我想一下啊。','这个我想想。'],search:['我来查一下。','让我查一查。','我看下资料。']};

const normalized = (s:string) => s.normalize('NFKC').toLowerCase().replace(/\s+/gu,'');
const unique = (list:string[]) => new Set(list.map(normalized)).size===list.length;
const sceneSchema = z.object({
  id:z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),name:label,keywords:z.array(label).max(32).refine(unique),
  phrases,waitMs:wait,enabled:z.boolean(),
}).strict();
export const scenesSchema = z.object({revision,scenes:z.array(sceneSchema).min(2).max(32)}).strict().refine(({scenes})=>
  unique(scenes.map(s=>s.id)) && unique(scenes.map(s=>s.name)) &&
  ['chat','search'].every(id=>scenes.some(s=>s.id===id && !s.keywords.length)));
export type SceneLibrary = z.infer<typeof scenesSchema>;
export type CueScene = SceneLibrary['scenes'][number];
export type CueReceipt = {sceneId:string;sceneName:string;revision:number;trigger:'keyword'|'lookup'|'default';keyword:string|null;phrase:string;at:number};

function preset(id:string,name:string,keywords:string[],lines:string[],waitMs=350):CueScene {
  return {id,name,keywords,phrases:lines,waitMs,enabled:true};
}
const presets = [
  preset('greeting','问候',['早上好','晚上好','好久不见'],['听到你的声音啦。','好呀，我在这儿。']),
  preset('thanks','致谢',['谢谢你','多亏你','太感谢'],['收到你的心意啦。','这份心意我收到啦。']),
  preset('comfort','安慰与倾听',['好难过','有点难过','不开心','心情不好','特别焦虑'],['我在听，你慢慢说。','我陪你聊一会儿。']),
  preset('celebrate','分享好消息',['好消息','太高兴了','我成功了','太开心了'],['听起来是件好事。','我也替你高兴呀。']),
  preset('task','任务与规划',['帮我规划','帮我安排','列个计划','列一份计划'],['我先理一下顺序。','我帮你分几步想。']),
  preset('story','讲故事',['讲故事','讲个故事','讲一个故事','编个故事','讲个童话'],['好呀，我想个开头。','让我把故事串起来。']),
  preset('question','解释与提问',['为什么','怎么理解','讲讲原理'],['我来理一理思路。','我换个角度想想。']),
  preset('opinion','讨论观点',['你怎么看','你的看法','你怎么想'],['我说说我的想法。','让我想想怎么看。']),
  preset('resume','回到刚才的话题',['接着刚才','回到刚才','接着上面说'],['好，我们接着聊。','我接着刚才的话说。']),
];
const builtins=new Set(presets.map(s=>s.id));
export function fromLegacy(c:VoiceCues):SceneLibrary {
  return {revision:c.revision,scenes:[preset('chat','日常聊天',[],c.chat,c.chatWaitMs),
    preset('search','联网查询',[],c.search,c.searchWaitMs),...presets]};
}
export function toLegacy(library:SceneLibrary):VoiceCues {
  const chat=library.scenes.find(s=>s.id==='chat')!,search=library.scenes.find(s=>s.id==='search')!;
  return {revision:library.revision,chat:chat.enabled?chat.phrases:[],search:search.enabled?search.phrases:[],
    chatWaitMs:chat.waitMs,searchWaitMs:search.waitMs};
}
export function mergeLegacy(library:SceneLibrary,c:VoiceCues):SceneLibrary {
  return {revision:c.revision,scenes:library.scenes.map(scene=>{
    if (scene.id!=='chat' && scene.id!=='search') return scene;
    const lines=c[scene.id], waitMs=scene.id==='chat'?c.chatWaitMs:c.searchWaitMs;
    return !scene.enabled && !lines.length ? {...scene,waitMs} : {...scene,phrases:lines,enabled:true,waitMs};
  })};
}
export function readSceneLibrary(db:DatabaseSync,owner:string):SceneLibrary {
  const row=db.prepare('SELECT revision,settings,scene_settings FROM personal_voice_cues WHERE owner=?').get(owner);
  if (!row) return fromLegacy(defaultVoiceCues);
  const legacy=cuesSchema.parse(JSON.parse(String(row.settings)));
  if (!row.scene_settings) return fromLegacy(legacy);
  const library=scenesSchema.parse(JSON.parse(String(row.scene_settings)));
  // An older binary may have updated the two legacy groups during rollback.
  return row.revision===library.revision ? library : mergeLegacy(library,legacy);
}

export function matchScene(scenes:CueScene[],text:string) {
  const input=normalized(text);
  let scene=scenes.find(s=>s.id==='chat')!, keyword:string|null=null, score=0;
  for (const candidate of scenes) {
    if (!candidate.enabled || candidate.id==='chat' || candidate.id==='search') continue;
    for (const term of candidate.keywords) {
      const word=normalized(term);
      if (!input.includes(word)) continue;
      const priority=2*Array.from(word).length+(builtins.has(candidate.id)?0:1);
      if (priority>score) {scene=candidate;keyword=term;score=priority;}
    }
  }
  return {scene,keyword};
}

export function prewarmPhrases(library:SceneLibrary) {
  const active=library.scenes.filter(s=>s.enabled), lines=new Set<string>();
  const length=Math.max(0,...active.map(s=>s.phrases.length));
  for (let i=0;i<length;i++) for (const scene of active) if (i<scene.phrases.length) lines.add(scene.phrases[i]);
  return {revision:library.revision,phrases:[...lines]};
}
