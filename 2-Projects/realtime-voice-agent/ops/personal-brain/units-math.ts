/**
 * Scenario 18: Deterministic arithmetic, dimensional unit conversion,
 * missing-condition clarification (e.g. mass <-> volume density),
 * and per-room oral operand/unit revision ("改成 375").
 */

export type UnitDimension = 'temperature' | 'time' | 'length' | 'mass' | 'volume' | 'area' | 'speed' | 'data';

export type UnitSpec = {
  id: string;
  dimension: UnitDimension;
  symbol: string;
  zhName: string;
  aliases: string[];
  toBase: (v: number) => number;
  fromBase: (v: number) => number;
};

export type CalcState =
  | {
      kind: 'unit';
      value: number;
      fromUnitId: string;
      toUnitId: string;
      densityKgPerL?: number;
      densityLabel?: string;
      updatedAt: number;
    }
  | {
      kind: 'compound_time';
      parts: Array<{ value: number; unitId: string }>;
      toUnitId: string;
      updatedAt: number;
    }
  | {
      kind: 'math';
      expression: string;
      operands: number[];
      result: number;
      pendingRevision?: { from: string; replacement: string };
      updatedAt: number;
    }
  | {
      kind: 'pending_density';
      value: number;
      fromUnitId: string;
      toUnitId: string;
      updatedAt: number;
    };

export type CalcToolArgs =
  | { op: 'convert'; value: number; from: string; to: string; densityKgPerL?: number }
  | { op: 'compound_convert'; parts: Array<{ value: number; unit: string }>; to: string }
  | { op: 'arithmetic'; expression: string }
  | { op: 'clarify_density'; value: number; from: string; to: string };

export type CalcResult = {
  text: string;
  args: CalcToolArgs;
  value?: number;
  unitSymbol?: string;
  unitZh?: string;
  exact?: boolean;
  needsClarification?: boolean;
  nextState: CalcState;
};

const linear = (factor: number) => ({
  toBase: (v: number) => v * factor,
  fromBase: (v: number) => v / factor,
});

