import { z } from 'zod';
import { audio, boundedArray, check, image, text } from './manifest-fields.js';
import { digest, id, type Kind } from './protocol.js';

// Pick exactly one strict schema. A mixed array cannot fall back to the other dialect.
export function isHostManifest(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  if ('mechanic' in raw) return true;
  const first = 'entries' in raw && Array.isArray(raw.entries) && raw.entries[0];
  return !!first && typeof first === 'object' && 'tank' in first;
}

const identity = { schema_version:z.literal(1), activity_id:id, period_id:id };
const nonnegativeInt = z.number().int().nonnegative();
const pixel = z.number().finite().nonnegative();
const viewport = z.tuple([pixel,pixel,pixel,pixel]).refine(([x,y,w,h]) =>
  w > 0 && h > 0 && x + w <= 800 && y + h <= 480);
const entry = z.object({
  ...identity,
  entries:boundedArray(z.object({
    tank:nonnegativeInt.max(3), image, rect:viewport, hit:viewport,
  }).strict(),4),
}).strict();
const pair = z.object({
  ...identity, mechanic:z.literal('pair_v1'),
  config:z.object({
    title:text, pairs:boundedArray(z.object({id,left:text,right:text}).strict(),6,2),
  }).strict(),
}).strict();

function catalogMap<T extends z.ZodTypeAny>(item:T, max:number) {
  return z.preprocess(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const keys = Object.keys(value);
    if (keys.length && keys.length <= max && !keys.includes('__proto__')) return value;
  },z.record(id,item));
}