const UNITS: readonly UnitSpec[] = [
  // Temperature (base: Celsius)
  { id: 'C', dimension: 'temperature', symbol: '°C', zhName: '摄氏度', aliases: ['摄氏度', '摄氏', '℃', '°c', 'c', '度c'], toBase: (v) => v, fromBase: (v) => v },
  { id: 'F', dimension: 'temperature', symbol: '°F', zhName: '华氏度', aliases: ['华氏度', '华氏', '℉', '°f', 'f', '度f'], toBase: (v) => ((v - 32) * 5) / 9, fromBase: (v) => (v * 9) / 5 + 32 },
  { id: 'K', dimension: 'temperature', symbol: 'K', zhName: '开尔文', aliases: ['开尔文', '绝对温度', 'k'], toBase: (v) => v - 273.15, fromBase: (v) => v + 273.15 },

  // Time (base: seconds)
  { id: 'ms', dimension: 'time', symbol: 'ms', zhName: '毫秒', aliases: ['毫秒', 'ms'], ...linear(0.001) },
  { id: 's', dimension: 'time', symbol: 's', zhName: '秒', aliases: ['秒钟', '秒', 'sec', 's'], ...linear(1) },
  { id: 'min', dimension: 'time', symbol: 'min', zhName: '分钟', aliases: ['分钟', '分', 'mins', 'min'], ...linear(60) },
  { id: 'h', dimension: 'time', symbol: 'h', zhName: '小时', aliases: ['个小时', '小时', '钟头', '时', 'hrs', 'hr', 'h'], ...linear(3600) },
  { id: 'd', dimension: 'time', symbol: 'd', zhName: '天', aliases: ['天', '日', 'days', 'day'], ...linear(86400) },

  // Length (base: meters)
  { id: 'mm', dimension: 'length', symbol: 'mm', zhName: '毫米', aliases: ['毫米', '公厘', 'mm'], ...linear(0.001) },
  { id: 'cm', dimension: 'length', symbol: 'cm', zhName: '厘米', aliases: ['厘米', '公分', 'cm'], ...linear(0.01) },
  { id: 'dm', dimension: 'length', symbol: 'dm', zhName: '分米', aliases: ['分米', 'dm'], ...linear(0.1) },
  { id: 'm', dimension: 'length', symbol: 'm', zhName: '米', aliases: ['公尺', '米', 'm'], ...linear(1) },
  { id: 'km', dimension: 'length', symbol: 'km', zhName: '公里', aliases: ['千米', '公里', 'km'], ...linear(1000) },
  { id: 'in', dimension: 'length', symbol: 'in', zhName: '英寸', aliases: ['英寸', '吋', 'inch', 'inches', 'in'], ...linear(0.0254) },
  { id: 'ft', dimension: 'length', symbol: 'ft', zhName: '英尺', aliases: ['英尺', '呎', 'feet', 'foot', 'ft'], ...linear(0.3048) },
  { id: 'yd', dimension: 'length', symbol: 'yd', zhName: '码', aliases: ['码', 'yards', 'yard', 'yd'], ...linear(0.9144) },
  { id: 'mi', dimension: 'length', symbol: 'mi', zhName: '英里', aliases: ['英里', '迈', 'miles', 'mile', 'mi'], ...linear(1609.344) },
  { id: 'nmi', dimension: 'length', symbol: 'nmi', zhName: '海里', aliases: ['海里', 'nmi'], ...linear(1852) },

  // Mass (base: kilograms)
  { id: 'mg', dimension: 'mass', symbol: 'mg', zhName: '毫克', aliases: ['毫克', 'mg'], ...linear(1e-6) },
  { id: 'g', dimension: 'mass', symbol: 'g', zhName: '克', aliases: ['克', 'g'], ...linear(0.001) },
  { id: 'kg', dimension: 'mass', symbol: 'kg', zhName: '公斤', aliases: ['千克', '公斤', 'kg'], ...linear(1) },
  { id: 'jin', dimension: 'mass', symbol: '斤', zhName: '斤', aliases: ['市斤', '斤'], ...linear(0.5) },
  { id: 'liang', dimension: 'mass', symbol: '两', zhName: '两', aliases: ['市两', '两'], ...linear(0.05) },
  { id: 't', dimension: 'mass', symbol: 't', zhName: '吨', aliases: ['公吨', '吨'], ...linear(1000) },
  { id: 'lb', dimension: 'mass', symbol: 'lb', zhName: '磅', aliases: ['磅', 'lbs', 'lb'], ...linear(0.45359237) },
  { id: 'oz', dimension: 'mass', symbol: 'oz', zhName: '盎司', aliases: ['盎司', 'oz'], ...linear(0.028349523125) },

  // Volume (base: liters)
  { id: 'ml', dimension: 'volume', symbol: 'mL', zhName: '毫升', aliases: ['毫升', '立方厘米', 'cc', 'ml'], ...linear(0.001) },
  { id: 'l', dimension: 'volume', symbol: 'L', zhName: '升', aliases: ['公升', '升', 'liter', 'liters', 'l'], ...linear(1) },
  { id: 'm3', dimension: 'volume', symbol: 'm³', zhName: '立方米', aliases: ['立方米', '方', 'm3', 'm³'], ...linear(1000) },
  { id: 'gal', dimension: 'volume', symbol: 'gal', zhName: '美制加仑', aliases: ['美制加仑', '加仑', 'gal'], ...linear(3.785411784) },
  { id: 'cup', dimension: 'volume', symbol: 'cup', zhName: '杯', aliases: ['美制杯', '杯', 'cups', 'cup'], ...linear(0.2365882365) },

  // Area (base: square meters)
  { id: 'cm2', dimension: 'area', symbol: 'cm²', zhName: '平方厘米', aliases: ['平方厘米', 'cm2', 'cm²'], ...linear(1e-4) },
  { id: 'm2', dimension: 'area', symbol: 'm²', zhName: '平方米', aliases: ['平方米', '平米', '平方', 'm2', 'm²'], ...linear(1) },
  { id: 'ha', dimension: 'area', symbol: 'ha', zhName: '公顷', aliases: ['公顷', 'ha'], ...linear(10_000) },
  { id: 'km2', dimension: 'area', symbol: 'km²', zhName: '平方公里', aliases: ['平方公里', '平方千米', 'km2', 'km²'], ...linear(1_000_000) },
  { id: 'mu', dimension: 'area', symbol: '亩', zhName: '亩', aliases: ['市亩', '亩'], ...linear(2000 / 3) },
  { id: 'ft2', dimension: 'area', symbol: 'ft²', zhName: '平方英尺', aliases: ['平方英尺', 'ft2', 'ft²'], ...linear(0.09290304) },

  // Speed (base: m/s)
  { id: 'mps', dimension: 'speed', symbol: 'm/s', zhName: '米每秒', aliases: ['米每秒', '米/秒', 'm/s'], ...linear(1) },
  { id: 'kmh', dimension: 'speed', symbol: 'km/h', zhName: '公里每小时', aliases: ['公里每小时', '千米每小时', '公里/小时', 'km/h', 'kmh'], ...linear(1 / 3.6) },
  { id: 'mph', dimension: 'speed', symbol: 'mph', zhName: '英里每小时', aliases: ['英里每小时', '英里/小时', 'mph'], ...linear(0.44704) },
  { id: 'knot', dimension: 'speed', symbol: 'kn', zhName: '节', aliases: ['海里每小时', '节', 'knot', 'knots'], ...linear(1852 / 3600) },

  // Data (base: bytes, binary 1024)
  { id: 'B', dimension: 'data', symbol: 'B', zhName: '字节', aliases: ['字节'], ...linear(1) },
  { id: 'KB', dimension: 'data', symbol: 'KB', zhName: 'KB', aliases: ['kb', '千字节'], ...linear(1024) },
  { id: 'MB', dimension: 'data', symbol: 'MB', zhName: 'MB', aliases: ['mb', '兆字节', '兆'], ...linear(1024 ** 2) },
  { id: 'GB', dimension: 'data', symbol: 'GB', zhName: 'GB', aliases: ['gb', '吉字节'], ...linear(1024 ** 3) },
  { id: 'TB', dimension: 'data', symbol: 'TB', zhName: 'TB', aliases: ['tb', '太字节'], ...linear(1024 ** 4) },
];

const UNIT_BY_ID = new Map<string, UnitSpec>(UNITS.map((u) => [u.id, u]));
const ALIAS_ENTRIES: Array<{ alias: string; unit: UnitSpec }> = UNITS
  .flatMap((unit) => unit.aliases.map((alias) => ({ alias: alias.toLowerCase(), unit })))
  .sort((a, b) => b.alias.length - a.alias.length);

const UNIT_ALIAS_PATTERN = ALIAS_ENTRIES
  .map((e) => e.alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');

export function lookupUnit(raw: string): UnitSpec | undefined {
  const key = raw.trim().toLowerCase();
  return ALIAS_ENTRIES.find((e) => e.alias === key)?.unit;
}

const ZH_DIGITS: Readonly<Record<string, number>> = Object.freeze({
  '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '俩': 2, '三': 3, '四': 4,
  '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
});

export function parseNumberToken(raw: string): number | undefined {
  const s = raw.normalize('NFKC').trim().replace(/,/g, '');
  if (!s) return undefined;
  if (/^[+-]?\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
  }
  if (s === '半') return 0.5;
  let sign = 1;
  let rest = s;
  if (rest.startsWith('负') || rest.startsWith('-')) {
    sign = -1;
    rest = rest.slice(1);
  }
  if (!/^[零〇一二两三四五六七八九十百千万亿点半]+$/u.test(rest)) return undefined;
  const [intPart, decPart] = rest.split('点');
  if (rest.includes('点') && (!decPart || decPart.includes('点'))) return undefined;

  let total = 0;
  let section = 0;
  let current = 0;
  let sawAny = false;
  for (const ch of intPart) {
    if (ch in ZH_DIGITS) {
      current = ZH_DIGITS[ch];
      sawAny = true;
    } else if (ch === '十') {
      section += (current === 0 && !sawAny ? 1 : current || 1) * 10;
      current = 0;
      sawAny = true;
    } else if (ch === '百') {
      section += (current || 1) * 100;
      current = 0;
      sawAny = true;
    } else if (ch === '千') {
      section += (current || 1) * 1000;
      current = 0;
      sawAny = true;
    } else if (ch === '万') {
      total += (section + current || 1) * 10_000;
      section = 0;
      current = 0;
      sawAny = true;
    } else if (ch === '亿') {
      total += (section + current || 1) * 100_000_000;
      section = 0;
      current = 0;
      sawAny = true;
    } else if (ch === '半') {
      section += 0.5;
      sawAny = true;
    }
  }
  let value = total + section + current;
  if (decPart) {
    let frac = '';
    for (const ch of decPart) {
      if (!(ch in ZH_DIGITS)) return undefined;
      frac += String(ZH_DIGITS[ch]);
    }
    value += Number('0.' + frac);
  }
  return sawAny ? sign * value : undefined;
}

const NUM_TOKEN = '(?:负|-)?(?:\\d+(?:\\.\\d+)?|[零〇一二两三四五六七八九十百千万亿点]+|半)';

function formatValue(val: number, preferredDecimals?: number): { text: string; exact: boolean; rounded: number } {
  if (!Number.isFinite(val)) throw new Error('calc_non_finite');
  const nearInt = Math.round(val);
  if (Math.abs(val - nearInt) < 1e-9) {
    return { text: String(nearInt), exact: true, rounded: nearInt };
  }
  // Check exact representation up to 4 decimals
  for (let d = 1; d <= 4; d++) {
    const scaled = val * 10 ** d;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-7) {
      const fixed = Number(val.toFixed(d));
      return { text: String(fixed), exact: true, rounded: fixed };
    }
  }
  const decimals = preferredDecimals ?? (Math.abs(val) >= 100 ? 1 : Math.abs(val) >= 1 ? 2 : 4);
  const rounded = Number(val.toFixed(decimals));
  return { text: rounded.toFixed(decimals).replace(/\.?0+$/, ''), exact: false, rounded };
}