// Scene coordinates are relative to the parent layer. They can be negative or fractional.
const coord = z.number().min(-16384).max(16384);
const extent = coord.positive();
const point = z.tuple([coord,coord]);
const rect = z.tuple([coord,coord,extent,extent]);
const alpha = z.number().min(0).max(1);
const seconds = z.number().nonnegative().max(3600);
const duration = z.number().int().positive().max(3600000);
const layer = z.object({asset:id,rect}).strict();
const scene = z.object({layers:boundedArray(layer,256)}).strict();
const node = z.object({
  states:z.object({accumulating:scene,clickable:scene,completed:scene,locked:scene}).strict(),
}).strict();
const frame = z.object({
  at_sec:seconds,alpha,rect,easing:z.enum(['smooth','linear']).optional(),
}).strict();
const actor = z.discriminatedUnion('track',[
  layer.extend({track:z.literal('static')}),
  layer.extend({track:z.literal('pulse'),period_sec:seconds.positive(),rotate:z.boolean().optional()}),
  layer.extend({track:z.literal('smoke'),period_sec:seconds.positive()}),
  layer.extend({track:z.enum(['fade_in','fade_out']),fade_sec:seconds.positive()}),
  layer.extend({track:z.literal('orbit'),initial_alpha:alpha,period_sec:seconds.positive(),radius:extent}),
  layer.extend({
    track:z.literal('keyframes'),keyframes:boundedArray(frame,128),
    stamp_order:nonnegativeInt.max(63).optional(),storyboard_order:boundedArray(nonnegativeInt.max(63),64).optional(),
    orbit:z.object({
      depth_ratio:alpha,duration_sec:seconds.positive(),offset:point,period_sec:seconds.positive(),start_sec:seconds,
    }).strict().optional(),
  }),
]);
const animation = z.object({
  actors:boundedArray(actor,64,0), audio_path:audio, duration_ms:duration, scene:id.optional(),
}).strict().refine(a => (a.actors.length === 0) === (a.scene !== undefined));
const reveal = z.object({
  actors:boundedArray(actor,64), background_alpha:alpha, background_color:z.string().regex(/^#[\da-f]{6}$/i),
  background_fade_with_actor:nonnegativeInt.max(63), duration_ms:duration, scene_asset:id,
  source_nodes:boundedArray(z.string().regex(/^\d{1,16}:\d{1,16}$/),64),
}).strict();
const art = z.object({
  back_asset:id.optional(), final_timeline:id, intro_audio_path:audio, track_rect:rect,
  centers:boundedArray(point,64), layouts:boundedArray(boundedArray(point,64),65),
  nodes:boundedArray(node,64), animations:boundedArray(animation,64),
  reveals:boundedArray(z.union([z.object({}).strict(),reveal]),64).optional(),
  node_voice_phase:z.literal('reward').optional(),
}).strict();
const play = z.object({
  id, title:text, intro:text, tip:text, voice:boundedArray(text,64), node_ids:boundedArray(id,64),
  threshold_ms:boundedArray(z.number().int().safe().nonnegative(),64),
  reveal_counts:boundedArray(nonnegativeInt.max(64),64),
}).strict();
const day = z.string().date();
const timeline = z.object({
  ...identity, mechanic:z.literal('timeline_v1'),
  config:z.object({
    schema_version:z.literal(1), enabled:z.boolean(), event_id:id, start_day_cst:day, end_day_cst:day.nullable(),
    max_tick_gap_ms:duration, popup_days:nonnegativeInt.max(366), plays:boundedArray(play,16),
  }).strict(),
  catalog:z.object({
    schema_version:z.literal(1),
    assets:catalogMap(z.object({path:image,sha256:digest,size:z.tuple([extent.int(),extent.int()])}).strict(),1024),
    scenes:catalogMap(scene,256), play_art:catalogMap(art,16),
    home_counters:z.object({
      centers_x:boundedArray(coord,16), locked_opacity:alpha, source_font:text, source_font_size:extent,
      source_stroke_align:z.literal('OUTSIDE'), source_stroke_width:coord.nonnegative(), top:coord,
    }).strict(),
    presentation_timing:z.object({reward_popup_ms:duration}).strict(),
  }).strict(),
}).strict();

function checkTimeline(data:z.infer<typeof timeline>, files:Map<string,string>) {
  const {config,catalog} = data;
  const {assets,scenes,play_art} = catalog;
  const hasAsset = (key:string) => Object.hasOwn(assets,key);
  const checkLayers = (s:z.infer<typeof scene>) => check(s.layers.every(l => hasAsset(l.asset)));
  function checkActors(performance:z.infer<typeof animation> | z.infer<typeof reveal>) {
    for (const a of performance.actors) {
      check(hasAsset(a.asset));
      if (a.track === 'keyframes') {
        check(a.keyframes.every((f,i,frames) => f.at_sec <= performance.duration_ms / 1000
          && (!i || f.at_sec > frames[i-1].at_sec)));
      }
    }
  }

  // Multiple asset IDs can share one file. Every declaration must match the actual bytes.
  for (const a of Object.values(assets)) check(files.get(a.path) === a.sha256);
  for (const s of Object.values(scenes)) checkLayers(s);
  check(Object.hasOwn(scenes,'home'));
  check(config.event_id === data.activity_id && (!config.end_day_cst || config.end_day_cst >= config.start_day_cst));
  check(config.plays.length === catalog.home_counters.centers_x.length
    && config.plays.length === Object.keys(play_art).length
    && new Set(config.plays.map(p => p.id)).size === config.plays.length);
  const ids = config.plays.flatMap(p => p.node_ids);
  check(ids.length <= 512 && new Set(ids).size === ids.length);
  for (const p of config.plays) {
    check(Object.hasOwn(play_art,p.id));
    const art = play_art[p.id];
    const n = p.node_ids.length;
    check([p.voice,p.threshold_ms,p.reveal_counts,art.nodes,art.animations,art.centers].every(a => a.length === n));
    check(art.layouts.length === n+1 && art.layouts.every(row => row.length === n));
    check(p.threshold_ms.every((v,i,values) => !i || v > values[i-1]));
    check(p.reveal_counts.every((v,i,values) => v <= n && (!i || v >= values[i-1])));
    check(hasAsset(art.back_asset ?? 'back-button') && Object.hasOwn(scenes,art.final_timeline) && files.has(art.intro_audio_path));
    for (const node of art.nodes) for (const state of Object.values(node.states)) checkLayers(state);
    for (const a of art.animations) {
      check(files.has(a.audio_path) && (!a.scene || Object.hasOwn(scenes,a.scene)));
      checkActors(a);
    }
    if (art.reveals) {
      check(art.reveals.length === n);
      let count = 0;
      for (const [i,r] of art.reveals.entries()) {
        if ('actors' in r) {
          check(hasAsset(r.scene_asset) && r.background_fade_with_actor < r.actors.length);
          checkActors(r);
          count++;
        }
        check(p.reveal_counts[i] === count);
      }
    }
  }
  return data;
}

export function checkHostManifest(raw:unknown, kind:Kind, files:Map<string,string>) {
  if (kind === 'entry') {
    const data = entry.parse(raw);
    check(new Set(data.entries.map(e => e.tank)).size === data.entries.length);
    for (const e of data.entries) {
      const [x,y,w,h] = e.rect;
      const [a,b,c,d] = e.hit;
      check(files.has(e.image) && x < a+c && a < x+w && y < b+d && b < y+h);
    }
    return data;
  }
  if (raw && typeof raw === 'object' && 'mechanic' in raw && raw.mechanic === 'pair_v1') {
    const data = pair.parse(raw);
    const pairs = data.config.pairs;
    for (const key of ['id','left','right'] as const) {
      check(new Set(pairs.map(p => p[key].trim())).size === pairs.length);
    }
    return data;
  }
  return checkTimeline(timeline.parse(raw),files);
}