function renderUnitOutput(val: number, from: UnitSpec, to: UnitSpec, resultVal: number, densityNote?: string): { text: string; exact: boolean; rounded: number } {
  const decimals = to.dimension === 'temperature' ? 1 : undefined;
  const formatted = formatValue(resultVal, decimals);
  const approx = formatted.exact ? '' : '约 ';
  const inText = `${formatValue(val).text} ${from.zhName}`;
  const outDisplay = to.dimension === 'temperature' ? `${approx}${formatted.text}${to.symbol}` : `${approx}${formatted.text} ${to.zhName}（${formatted.text} ${to.symbol}）`;
  const spokenExtra = to.dimension === 'temperature' ? `（${approx}${formatted.text} ${to.zhName}）` : '';
  const note = densityNote ? `（${densityNote}）` : '';
  return {
    text: `${inText}等于${outDisplay}${spokenExtra}${note}。`,
    exact: formatted.exact,
    rounded: formatted.rounded,
  };
}

function parseExplicitDensity(text: string): { kgPerL: number; label: string } | undefined {
  // Explicit numeric density: "密度 0.8", "密度是 0.92 克每毫升", "密度 800 公斤每立方米"
  const m = new RegExp(`密度(?:为|是|按)?\\s*(${NUM_TOKEN})\\s*(克每毫升|g/ml|g/cm3|g/cm³|公斤每升|千克每升|kg/l|公斤每立方米|千克每立方米|kg/m3|kg/m³)?`, 'iu').exec(text);
  if (m) {
    const val = parseNumberToken(m[1]);
    if (val !== undefined && val > 0) {
      const u = (m[2] ?? '').toLowerCase();
      if (u === '公斤每立方米' || u === '千克每立方米' || u === 'kg/m3' || u === 'kg/m³') {
        return { kgPerL: val / 1000, label: `按密度 ${val} kg/m³ 计算` };
      }
      return { kgPerL: val, label: `按密度 ${val} kg/L 计算` };
    }
  }
  if (/(?:纯水|清水|自来水|按水算|如果是水|是水|水的话|水的密度|公斤水|克水|升水|毫升水)/u.test(text) || /^水[呢吧呀啊。！!]*$/u.test(text.trim())) {
    return { kgPerL: 1, label: '按纯水密度约 1 公斤每升估算' };
  }
  return undefined;
}

function convertWithDensity(
  value: number,
  from: UnitSpec,
  to: UnitSpec,
  density: { kgPerL: number; label: string },
  now: number,
): CalcResult {
  let resultVal: number;
  if (from.dimension === 'mass' && to.dimension === 'volume') {
    const kg = from.toBase(value);
    const liters = kg / density.kgPerL;
    resultVal = to.fromBase(liters);
  } else {
    const liters = from.toBase(value);
    const kg = liters * density.kgPerL;
    resultVal = to.fromBase(kg);
  }
  const rendered = renderUnitOutput(value, from, to, resultVal, density.label);
  return {
    text: rendered.text,
    args: { op: 'convert', value, from: from.id, to: to.id, densityKgPerL: density.kgPerL },
    value: rendered.rounded,
    unitSymbol: to.symbol,
    unitZh: to.zhName,
    exact: rendered.exact,
    nextState: {
      kind: 'unit',
      value,
      fromUnitId: from.id,
      toUnitId: to.id,
      densityKgPerL: density.kgPerL,
      densityLabel: density.label,
      updatedAt: now,
    },
  };
}

function runUnitConversion(
  value: number,
  from: UnitSpec,
  to: UnitSpec,
  rawText: string,
  now: number,
  inheritedDensity?: { kgPerL: number; label: string },
): CalcResult {
  if (from.dimension === to.dimension) {
    const base = from.toBase(value);
    const resultVal = to.fromBase(base);
    const rendered = renderUnitOutput(value, from, to, resultVal);
    return {
      text: rendered.text,
      args: { op: 'convert', value, from: from.id, to: to.id },
      value: rendered.rounded,
      unitSymbol: to.symbol,
      unitZh: to.zhName,
      exact: rendered.exact,
      nextState: { kind: 'unit', value, fromUnitId: from.id, toUnitId: to.id, updatedAt: now },
    };
  }
  const isMassVol =
    (from.dimension === 'mass' && to.dimension === 'volume') ||
    (from.dimension === 'volume' && to.dimension === 'mass');
  if (isMassVol) {
    const density = parseExplicitDensity(rawText) ?? inheritedDensity;
    if (density) {
      return convertWithDensity(value, from, to, density, now);
    }
    return {
      text: `${from.zhName}是${from.dimension === 'mass' ? '质量' : '体积'}单位，${to.zhName}是${to.dimension === 'mass' ? '质量' : '体积'}单位，两者换算需要知道是什么物质或者它的密度（例如水的密度约 1 公斤每升）。你想按哪种物质或密度来换算？`,
      args: { op: 'clarify_density', value, from: from.id, to: to.id },
      needsClarification: true,
      nextState: { kind: 'pending_density', value, fromUnitId: from.id, toUnitId: to.id, updatedAt: now },
    };
  }
  return {
    text: `${from.zhName}和${to.zhName}属于不同量纲，无法直接换算。`,
    args: { op: 'convert', value, from: from.id, to: to.id },
    needsClarification: true,
    nextState: { kind: 'unit', value, fromUnitId: from.id, toUnitId: to.id, updatedAt: now },
  };
}

/** Safe recursive-descent arithmetic evaluator (no eval / Function). */
export function evaluateArithmetic(expr: string): number {
  const tokens: Array<{ type: 'num'; val: number } | { type: 'op'; val: string }> = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[0-9.]/.test(expr[j])) j++;
      const num = Number(expr.slice(i, j));
      if (!Number.isFinite(num)) throw new Error('invalid_number');
      tokens.push({ type: 'num', val: num });
      i = j;
      continue;
    }
    if ('+-*/^()%'.includes(ch)) {
      tokens.push({ type: 'op', val: ch });
      i++;
      continue;
    }
    throw new Error('invalid_token');
  }
  if (!tokens.length || tokens.length > 64) throw new Error('invalid_expr_len');

  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseAddSub(): number {
    let left = parseMulDiv();
    while (peek()?.type === 'op' && (peek()!.val === '+' || peek()!.val === '-')) {
      const op = next()!.val;
      const right = parseMulDiv();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseMulDiv(): number {
    let left = parsePower();
    while (peek()?.type === 'op' && (peek()!.val === '*' || peek()!.val === '/')) {
      const op = next()!.val;
      const right = parsePower();
      if (op === '/') {
        if (Math.abs(right) < 1e-15) throw new Error('division_by_zero');
        left /= right;
      } else {
        left *= right;
      }
    }
    return left;
  }

  function parsePower(): number {
    let left = parseUnary();
    if (peek()?.type === 'op' && peek()!.val === '^') {
      next();
      const right = parsePower();
      if (Math.abs(right) > 100) throw new Error('exponent_too_large');
      left = Math.pow(left, right);
    }
    return left;
  }

  function parseUnary(): number {
    if (peek()?.type === 'op' && (peek()!.val === '+' || peek()!.val === '-')) {
      const op = next()!.val;
      const val = parseUnary();
      return op === '-' ? -val : val;
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    const t = peek();
    if (!t) throw new Error('unexpected_eof');
    let val: number;
    if (t.type === 'num') {
      next();
      val = t.val;
    } else if (t.val === '(') {
      next();
      val = parseAddSub();
      if (peek()?.type !== 'op' || peek()!.val !== ')') throw new Error('unclosed_paren');
      next();
    } else {
      throw new Error('unexpected_token');
    }
    if (peek()?.type === 'op' && peek()!.val === '%') {
      next();
      val /= 100;
    }
    return val;
  }

  const result = parseAddSub();
  if (pos !== tokens.length || !Number.isFinite(result)) throw new Error('trailing_tokens');
  return result;
}

const LEAD_STRIP = /^(?:(?:小可|请问|麻烦|请你?|帮我|给我|算一下|算算|计算一下|计算|换算一下|换算|那|那么|换成|转成)[\s，,、:：]*)+/u;
const TRAIL_STRIP = /[\s？?。！!，,、]+$/u;

function parseCompoundTime(cleaned: string, now: number): CalcResult | undefined {
  const qRe = new RegExp(
    `^((?:${NUM_TOKEN}\\s*(?:天|日|个小时|小时|钟头|时|分钟|分|秒钟|秒)\\s*(?:零|又)?\\s*){2,4})(?:等于|是|合|换算成|转成|一共是多少|总共是多少|一共有多少|共多少|是多少|有多少|有几|是几)\\s*(天|日|小时|分钟|分|秒钟|秒|毫秒)$`,
    'iu',
  );
  const m = qRe.exec(cleaned);
  if (!m) return undefined;
  const toUnit = lookupUnit(m[2]);
  if (!toUnit || toUnit.dimension !== 'time') return undefined;

  const partRe = new RegExp(`(${NUM_TOKEN})\\s*(天|日|个小时|小时|钟头|时|分钟|分|秒钟|秒)`, 'giu');
  const parts: Array<{ value: number; unitId: string }> = [];
  let totalSeconds = 0;
  for (const pm of m[1].matchAll(partRe)) {
    const val = parseNumberToken(pm[1]);
    const unit = lookupUnit(pm[2]);
    if (val === undefined || !unit || unit.dimension !== 'time') return undefined;
    parts.push({ value: val, unitId: unit.id });
    totalSeconds += unit.toBase(val);
  }
  if (parts.length < 2) return undefined;
  const resultVal = toUnit.fromBase(totalSeconds);
  const formatted = formatValue(resultVal);
  const approx = formatted.exact ? '' : '约 ';
  const leftLabel = parts.map((p) => `${formatValue(p.value).text} ${UNIT_BY_ID.get(p.unitId)!.zhName}`).join(' ');
  return {
    text: `${leftLabel}等于${approx}${formatted.text} ${toUnit.zhName}。`,
    args: { op: 'compound_convert', parts: parts.map((p) => ({ value: p.value, unit: p.unitId })), to: toUnit.id },
    value: formatted.rounded,
    unitSymbol: toUnit.symbol,
    unitZh: toUnit.zhName,
    exact: formatted.exact,
    nextState: { kind: 'compound_time', parts, toUnitId: toUnit.id, updatedAt: now },
  };
}

function parseSingleConversion(cleaned: string, raw: string, now: number): CalcResult | undefined {
  const convRe = new RegExp(
    `^(${NUM_TOKEN})\\s*(${UNIT_ALIAS_PATTERN})(?:的?(?:水|纯水|汽油|油|酒精|牛奶))?\\s*(?:等于|是|合|换算成|换算为|转成|转为|相当于|有多少|是多少|有几|是几|几|多少)\\s*(?:多少|几)?\\s*(${UNIT_ALIAS_PATTERN})(?:呢|啊|呀|吗)?$`,
    'iu',
  );
  const m = convRe.exec(cleaned);
  if (!m) return undefined;
  const value = parseNumberToken(m[1]);
  const from = lookupUnit(m[2]);
  const to = lookupUnit(m[3]);
  if (value === undefined || !from || !to) return undefined;
  if (from.id === to.id) return undefined;
  return runUnitConversion(value, from, to, raw, now);
}

// Keep the digits for comparison. Converting to Number would alias distinct long literals.
function decimalKey(digits: string, negative: boolean): string {
  const [integer, decimal = ''] = digits.split('.');
  const whole = integer.replace(/^0+/, '') || '0';
  const fraction = decimal.replace(/0+$/, '');
  const magnitude = fraction ? `${whole}.${fraction}` : whole;
  return negative && magnitude !== '0' ? '-' + magnitude : magnitude;
}

function spokenOperand(raw: string): string | undefined {
  const signed = raw.replace(/^负/u, '-');
  if (/^-?[\d.]+$/.test(signed)) return decimalKey(signed.replace(/^-/, ''), signed.startsWith('-'));
  const number = parseNumberToken(raw);
  return number?.toLocaleString('en-US', { useGrouping: false, maximumSignificantDigits: 21 });
}

// The expression has already passed the evaluator and has no whitespace. Signs following
// a number, closing parenthesis or percent are binary operators, outside the operand.
function operandSpans(expression: string) {
  return Array.from(expression.matchAll(/[0-9.]+/g), (literal) => {
    const end = literal.index + literal[0].length;
    let start = literal.index;
    let negative = false;
    while (start > 0 && /[+-]/.test(expression[start - 1])) {
      if (start > 1 && /[0-9.)%]/.test(expression[start - 2])) break;
      if (expression[start - 1] === '-') negative = !negative;
      start--;
    }
    return { key: decimalKey(literal[0], negative), start, end };
  });
}

function parseArithmeticQuery(cleaned: string, now: number): CalcResult | undefined {
  // Require at least one operator (symbolic or spoken) and an arithmetic cue or pure expression.
  const stripped = cleaned
    .replace(/(?:等于多少|等于几|是多少|是几|等于|结果是多少|结果是几|呢|啊|呀|吗)+$/u, '')
    .trim();
  if (!stripped) return undefined;

  const hasOperator = /[+\-*/×÷^]|加|减|乘以|乘|除以|除|的平方|平方/u.test(stripped);
  if (!hasOperator) return undefined;

  // Reject sentences with non-math Chinese prose (like "今天气温加了3度" or "我买了2加1")
  const normalized = stripped
    .normalize('NFKC')
    .replace(/乘以|乘/gu, '*')
    .replace(/除以|除/gu, '/')
    .replace(/加上|加/gu, '+')
    .replace(/减去|减/gu, '-')
    .replace(/负/gu, '-')
    .replace(/×/gu, '*')
    .replace(/÷/gu, '/')
    .replace(/（/gu, '(')
    .replace(/）/gu, ')')
    .replace(/的平方/gu, '^2');

  // Replace spoken Chinese numbers inside the arithmetic expression
  const expr = normalized.replace(/[零〇一二两三四五六七八九十百千万亿点]+/gu, (tok) => {
    const n = parseNumberToken(tok);
    return n !== undefined ? String(n) : tok;
  });

  if (!/^[0-9.+\-*/^()%\s]+$/.test(expr)) return undefined;
  if (!/[+\-*/^]/.test(expr.slice(1))) return undefined;

  let result: number;
  try {
    result = evaluateArithmetic(expr);
  } catch (err) {
    if (err instanceof Error && err.message === 'division_by_zero') {
      return {
        text: '除数不能为零，这个算式没有意义。',
        args: { op: 'arithmetic', expression: expr.replace(/\s+/g, '') },
        needsClarification: true,
        nextState: { kind: 'math', expression: expr.replace(/\s+/g, ''), operands: [], result: NaN, updatedAt: now },
      };
    }
    return undefined;
  }

  const formatted = formatValue(result);
  const compactExpr = expr.replace(/\s+/g, '');
  const operands = operandSpans(compactExpr).map((operand) => Number(operand.key));
  const approx = formatted.exact ? '' : '约 ';
  return {
    text: `${compactExpr} 等于${approx}${formatted.text}。`,
    args: { op: 'arithmetic', expression: compactExpr },
    value: formatted.rounded,
    exact: formatted.exact,
    nextState: { kind: 'math', expression: compactExpr, operands, result: formatted.rounded, updatedAt: now },
  };
}

function reviseArithmetic(cleaned: string, prior: Extract<CalcState, { kind: 'math' }>, now: number): CalcResult | undefined {
  const specific = new RegExp(`^把\\s*(${NUM_TOKEN})\\s*(?:改成|改为|换成)\\s*(${NUM_TOKEN})$`, 'iu').exec(cleaned);
  const last = new RegExp(`^(?:(?:刚才说错了?|说错了?)[，,\\s]*)?(?:改成|改为|换成)\\s*(${NUM_TOKEN})$`, 'iu').exec(cleaned);
  const ordinal = prior.pendingRevision && /^(?:改|换|选)?第\s*([零〇一二两三四五六七八九十百\d]+)\s*(?:个|处)(?:吧)?$/u.exec(cleaned);
  if (!specific && !last && !ordinal) return undefined;

  const spans = operandSpans(prior.expression);
  function replace(target: (typeof spans)[number], replacement: string) {
    return parseArithmeticQuery(prior.expression.slice(0, target.start) + replacement + prior.expression.slice(target.end), now);
  }
  if (last) {
    const target = spans.at(-1);
    const replacement = spokenOperand(last[1]);
    return target && replacement !== undefined ? replace(target, replacement) : undefined;
  }

  let requested = prior.pendingRevision;
  if (specific) {
    const from = spokenOperand(specific[1]);
    const replacement = spokenOperand(specific[2]);
    if (from === undefined || replacement === undefined) return undefined;
    requested = { from, replacement };
  }
  if (!requested) return undefined;
  const { from, replacement } = requested;
  const matches = spans.filter((operand) => operand.key === from);
  const index = ordinal ? parseNumberToken(ordinal[1]) : 1;
  if ((ordinal || matches.length === 1) && index !== undefined && matches[index - 1]) {
    return replace(matches[index - 1], replacement);
  }
  const text = matches.length
    ? `算式里有 ${matches.length} 个 ${from}，要把第几个改成 ${replacement}？`
    : `上一个算式里没有 ${from} 这个操作数。请再说一次要把哪个数改成多少。`;
  return {
    text, args: { op: 'arithmetic', expression: prior.expression }, needsClarification: true,
    nextState: { ...prior, pendingRevision: matches.length ? requested : undefined, updatedAt: now },
  };
}

function handleRevision(cleaned: string, raw: string, prior: CalcState, now: number): CalcResult | undefined {
  // 1. Follow-up density answer for pending mass<->volume clarification
  if (prior.kind === 'pending_density') {
    const density = parseExplicitDensity(raw);
    if (density) {
      const from = UNIT_BY_ID.get(prior.fromUnitId)!;
      const to = UNIT_BY_ID.get(prior.toUnitId)!;
      return convertWithDensity(prior.value, from, to, density, now);
    }
  }

  // 2. Replace operand in unit conversion: "改成 375", "不是 350，是 375", "刚才说错，是 375", "把 350 改成 375", "375 呢"
  if (prior.kind === 'unit' || prior.kind === 'pending_density') {
    const from = UNIT_BY_ID.get(prior.fromUnitId)!;
    const to = UNIT_BY_ID.get(prior.toUnitId)!;

    const revNum = new RegExp(
      `^(?:(?:刚才说错了?|说错了?|不是\\s*${NUM_TOKEN})[，,\\s]*)?(?:把\\s*${NUM_TOKEN}\\s*)?(?:改成|改为|换成|换为|是|算)?\\s*(${NUM_TOKEN})(?:\\s*(${UNIT_ALIAS_PATTERN}))?(?:呢|吧|啊|呀)?$`,
      'iu',
    ).exec(cleaned);
    if (revNum && /(?:改成|改为|换成|换为|说错|不是|呢)/u.test(raw)) {
      const nextVal = parseNumberToken(revNum[1]);
      if (nextVal !== undefined) {
        const nextFrom = revNum[2] ? lookupUnit(revNum[2]) ?? from : from;
        const inherited =
          prior.kind === 'unit' && prior.densityKgPerL && prior.densityLabel
            ? { kgPerL: prior.densityKgPerL, label: prior.densityLabel }
            : undefined;
        return runUnitConversion(nextVal, nextFrom, to, raw, now, inherited);
      }
    }

    // Replace target unit: "换成开尔文呢" / "转成摄氏度"
    const revTarget = new RegExp(`^(?:换成|换算成|转成|改为|改成)?\\s*(${UNIT_ALIAS_PATTERN})(?:呢|吧|啊|呀)?$`, 'iu').exec(cleaned);
    if (revTarget) {
      const nextTo = lookupUnit(revTarget[1]);
      if (nextTo && nextTo.id !== from.id) {
        const inherited =
          prior.kind === 'unit' && prior.densityKgPerL && prior.densityLabel
            ? { kgPerL: prior.densityKgPerL, label: prior.densityLabel }
            : undefined;
        return runUnitConversion(prior.value, from, nextTo, raw, now, inherited);
      }
    }
  }

  // 3. Replace operand in arithmetic expression: "把 40 改成 60" or "改成 60"
  if (prior.kind === 'math' && prior.operands.length > 0) {
    return reviseArithmetic(cleaned, prior, now);
  }

  return undefined;
}

/**
 * Resolve a deterministic unit-conversion, arithmetic, or oral-revision utterance.
 * Returns undefined when the utterance is not a calculation/conversion request.
 */
export function resolveCalculation(
  rawText: string,
  prior?: CalcState,
  now = Date.now(),
): CalcResult | undefined {
  const raw = rawText.trim();
  if (!raw || raw.length > 160) return undefined;
  const normalized = raw.normalize('NFKC').replace(TRAIL_STRIP, '').trim();
  const lead = normalized.match(LEAD_STRIP)?.[0] ?? '';
  const cleaned = normalized.slice(lead.length).trim();
  if (!cleaned) return undefined;

  // Check compound time first (e.g. "2 小时 15 分钟是多少分钟")
  const compound = parseCompoundTime(cleaned, now);
  if (compound) return compound;

  // Check single unit conversion (e.g. "350 华氏度是多少摄氏度", "一公斤等于几升")
  const single = parseSingleConversion(cleaned, raw, now);
  if (single) return single;

  // Check oral revision against prior calculation state in the same room
  if (prior) {
    const revision = prior.kind === 'math' && lead.includes('换成') ? '换成' + cleaned : cleaned;
    const revised = handleRevision(revision, raw, prior, now);
    if (revised) return revised;
  }

  // Check deterministic arithmetic
  const math = parseArithmeticQuery(cleaned, now);
  if (math) return math;

  return undefined;
}
