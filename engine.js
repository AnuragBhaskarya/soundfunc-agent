// Pure-JS math expression compiler, auto-view calculator, and 48 kHz loop synthesizer.
// Replaces compiled WASM black boxes with readable, modifiable JavaScript.

import { Bad, compileProgram, findPiecewiseSpans, sha1Hex, programText, screenLine, TEMPLATES } from './program.js';

export const SR = 48000;
export const F_BASE = 178.75;
export const K_EXP = 0.45;
export const F_MIN = 50;
// Musical fundamental limits, independent of viewport size or waveform harmonics.
export const F_MAX = 4000;
export const SUB_Y = Math.log(20 / F_BASE) / K_EXP;
const LOW_Y = Math.log(F_MIN / F_BASE) / K_EXP;
const HIGH_Y = Math.log(F_MAX / F_BASE) / K_EXP;
export const Y_TOP = 895;
export const Y_BOT = 2401;
export const DEFAULT_UNIT = 0.35;
export const STEP = 0.0005;

export const WAVEFORMS = [
  { id: 'raw', label: 'Original Raw Saw (default)' },
  { id: 'crunch', label: '808 Crunch (Phonk)' },
  { id: 'warm', label: 'Warm Synth' },
  { id: 'sine', label: 'Pure Sine' },
  { id: 'triangle', label: 'Triangle' },
  { id: 'saw', label: 'Soft Saw' },
  { id: 'square', label: 'Chiptune Square' },
  { id: 'organ', label: 'Drawbar Organ' },
];

export const DEFAULT_SYNTH = {
  wave: 'raw',
  attackMs: 1.5,
  releaseMs: 4.0,
  gain: 0.48,
};

export function polyBlep(t, dt) {
  if (import.meta.publicStudio) return import.meta.soundKernel.b(t, dt);
  if (t < dt) {
    const x = t / dt;
    return x + x - x * x - 1;
  }
  if (t > 1 - dt) {
    const x = (t - 1) / dt;
    return x * x + x + x + 1;
  }
  return 0;
}

const TWO_PI = 2 * Math.PI;

function pyMod(a, b) {
  return b === 0 ? NaN : a - b * Math.floor(a / b);
}

const UNARY_BUILTINS = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  sec: (a) => 1 / Math.cos(a),
  csc: (a) => 1 / Math.sin(a),
  cot: (a) => Math.cos(a) / Math.sin(a),
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  exp: Math.exp,
  log: Math.log,
  ln: Math.log,
  log2: Math.log2,
  log10: Math.log10,
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  abs: Math.abs,
  sign: (a) => (Number.isNaN(a) ? NaN : a > 0 ? 1 : a < 0 ? -1 : 0),
  floor: Math.floor,
  ceil: Math.ceil,
  round: Math.round,
};

const EMPTY_SPANS = Object.freeze([]);
const combineSpans = (a, b) => (!a.length ? b : !b.length ? a : a.concat(b));

const UNARY_JS = {
  sin: (a) => `Math.sin(${a})`,
  cos: (a) => `Math.cos(${a})`,
  tan: (a) => `Math.tan(${a})`,
  sec: (a) => `(1 / Math.cos(${a}))`,
  csc: (a) => `(1 / Math.sin(${a}))`,
  cot: (a) => `(Math.cos(${a}) / Math.sin(${a}))`,
  asin: (a) => `Math.asin(${a})`,
  acos: (a) => `Math.acos(${a})`,
  atan: (a) => `Math.atan(${a})`,
  sinh: (a) => `Math.sinh(${a})`,
  cosh: (a) => `Math.cosh(${a})`,
  tanh: (a) => `Math.tanh(${a})`,
  exp: (a) => `Math.exp(${a})`,
  log: (a) => `Math.log(${a})`,
  ln: (a) => `Math.log(${a})`,
  log2: (a) => `Math.log2(${a})`,
  log10: (a) => `Math.log10(${a})`,
  sqrt: (a) => `Math.sqrt(${a})`,
  cbrt: (a) => `Math.cbrt(${a})`,
  abs: (a) => `Math.abs(${a})`,
  sign: (a) => `Math.sign(${a})`,
  floor: (a) => `Math.floor(${a})`,
  ceil: (a) => `Math.ceil(${a})`,
  round: (a) => `Math.round(${a})`,
};

function emitJs(node, varIdx, fnIdx, argName, temps) {
  switch (node.t) {
    case 'Const': {
      const v = node.v;
      if (Number.isNaN(v)) return 'NaN';
      if (!Number.isFinite(v)) return v > 0 ? 'Infinity' : '(-Infinity)';
      return Object.is(v, -0) ? '(-0)' : String(v);
    }
    case 'Name': {
      const id = node.id;
      if (argName && id === argName) return 'q';
      if (id === 'x') return 'x';
      if (id === 'pi') return 'Math.PI';
      if (id === 'e') return 'Math.E';
      if (id === 'nan') return 'NaN';
      const idx = varIdx.get(id);
      if (idx === undefined) throw new Error(`Unresolved variable: ${id}`);
      return `v${idx}`;
    }
    case 'UnaryOp': {
      const inner = emitJs(node.v, varIdx, fnIdx, argName, temps);
      return node.op === 'USub' ? `(-(${inner}))` : `(+(${inner}))`;
    }
    case 'BinOp': {
      const l = emitJs(node.l, varIdx, fnIdx, argName, temps);
      const r = emitJs(node.r, varIdx, fnIdx, argName, temps);
      switch (node.op) {
        case 'Add': return `((${l}) + (${r}))`;
        case 'Sub': return `((${l}) - (${r}))`;
        case 'Mult': return `((${l}) * (${r}))`;
        case 'Div': return `((${l}) / (${r}))`;
        case 'FloorDiv': return `Math.floor((${l}) / (${r}))`;
        case 'Mod': return `pyMod((${l}), (${r}))`;
        case 'Pow': return `Math.pow((${l}), (${r}))`;
        default: throw new Error(`Unsupported binary op: ${node.op}`);
      }
    }
    case 'Compare': {
      const l = emitJs(node.l, varIdx, fnIdx, argName, temps);
      const r = emitJs(node.cs[0], varIdx, fnIdx, argName, temps);
      const ops = { Lt: '<', Gt: '>', LtE: '<=', GtE: '>=', Eq: '===', NotEq: '!==' };
      const op = ops[node.ops[0]];
      if (!op) throw new Error(`Unsupported comparison: ${node.ops[0]}`);
      return `(((${l}) ${op} (${r})) ? 1 : 0)`;
    }
    case 'Call': {
      const id = node.f.id;
      if (id === 'piecewise') {
        const args = node.args;
        let tail = args.length % 2 === 1 ? emitJs(args[args.length - 1], varIdx, fnIdx, argName, temps) : 'NaN';
        for (let i = args.length - (args.length % 2 === 1 ? 3 : 2); i >= 0; i -= 2) {
          const cond = emitJs(args[i], varIdx, fnIdx, argName, temps);
          const branch = emitJs(args[i + 1], varIdx, fnIdx, argName, temps);
          const tmp = `_c${temps.count++}`;
          tail = `(((${tmp} = (${cond})) !== 0 && !Number.isNaN(${tmp})) ? (${branch}) : (${tail}))`;
        }
        return tail;
      }
      if (id === 'mod') {
        const a = emitJs(node.args[0], varIdx, fnIdx, argName, temps);
        const b = emitJs(node.args[1], varIdx, fnIdx, argName, temps);
        return `pyMod((${a}), (${b}))`;
      }
      if (id === 'min') {
        const a = emitJs(node.args[0], varIdx, fnIdx, argName, temps);
        const b = emitJs(node.args[1], varIdx, fnIdx, argName, temps);
        return `Math.min((${a}), (${b}))`;
      }
      if (id === 'max') {
        const a = emitJs(node.args[0], varIdx, fnIdx, argName, temps);
        const b = emitJs(node.args[1], varIdx, fnIdx, argName, temps);
        return `Math.max((${a}), (${b}))`;
      }
      if (UNARY_JS[id]) {
        const a = emitJs(node.args[0], varIdx, fnIdx, argName, temps);
        return UNARY_JS[id](a);
      }
      const uIdx = fnIdx.get(id);
      if (uIdx !== undefined) {
        const a = emitJs(node.args[0], varIdx, fnIdx, argName, temps);
        return `fn${uIdx}(${a})`;
      }
      throw new Error(`Unknown function: ${id}`);
    }
    default:
      throw new Error(`Unsupported AST node: ${node.t}`);
  }
}

function compileJitProgram(compiled) {
  const varIdx = new Map();
  const fnIdx = new Map();
  const bodyLines = [];
  const fnLines = [];
  const evalSteps = [];
  let varCount = 0;
  let fnCount = 0;

  for (const d of compiled.defs) {
    if (d.arg) {
      const idx = fnCount++;
      fnIdx.set(d.name, idx);
      const temps = { count: 0 };
      const expr = emitJs(d.tree, varIdx, fnIdx, d.arg, temps);
      const tmps = temps.count > 0 ? `let ${Array.from({ length: temps.count }, (_, i) => `_c${i}`).join(',')}; ` : '';
      fnLines.push(`const fn${idx} = (q) => { ${tmps}return ${expr}; };`);
    } else {
      const idx = varCount++;
      varIdx.set(d.name, idx);
      const temps = { count: 0 };
      const expr = emitJs(d.tree, varIdx, fnIdx, null, temps);
      evalSteps.push({ idx, expr, tempCount: temps.count });
    }
  }

  const yTemps = { count: 0 };
  const yExpr = emitJs(compiled.y, varIdx, fnIdx, null, yTemps);
  const extraExprs = (compiled.extraYs || []).map((ey) => emitJs(ey.tree, varIdx, fnIdx, null, yTemps));
  let maxTemps = yTemps.count;
  for (const s of evalSteps) maxTemps = Math.max(maxTemps, s.tempCount);

  if (varCount > 0) bodyLines.push(`let ${Array.from({ length: varCount }, (_, i) => `v${i}=0`).join(',')};`);
  if (maxTemps > 0) bodyLines.push(`let ${Array.from({ length: maxTemps }, (_, i) => `_c${i}=0`).join(',')};`);
  bodyLines.push('let x = 0;');
  bodyLines.push(...fnLines);
  const assignBlock = evalSteps.map((s) => `v${s.idx} = ${s.expr};`).join(' ');
  const extraAssign = extraExprs.map((ex, i) => `outs[${i + 1}][k] = ${ex};`).join(' ');
  const singleSrc = `${bodyLines.join('\n')}\nconst evalAt = (_x) => { x = _x; ${assignBlock} return ${yExpr}; };\nconst evalBatch = (xs) => { const n = xs.length; const out = new Float64Array(n); for (let k = 0; k < n; k++) { x = xs[k]; ${assignBlock} out[k] = ${yExpr}; } return out; };\nconst evalLayersBatch = (xs) => { const n = xs.length; const outs = Array.from({ length: ${1 + extraExprs.length} }, () => new Float64Array(n)); for (let k = 0; k < n; k++) { x = xs[k]; ${assignBlock} outs[0][k] = ${yExpr}; ${extraAssign} } return outs; };\nreturn { evalAt, evalBatch, evalLayersBatch };`;
  const mk = new Function('pyMod', singleSrc);
  return mk(pyMod);
}

function compileNode(node, varIdx, fnIdx, argName) {
  switch (node.t) {
    case 'Const': {
      const v = node.v;
      return () => v;
    }
    case 'Name': {
      const id = node.id;
      if (argName && id === argName) return (_ctx, q) => q;
      if (id === 'x') return (ctx) => ctx.x;
      if (id === 'pi') return () => Math.PI;
      if (id === 'e') return () => Math.E;
      if (id === 'nan') return () => NaN;
      const idx = varIdx.get(id);
      if (idx === undefined) throw new Error(`Unresolved variable: ${id}`);
      return (ctx) => ctx.vars[idx];
    }
    case 'UnaryOp': {
      const v = compileNode(node.v, varIdx, fnIdx, argName);
      if (node.op === 'USub') return (ctx, q) => -v(ctx, q);
      return (ctx, q) => +v(ctx, q);
    }
    case 'BinOp': {
      const l = compileNode(node.l, varIdx, fnIdx, argName);
      const r = compileNode(node.r, varIdx, fnIdx, argName);
      switch (node.op) {
        case 'Add': return (ctx, q) => l(ctx, q) + r(ctx, q);
        case 'Sub': return (ctx, q) => l(ctx, q) - r(ctx, q);
        case 'Mult': return (ctx, q) => l(ctx, q) * r(ctx, q);
        case 'Div': return (ctx, q) => l(ctx, q) / r(ctx, q);
        case 'FloorDiv': return (ctx, q) => Math.floor(l(ctx, q) / r(ctx, q));
        case 'Mod': return (ctx, q) => pyMod(l(ctx, q), r(ctx, q));
        case 'Pow': return (ctx, q) => Math.pow(l(ctx, q), r(ctx, q));
        default: throw new Error(`Unsupported binary op: ${node.op}`);
      }
    }
    case 'Compare': {
      const l = compileNode(node.l, varIdx, fnIdx, argName);
      const r = compileNode(node.cs[0], varIdx, fnIdx, argName);
      switch (node.ops[0]) {
        case 'Lt': return (ctx, q) => (l(ctx, q) < r(ctx, q) ? 1 : 0);
        case 'Gt': return (ctx, q) => (l(ctx, q) > r(ctx, q) ? 1 : 0);
        case 'LtE': return (ctx, q) => (l(ctx, q) <= r(ctx, q) ? 1 : 0);
        case 'GtE': return (ctx, q) => (l(ctx, q) >= r(ctx, q) ? 1 : 0);
        case 'Eq': return (ctx, q) => (l(ctx, q) === r(ctx, q) ? 1 : 0);
        case 'NotEq': return (ctx, q) => (l(ctx, q) !== r(ctx, q) ? 1 : 0);
        default: throw new Error(`Unsupported comparison: ${node.ops[0]}`);
      }
    }
    case 'Call': {
      const id = node.f.id;
      const args = node.args.map((a) => compileNode(a, varIdx, fnIdx, argName));
      if (id === 'piecewise') {
        const pairs = [];
        for (let i = 0; i + 1 < args.length; i += 2) {
          pairs.push([args[i], args[i + 1]]);
        }
        const fallback = args.length % 2 === 1 ? args[args.length - 1] : null;
        return (ctx, q) => {
          for (let i = 0; i < pairs.length; i++) {
            const c = pairs[i][0](ctx, q);
            if (c !== 0 && !Number.isNaN(c)) return pairs[i][1](ctx, q);
          }
          return fallback ? fallback(ctx, q) : NaN;
        };
      }
      if (id === 'mod') {
        const [a, b] = args;
        return (ctx, q) => pyMod(a(ctx, q), b(ctx, q));
      }
      if (id === 'min') {
        const [a, b] = args;
        return (ctx, q) => Math.min(a(ctx, q), b(ctx, q));
      }
      if (id === 'max') {
        const [a, b] = args;
        return (ctx, q) => Math.max(a(ctx, q), b(ctx, q));
      }
      if (UNARY_BUILTINS[id]) {
        const fn = UNARY_BUILTINS[id];
        const a = args[0];
        return (ctx, q) => fn(a(ctx, q));
      }
      const uIdx = fnIdx.get(id);
      if (uIdx !== undefined) {
        const a = args[0];
        return (ctx, q) => ctx.fns[uIdx](ctx, a(ctx, q));
      }
      throw new Error(`Unknown function: ${id}`);
    }
    default:
      throw new Error(`Unsupported AST node: ${node.t}`);
  }
}

export function freqOf(y) {
  if (import.meta.publicStudio) return import.meta.soundKernel.f(y);
  return F_BASE * Math.exp(K_EXP * Math.min(50, Math.max(-50, y)));
}

export function audible(y, ymax = HIGH_Y, floor = LOW_Y) {
  return Number.isFinite(y) && y >= floor && y <= HIGH_Y && y <= ymax;
}

// The player, roll and video all use -8..8 for loop time. A zoomed sweep
// evaluates the original formula over a narrower range of mathematical x.
function sourceX(domain, x) {
  return domain ? domain[0] + (x + 8) * (domain[1] - domain[0]) / 16 : x;
}
function sourceXs(domain, xs) {
  return domain ? Float64Array.from(xs, x => sourceX(domain, x)) : xs;
}

export const ymaxOf = (view) => (view[1] - Y_TOP) / view[0];
export const yminOf = (view) => (view[1] - Y_BOT) / view[0];

export function linspace(a, b, n) {
  const step = (b - a) / (n - 1);
  const v = new Float64Array(n);
  for (let i = 0; i < n; i++) v[i] = i * step + a;
  v[n - 1] = b;
  return v;
}

function bandFactor(f, k) {
  const fk = f * k;
  if (fk >= 18000) return 0;
  if (fk <= 14000) return 1;
  return (18000 - fk) / 4000;
}

function sampleWave(wave, phi, f) {
  const s1 = Math.sin(phi);
  if (wave === 'sine') return s1;
  // Chebyshev trig recurrence cuts 3-11 sin() calls per audio sample down to one cos()
  if (wave === 'warm' || !wave) {
    if (f >= 9000) return 0.74 * s1;
    const c1 = Math.cos(phi);
    const s2 = 2 * s1 * c1;
    const c2 = c1 * c1 - s1 * s1;
    const b2 = f < 7000 ? 1 : (18000 - 2 * f) / 4000;
    let sum = 0.74 * s1 + 0.18 * b2 * s2;
    const b3 = bandFactor(f, 3);
    if (b3) {
      sum += 0.08 * b3 * (s2 * c1 + c2 * s1);
      const b4 = bandFactor(f, 4);
      if (b4) sum += 0.04 * b4 * (2 * s2 * c2);
    }
    return sum;
  }
  if (wave === 'crunch') {
    if (f >= 9000) return Math.tanh(0.80 * s1 * 1.45) * 0.9;
    const c1 = Math.cos(phi);
    const s2 = 2 * s1 * c1;
    const c2 = c1 * c1 - s1 * s1;
    const b2 = bandFactor(f, 2);
    let driven = 0.80 * s1 + 0.26 * b2 * s2;
    const b3 = bandFactor(f, 3);
    if (b3) {
      const s3 = s2 * c1 + c2 * s1;
      driven += 0.22 * b3 * s3;
      const b5 = bandFactor(f, 5);
      if (b5) {
        const c3 = c2 * c1 - s2 * s1;
        driven += 0.12 * b5 * (s3 * c2 + c3 * s2);
      }
    }
    return Math.tanh(driven * 1.45) * 0.9;
  }
  if (wave === 'organ') {
    if (f >= 9000) return 0.55 * s1;
    const c1 = Math.cos(phi);
    const s2 = 2 * s1 * c1;
    const c2 = c1 * c1 - s1 * s1;
    let sum = 0.55 * s1 + 0.28 * bandFactor(f, 2) * s2;
    const b3 = bandFactor(f, 3);
    if (b3) {
      sum += 0.16 * b3 * (s2 * c1 + c2 * s1);
      const b4 = bandFactor(f, 4);
      if (b4) {
        const s4 = 2 * s2 * c2;
        sum += 0.12 * b4 * s4;
        const b6 = bandFactor(f, 6);
        if (b6) {
          const c4 = c2 * c2 - s2 * s2;
          sum += 0.08 * b6 * (s4 * c2 + c4 * s2);
        }
      }
    }
    return sum;
  }
  const b1 = bandFactor(f, 1);
  if (!b1) return 0;
  const c1 = Math.cos(phi);
  if (wave === 'triangle') {
    const twoCos2 = 2 * (c1 * c1 - s1 * s1);
    let sPrev = s1;
    let sCurr = s1 * (3 - 4 * s1 * s1);
    let sum = b1 * s1;
    for (let m = 1; m < 5; m++) {
      const k = 2 * m + 1;
      const b = bandFactor(f, k);
      if (!b) break;
      const sign = m % 2 === 0 ? 1 : -1;
      sum += sign * b * sCurr / (k * k);
      const next = twoCos2 * sCurr - sPrev;
      sPrev = sCurr;
      sCurr = next;
    }
    return sum * (8 / (Math.PI * Math.PI));
  }
  if (wave === 'square') {
    const twoCos2 = 2 * (c1 * c1 - s1 * s1);
    let sPrev = s1;
    let sCurr = s1 * (3 - 4 * s1 * s1);
    let sum = b1 * s1;
    for (let m = 1; m < 7; m++) {
      const k = 2 * m + 1;
      const b = bandFactor(f, k);
      if (!b) break;
      sum += b * sCurr / k;
      const next = twoCos2 * sCurr - sPrev;
      sPrev = sCurr;
      sCurr = next;
    }
    return sum * (4 / Math.PI) * 0.72;
  }
  if (wave === 'saw') {
    const twoCos = 2 * c1;
    let sPrev = 0;
    let sCurr = s1;
    let sum = b1 * s1;
    for (let k = 2; k <= 12; k++) {
      const next = twoCos * sCurr - sPrev;
      sPrev = sCurr;
      sCurr = next;
      const b = bandFactor(f, k);
      if (!b) break;
      const sign = k % 2 === 1 ? 1 : -1;
      sum += sign * b * sCurr / k;
    }
    return sum * (2 / Math.PI) * 0.85;
  }
  return 0.74 * s1;
}

function indexPiecewise(node, state = { idx: 0 }, map = new WeakMap()) {
  if (!node || typeof node !== 'object') return map;
  if (node.t === 'Call' && node.f.id === 'piecewise') {
    map.set(node, state.idx++);
  }
  switch (node.t) {
    case 'BinOp':
      indexPiecewise(node.l, state, map);
      indexPiecewise(node.r, state, map);
      break;
    case 'UnaryOp':
      indexPiecewise(node.v, state, map);
      break;
    case 'Compare':
      indexPiecewise(node.l, state, map);
      for (const c of node.cs) indexPiecewise(c, state, map);
      break;
    case 'Call':
      for (const a of node.args) indexPiecewise(a, state, map);
      break;
    default:
      break;
  }
  return map;
}

// Only recognize the exact decimal-table AST. The selected digit depends
// on the evaluated divisor (including custom index functions), never on a
// presumed number of beats or the order in which helpers were declared.
function packedTable(tree, rhs, tables) {
  if (tree.f?.id !== 'mod' || tree.args[0]?.f?.id !== 'floor') return;
  const width = { 10: 1, 100: 2 }[tree.args[1]?.v];
  const div = tree.args[0].args[0];
  if (!width || div.op !== 'Div' || div.r.op !== 'Pow' || div.r.l.v !== 10) return;
  const raw = rhs.match(/^mod\s*\(\s*floor\s*\(\s*(\d+)\s*[\/÷]/);
  const start = raw ? raw[0].indexOf(raw[1]) : -1;
  const literal = raw ? { start, end: start + raw[1].length } : null;
  if (literal || div.l.f?.id === 'piecewise') tables.set(div, { width, rhs, literal });
}

function selectDigits(table, left, right) {
  const branch = table.literal ?? left.spans[0];
  const shift = Math.log10(right.val);
  if (!branch || !Number.isInteger(shift) || shift < 0) return left.spans;
  const text = table.rhs.slice(branch.start, branch.end);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(left.val) || Number(text) !== left.val) return left.spans;
  const end = branch.end - shift;
  // A packed table can omit leading zeroes. Never light up a different slot.
  if (end <= branch.start) return EMPTY_SPANS;
  return [{ ...branch, digits: { start: Math.max(branch.start, end - table.width), end } }];
}

export function displaySpans(spans) {
  return spans?.map(span => span.digits ?? span);
}

function evalTraceNode(node, env, pwMap, pwSpans, trackSpans = true) {
  switch (node.t) {
    case 'Const':
      return { val: node.v, spans: EMPTY_SPANS };
    case 'Name': {
      const id = node.id;
      if (env.argName && id === env.argName) return { val: env.q, spans: EMPTY_SPANS };
      if (id === 'x') return { val: env.x, spans: EMPTY_SPANS };
      if (id === 'pi') return { val: Math.PI, spans: EMPTY_SPANS };
      if (id === 'e') return { val: Math.E, spans: EMPTY_SPANS };
      if (id === 'nan') return { val: NaN, spans: EMPTY_SPANS };
      env.used.add(id);
      return { val: env.varVals.get(id), spans: EMPTY_SPANS };
    }
    case 'UnaryOp': {
      const v = evalTraceNode(node.v, env, pwMap, pwSpans, trackSpans);
      return { val: node.op === 'USub' ? -v.val : +v.val, spans: v.spans };
    }
    case 'BinOp': {
      const l = evalTraceNode(node.l, env, pwMap, pwSpans, trackSpans);
      const r = evalTraceNode(node.r, env, pwMap, pwSpans, trackSpans);
      let val;
      switch (node.op) {
        case 'Add': val = l.val + r.val; break;
        case 'Sub': val = l.val - r.val; break;
        case 'Mult': val = l.val * r.val; break;
        case 'Div': val = l.val / r.val; break;
        case 'FloorDiv': val = Math.floor(l.val / r.val); break;
        case 'Mod': val = pyMod(l.val, r.val); break;
        case 'Pow': val = Math.pow(l.val, r.val); break;
        default: val = NaN;
      }
      const table = trackSpans && env.tables.get(node);
      if (table) return { val, spans: selectDigits(table, l, r) };
      return { val, spans: trackSpans ? combineSpans(l.spans, r.spans) : EMPTY_SPANS };
    }
    case 'Compare': {
      const l = evalTraceNode(node.l, env, pwMap, pwSpans, false);
      const r = evalTraceNode(node.cs[0], env, pwMap, pwSpans, false);
      let val = 0;
      switch (node.ops[0]) {
        case 'Lt': val = l.val < r.val ? 1 : 0; break;
        case 'Gt': val = l.val > r.val ? 1 : 0; break;
        case 'LtE': val = l.val <= r.val ? 1 : 0; break;
        case 'GtE': val = l.val >= r.val ? 1 : 0; break;
        case 'Eq': val = l.val === r.val ? 1 : 0; break;
        case 'NotEq': val = l.val !== r.val ? 1 : 0; break;
        default: val = 0;
      }
      return { val, spans: EMPTY_SPANS };
    }
    case 'Call': {
      const id = node.f.id;
      if (id === 'piecewise') {
        const pwIdx = pwMap.get(node);
        const entry = pwSpans ? pwSpans[pwIdx] : null;
        const args = node.args;
        for (let i = 0; i + 1 < args.length; i += 2) {
          const cond = evalTraceNode(args[i], env, pwMap, pwSpans, false);
          if (cond.val !== 0 && !Number.isNaN(cond.val)) {
            const branch = evalTraceNode(args[i + 1], env, pwMap, pwSpans, trackSpans);
            let spans = branch.spans;
            if (trackSpans && !spans.length && entry && entry.args[i + 1]) {
              spans = [entry.args[i + 1]];
            }
            return { val: branch.val, spans };
          }
        }
        if (args.length % 2 === 1) {
          const fb = evalTraceNode(args[args.length - 1], env, pwMap, pwSpans, trackSpans);
          let spans = fb.spans;
          if (trackSpans && !spans.length && entry && entry.args[args.length - 1]) {
            spans = [entry.args[args.length - 1]];
          }
          return { val: fb.val, spans };
        }
        return { val: NaN, spans: EMPTY_SPANS };
      }

      if (id === 'mod' || id === 'min' || id === 'max') {
        const a = evalTraceNode(node.args[0], env, pwMap, pwSpans, trackSpans);
        const b = evalTraceNode(node.args[1], env, pwMap, pwSpans, trackSpans);
        const val = id === 'mod' ? pyMod(a.val, b.val) : id === 'min' ? Math.min(a.val, b.val) : Math.max(a.val, b.val);
        return { val, spans: trackSpans ? combineSpans(a.spans, b.spans) : EMPTY_SPANS };
      }

      const a = evalTraceNode(node.args[0], env, pwMap, pwSpans, trackSpans);
      if (UNARY_BUILTINS[id]) {
        return { val: UNARY_BUILTINS[id](a.val), spans: a.spans };
      }

      const fnDef = env.fnDefs.get(id);
      if (fnDef) {
        env.used.add(id);
        const prevArg = env.argName;
        const prevQ = env.q;
        env.argName = fnDef.arg;
        env.q = a.val;
        const res = evalTraceNode(fnDef.tree, env, fnDef.pwMap, fnDef.pwSpans, true);
        env.argName = prevArg;
        env.q = prevQ;
        if (trackSpans && res.spans.length) env.used.add({ fn: id, spans: res.spans });
        return { val: res.val, spans: a.spans };
      }
      return { val: NaN, spans: EMPTY_SPANS };
    }
    default:
      return { val: NaN, spans: EMPTY_SPANS };
  }
}

export function traceSignature(trace) {
  if (!trace || !trace.audible) return 'SILENT';
  if (trace.sig !== undefined) return trace.sig;
  let out = '';
  const ys = trace.ySpans;
  for (let i = 0; i < ys.length; i++) {
    if (i) out += ',';
    const sp = ys[i].digits ?? ys[i];
    out += `${sp.start}-${sp.end}`;
  }
  for (const [k, arr] of trace.defSpans) {
    out += `|${k}:`;
    for (let i = 0; i < arr.length; i++) {
      if (i) out += ',';
      const sp = arr[i].digits ?? arr[i];
      out += `${sp.start}-${sp.end}`;
    }
  }
  trace.sig = out;
  return out;
}

export class Engine {
  constructor() {
    this.nextHandle = 1;
    this.programs = new Map();
    this.curveLen = Math.round(16 / STEP) + 1; // 32001 points for [-8, 8]
    this.curveXs = new Float64Array(this.curveLen);
    for (let i = 0; i < this.curveLen; i++) {
      this.curveXs[i] = (-8 * 2000 + i) / 2000;
    }
  }

  /**
   * Compiles a `compiled` AST (from `compileProgram`) or raw formula string into a handle.
   */
  compile(compiledOrSrc, domain = null) {
    const compiled = typeof compiledOrSrc === 'string'
      ? compileProgram(compiledOrSrc).compiled
      : compiledOrSrc;

    let evalAt = null;
    let evalBatch = null;
    let evalLayersBatch = null;
    const extraYs = compiled.extraYs || [];
    // Public builds exclude dynamic code generation under the production CSP.
    if (!import.meta.publicStudio) {
      try {
        const jit = compileJitProgram(compiled);
        evalAt = jit.evalAt;
        evalBatch = jit.evalBatch;
        evalLayersBatch = jit.evalLayersBatch;
      } catch { /* Use the interpreted evaluator below. */ }
    }
    if (!evalAt) {
      const varIdx = new Map();
      const fnIdx = new Map();
      const varDefs = [];
      const fns = [];

      for (const d of compiled.defs) {
        if (d.arg) {
          const idx = fns.length;
          fnIdx.set(d.name, idx);
          fns.push(compileNode(d.tree, varIdx, fnIdx, d.arg));
        } else {
          const idx = varDefs.length;
          varIdx.set(d.name, idx);
          varDefs.push(compileNode(d.tree, varIdx, fnIdx, null));
        }
      }

      const yFn = compileNode(compiled.y, varIdx, fnIdx, null);
      const extraFns = extraYs.map((ey) => compileNode(ey.tree, varIdx, fnIdx, null));
      const numVars = varDefs.length;

      evalAt = (x) => {
        const ctx = { x, vars: new Float64Array(numVars), fns };
        for (let i = 0; i < numVars; i++) {
          ctx.vars[i] = varDefs[i](ctx, 0);
        }
        return yFn(ctx, 0);
      };

      evalBatch = (xs) => {
        const n = xs.length;
        const out = new Float64Array(n);
        const ctx = { x: 0, vars: new Float64Array(numVars), fns };
        for (let k = 0; k < n; k++) {
          ctx.x = xs[k];
          for (let i = 0; i < numVars; i++) {
            ctx.vars[i] = varDefs[i](ctx, 0);
          }
          out[k] = yFn(ctx, 0);
        }
        return out;
      };

      evalLayersBatch = (xs) => {
        const n = xs.length;
        const outs = Array.from({ length: 1 + extraFns.length }, () => new Float64Array(n));
        const ctx = { x: 0, vars: new Float64Array(numVars), fns };
        for (let k = 0; k < n; k++) {
          ctx.x = xs[k];
          for (let i = 0; i < numVars; i++) {
            ctx.vars[i] = varDefs[i](ctx, 0);
          }
          outs[0][k] = yFn(ctx, 0);
          for (let j = 0; j < extraFns.length; j++) {
            outs[j + 1][k] = extraFns[j](ctx, 0);
          }
        }
        return outs;
      };
    }

    const h = this.nextHandle++;
    this.programs.set(h, {
      // Explicit opt-in keeps legacy rests and sweep fitting unchanged.
      floor: compiled.defs.some(d => d.name === 'sfLow' && d.tree.v === 20) ? SUB_Y : undefined,
      domain, evalAt,
      evalBatch,
      evalLayersBatch,
      compiled,
      yPwMap: indexPiecewise(compiled.y),
      extraPwMaps: extraYs.map((ey) => indexPiecewise(ey.tree)),
      defPwMaps: new Map(compiled.defs.map((d) => [d.name, indexPiecewise(d.tree)])),
      tracePlans: new Map(),
    });
    return h;
  }

  /**
   * Builds a reusable prepared tracer for `trace()` calls over the same formula/ymax.
   */
  prepareTrace(h, ymax, display = '', defs = []) {
    const prog = this.programs.get(h);
    if (!prog) return () => ({ audible: false, ySpans: EMPTY_SPANS, defSpans: new Map(), sig: 'SILENT' });

    const planKey = `${ymax}\0${display}\0${defs.map(([l, r]) => `${l}=${r}`).join('\0')}`;
    const existing = prog.tracePlans.get(planKey);
    if (existing) return existing;

    const { compiled, yPwMap, extraPwMaps, defPwMaps } = prog;
    const defExprMap = new Map();
    for (const [lhs, rhs] of defs) {
      const base = lhs.replace(/\([^)]*\)$/, '');
      defExprMap.set(base, rhs);
    }

    const tables = new WeakMap();
    const fnDefs = new Map();
    const varPlans = [];
    for (const d of compiled.defs) {
      const rhs = defExprMap.get(d.name) || '';
      const pwSpans = findPiecewiseSpans(rhs);
      const pwMap = defPwMaps.get(d.name);
      packedTable(d.tree, rhs, tables);
      if (d.arg) {
        fnDefs.set(d.name, { arg: d.arg, tree: d.tree, pwMap, pwSpans });
      } else {
        varPlans.push({ name: d.name, tree: d.tree, pwMap, pwSpans, subUsed: new Set() });
      }
    }

    const extraPlans = (compiled.extraYs || []).map((ey, idx) => {
      const rhs = defExprMap.get(ey.name) || '';
      const pwSpans = findPiecewiseSpans(rhs);
      packedTable(ey.tree, rhs, tables);
      const fullSpan = !pwSpans.length && rhs.length ? [{ start: 0, end: rhs.length }] : EMPTY_SPANS;
      return { name: ey.name, tree: ey.tree, pwMap: extraPwMaps[idx], pwSpans, fullSpan, subUsed: new Set() };
    });

    packedTable(compiled.y, display, tables);
    const yPwSpans = findPiecewiseSpans(display);
    const fullYSpan = !yPwSpans.length && display.length ? [{ start: 0, end: display.length }] : EMPTY_SPANS;
    const varVals = new Map();
    const varSpans = new Map();
    const varUsed = new Map();
    const fnSpans = new Map();
    const used = new Set();
    const env = { x: 0, varVals, fnDefs, tables, used, argName: null, q: 0 };

    const tracer = (x) => {
      varVals.clear();
      varSpans.clear();
      varUsed.clear();
      fnSpans.clear();
      used.clear();
      env.x = sourceX(prog.domain, x);
      env.argName = null;
      env.q = 0;

      for (let i = 0; i < varPlans.length; i++) {
        const p = varPlans[i];
        p.subUsed.clear();
        env.used = p.subUsed;
        const res = evalTraceNode(p.tree, env, p.pwMap, p.pwSpans, true);
        varVals.set(p.name, res.val);
        varUsed.set(p.name, p.subUsed);
        if (res.spans.length) varSpans.set(p.name, res.spans);
      }

      env.used = used;
      const yRes = evalTraceNode(compiled.y, env, yPwMap, yPwSpans, true);
      const pitches = [yRes.val];
      const yAud = audible(yRes.val, ymax, prog.floor);
      if (!yAud) used.clear();

      let anyAud = yAud;
      for (let i = 0; i < extraPlans.length; i++) {
        const ep = extraPlans[i];
        ep.subUsed.clear();
        env.used = ep.subUsed;
        const epRes = evalTraceNode(ep.tree, env, ep.pwMap, ep.pwSpans, true);
        pitches.push(epRes.val);
        if (audible(epRes.val, ymax, prog.floor)) {
          anyAud = true;
          const spans = epRes.spans.length ? epRes.spans : ep.fullSpan;
          if (spans.length) {
            varSpans.set(ep.name, spans);
            used.add(ep.name);
          }
          for (const dep of ep.subUsed) used.add(dep);
        }
      }

      if (!anyAud) {
        return { audible: false, ySpans: EMPTY_SPANS, defSpans: new Map(), sig: 'SILENT' };
      }

      const queue = [...used];
      for (let qi = 0; qi < queue.length; qi++) {
        // Resolve calls only after filtering silent layers and unused variables.
        // Several audible calls to the same helper may use different branches.
        const depKey = queue[qi];
        if (typeof depKey !== 'string') {
          const spans = fnSpans.get(depKey.fn) ?? [];
          for (const sp of depKey.spans) {
            const hit = sp.digits ?? sp;
            if (!spans.some(s => (s.digits ?? s).start === hit.start)) spans.push(sp);
          }
          fnSpans.set(depKey.fn, spans);
          continue;
        }
        const deps = varUsed.get(depKey);
        if (!deps) continue;
        for (const dep of deps) {
          if (!used.has(dep)) {
            used.add(dep);
            queue.push(dep);
          }
        }
      }

      const ySpans = yAud ? (yRes.spans.length ? yRes.spans : fullYSpan) : EMPTY_SPANS;
      const defSpans = new Map();
      for (const name of used) {
        const sp = varSpans.get(name) || fnSpans.get(name);
        if (sp && sp.length) defSpans.set(name, sp);
      }
      // Snapshot the same evaluation that produced the dots. Do not retain
      // the mutable scratch map or include continuous values in the sprite key.
      const values = new Map(varVals);
      values.set('x', env.x);
      values.set('y', yRes.val);
      extraPlans.forEach((plan, i) => values.set(plan.name, pitches[i + 1]));
      const active = new Set();
      if (yAud) active.add('y');
      for (const name of used) if (typeof name === 'string') active.add(name);
      const res = { audible: true, ySpans, defSpans, pitches, values, active };
      traceSignature(res);
      return res;
    };

    if (prog.tracePlans.size >= 8) prog.tracePlans.clear();
    prog.tracePlans.set(planKey, tracer);
    return tracer;
  }

  /**
   * Traces which formula segments are actively producing sound at `x`.
   * Returns `{ audible, ySpans, defSpans, sig }` with `[start, end]` spans into `display` and `defs`.
   */
  trace(h, x, ymax, display = '', defs = []) {
    return this.prepareTrace(h, ymax, display, defs)(x);
  }

  release(h) {
    this.programs.delete(h);
  }

  eval(h, xs) {
    const prog = this.programs.get(h);
    if (!prog) throw new Error('Invalid engine handle');
    return prog.evalBatch(sourceXs(prog.domain, xs));
  }

  evalLayers(h, xs) {
    const prog = this.programs.get(h);
    if (!prog) throw new Error('Invalid engine handle');
    return prog.evalLayersBatch(sourceXs(prog.domain, xs));
  }

  curve(h) {
    const layers = this.evalLayers(h, this.curveXs);
    return { xs: this.curveXs.slice(), ys: layers[0], extraYs: layers.slice(1) };
  }

  fitSweep(h, xs, ys) {
    if (!ys.every(Number.isFinite)) return null;
    let left = 0, right = ys.length - 1;
    while (left <= right && !audible(ys[left])) left++;
    while (right >= left && !audible(ys[right])) right--;
    if (left >= right || (!left && right === ys.length - 1)) return null;
    for (let i = left; i <= right; i++) if (!audible(ys[i])) return null;
    const prog = this.programs.get(h);
    const edge = (i, step) => {
      let inside = xs[i], outside = xs[i + step];
      if (outside === undefined) return inside;
      for (let j = 0; j < 24; j++) {
        const mid = (inside + outside) / 2;
        if (audible(prog.evalAt(mid))) inside = mid;
        else outside = mid;
      }
      return inside;
    };
    prog.domain = [edge(left, -1), edge(right, 1)];
    return prog.domain;
  }

  // Frame the playable pitches, including short transients, with the zero
  // axis in view. Ignore asymptotes and silence when computing the scale.
  autoView(h, probes = this.evalLayers(h, linspace(-8, 8, 4001))) {
    let lo = 0, hi = 0;
    const floor = this.programs.get(h).floor;
    for (const layer of probes) for (const y of layer) {
      if (!audible(y, HIGH_Y, floor)) continue;
      lo = Math.min(lo, y);
      hi = Math.max(hi, y);
    }
    const span = Math.max(4, hi - lo);
    const s = (Y_BOT - Y_TOP) / (1.5 * span);
    const view = [s, (Y_TOP + Y_BOT) / 2 + (lo + hi) / 2 * s];
    if (floor !== undefined) view.push(floor);
    return view;
  }

  _renderVoice(ys, n, ymax, synth, loop, gainScale = 1) {
    const aud = new Uint8Array(n);
    const freq = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const y = ys[i];
      if (audible(y, ymax, synth.floor)) {
        aud[i] = 1;
        freq[i] = freqOf(y);
      }
    }

    const atkSamples = Math.max(1, Math.round((synth.attackMs * SR) / 1000));
    const relSamples = Math.max(1, Math.round((synth.releaseMs * SR) / 1000));
    const atkStep = 1 / atkSamples;
    const relStep = 1 / relSamples;

    const env = new Float32Array(n);
    const fActive = new Float64Array(n);
    let envCur = 0;
    let fCur = F_BASE;
    const passes = loop ? 2 : 1;

    for (let p = 0; p < passes; p++) {
      if (!loop) envCur = 0;
      for (let i = 0; i < n; i++) {
        if (aud[i]) {
          fCur = freq[i];
          envCur = Math.min(1, envCur + atkStep);
        } else {
          envCur = Math.max(0, envCur - relStep);
        }
        if (p === passes - 1) {
          env[i] = envCur * envCur * (3 - 2 * envCur);
          fActive[i] = fCur;
        }
      }
    }

    let totalDphi = 0;
    for (let i = 0; i < n; i++) {
      if (env[i] > 0) totalDphi += (TWO_PI * fActive[i]) / SR;
    }

    let scale = 1;
    if (loop && totalDphi > 0) {
      const cycles = Math.max(1, Math.round(totalDphi / TWO_PI));
      scale = (cycles * TWO_PI) / totalDphi;
    }

    const audio = new Float32Array(n);
    if (synth.wave === 'raw') {
      // Match soundcanvas WASM: uncompressed 0.62 PolyBLEP sawtooth + gentle 1290 Hz 1-pole rolloff
      const lpDecay = Math.exp((-TWO_PI * 1290) / SR);
      const lpAlpha = 1 - lpDecay;
      const scaleInvSR = scale / SR;
      const amp = 0.62 * gainScale;
      let ph = 0;
      let lp = 0;
      for (let p = 0; p < passes; p++) {
        if (!loop) {
          ph = 0;
          lp = 0;
        }
        const write = p === passes - 1;
        for (let i = 0; i < n; i++) {
          const e = env[i];
          if (e > 0) {
            const dt = fActive[i] * scaleInvSR;
            ph = (ph + dt) % 1;
            const dry = (2 * ph - 1 - polyBlep(ph, dt)) * e * amp;
            lp += lpAlpha * (dry - lp);
          } else {
            lp *= lpDecay;
            if (lp > -1e-7 && lp < 1e-7) lp = 0;
          }
          if (write) audio[i] = lp;
        }
      }
    } else {
      let phi = 0;
      for (let i = 0; i < n; i++) {
        const e = env[i];
        if (e <= 0) continue;
        const f = fActive[i];
        phi = (phi + ((TWO_PI * f) / SR) * scale) % TWO_PI;
        const bassWarmth = 1 + 0.25 * Math.max(0, 1 - f / 220);
        const raw = sampleWave(synth.wave, phi, f) * e * synth.gain * bassWarmth * gainScale;
        audio[i] = Math.tanh(raw);
      }
    }

    return { ys, aud, env, fActive, audio, scale };
  }

  _synthesize(h, unit, view, loop, opts = {}) {
    const synth = { ...DEFAULT_SYNTH, ...opts, floor:view[2] };
    const n = Math.max(1, Math.round(16 * unit * SR));
    const xs = new Float64Array(n);
    for (let i = 0; i < n; i++) xs[i] = -8 + (16 * i) / n;
    const allYs = this.evalLayers(h, xs);
    const ymax = ymaxOf(view);
    const numLayers = allYs.length;
    const gainScale = numLayers === 1 ? 1 : 0.72 / Math.pow(numLayers - 0.35, 0.25);

    const voices = allYs.map((ys) => this._renderVoice(ys, n, ymax, synth, loop, gainScale));
    // Process isolated voices while the oscillator, gate and pitch buffers are
    // still available. Never infer lane numbers from their order (y3 may be absent).
    if (synth.processVoices) {
      const extra = this.programs.get(h).compiled.extraYs ?? [];
      synth.processVoices(Object.fromEntries(voices.map((voice, i) => [i ? extra[i - 1].name : 'y', voice])));
    }
    let out;
    const muted = synth.muted;
    const hasMuted = muted?.some(Boolean);
    if (numLayers === 1) {
      out = hasMuted && muted[0] ? new Float32Array(n) : voices[0].audio;
    } else {
      out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let mix = 0;
        for (let v = 0; v < numLayers; v++) if (!muted?.[v]) mix += voices[v].audio[i];
        // Transparent safety ceiling above 0.88 prevents hard digital clipping without coloring normal dynamics
        if (mix > 0.88) mix = 0.88 + 0.12 * Math.tanh((mix - 0.88) / 0.12);
        else if (mix < -0.88) mix = -0.88 - 0.12 * Math.tanh((-mix - 0.88) / 0.12);
        out[i] = mix;
      }
    }

    // Compute 120 Hz bass-drop shake envelope across ALL layers (so 808 y2 triggers shake under melody y)
    const shakeFps = 120;
    const shakeLen = Math.max(1, Math.round((n / SR) * shakeFps));
    const shake = new Float32Array(shakeLen);
    const win = Math.max(1, Math.round(0.008 * SR));
    const upDecay = Math.exp(-1 / (0.008 * SR));
    const settleDecay = Math.exp(-1 / (0.078 * SR));
    const attackRate = 1 - Math.exp(-1 / (0.0015 * SR));
    let imp = 0;

    for (let i = 0; i < n; i++) {
      let maxDrop = 0;
      let anyHoldBass = false;
      for (let v = 0; v < numLayers; v++) {
        if (muted?.[v]) continue;
        const vc = voices[v];
        const active = vc.env[i] > 0.25 && vc.aud[i] === 1;
        if (!active) continue;
        const yNow = vc.ys[i];
        const yPrev = i >= win && vc.aud[i - win] === 1 ? vc.ys[i - win] : yNow;
        const yDrop = yPrev - yNow;
        if (yNow < 0.35 && yDrop > 0.045) {
          if (yDrop > maxDrop) maxDrop = yDrop;
          anyHoldBass = true;
        } else if (yDrop >= -0.02 && vc.fActive[i] <= 155) {
          anyHoldBass = true;
        }
      }

      if (maxDrop > 0) {
        const target = Math.min(1, maxDrop * 6.0);
        imp += (target - imp) * attackRate;
      } else if (!anyHoldBass) {
        imp *= upDecay;
      } else {
        imp *= settleDecay;
      }

      if (maxDrop === 0 && imp < 0.005) imp = 0;
      const frameIdx = Math.min(shakeLen - 1, Math.floor((i * shakeLen) / n));
      if (imp > shake[frameIdx]) shake[frameIdx] = imp;
    }

    return { data: out, shake, shakeFps, info: { start: 0, scale: voices[0].scale } };
  }

  makeAudio(h, unit, view, opts) {
    const res = this._synthesize(h, unit, view, false, opts);
    return Float64Array.from(res.data);
  }

  // Plays graphs one after another as a single take. Every line keeps its phase
  // across the joins, so a pitch held over a cut is one unbroken note.
  chain(links, view) {
    const graphs = links.map(({ h, n }) => this.evalLayers(h, Float64Array.from({ length: n }, (_, i) => -8 + (16 * i) / n)));
    const lanes = graphs[0].length, total = links.reduce((sum, { n }) => sum + n, 0);
    if (graphs.some((g) => g.length !== lanes)) throw new Error('Flowing graphs need the same number of lines.');
    const out = new Float32Array(total), ys = new Float64Array(total);
    const gain = lanes === 1 ? 1 : 0.72 / Math.pow(lanes - 0.35, 0.25);
    for (let lane = 0; lane < lanes; lane++) {
      let at = 0;
      for (const graph of graphs) { ys.set(graph[lane], at); at += graph[lane].length; }
      const { audio } = this._renderVoice(ys, total, ymaxOf(view), { ...DEFAULT_SYNTH, floor: view[2] }, false, gain);
      for (let i = 0; i < total; i++) out[i] += audio[i];
    }
    return out;
  }

  makeLoop(h, unit, view, opts) {
    return this._synthesize(h, unit, view, true, opts);
  }
}

export async function matchUnit(catalog, templates, src) {
  try {
    const hash = await sha1Hex(compileProgram(src).key);
    if (catalog && catalog[hash]) return catalog[hash].unit;
    if (templates) {
      for (const tpl of templates) {
        if (tpl.hash === hash) return tpl.unit;
      }
    }
  } catch {}
  return null;
}

export async function build(engine, catalog, src, overrides = {}) {
  const prog = compileProgram(src);
  const hash = await sha1Hex(prog.key);
  const hit = catalog ? catalog[hash] || null : null;
  let { display, defs } = prog;
  let view = null;
  let unit = DEFAULT_UNIT;
  if (hit) {
    display = hit.display;
    defs = hit.defs.map((d) => [d[0], d[1]]);
    view = hit.view;
    unit = hit.unit;
  }
  if (overrides.unit && Number.isFinite(overrides.unit) && overrides.unit > 0) {
    unit = overrides.unit;
  }

  let h;
  try {
    h = engine.compile(prog.compiled);
  } catch {
    throw new Bad('I could not play that one. Check the brackets and the commas.');
  }

  try {
    const xs = linspace(-8, 8, 4001);
    let probes = engine.evalLayers(h, xs);
    // Never stretch a sequenced beat, a rest, or a multi-voice arrangement.
    let domain = null;
    if (!hit && !defs.length && probes.length === 1 &&
        !/\b(piecewise|floor|ceil|round|mod|sign)\b/i.test(display)) {
      domain = engine.fitSweep(h, xs, probes[0]);
      if (domain) probes = engine.evalLayers(h, xs);
    }
    if (!probes.some((pr) => pr.some(Number.isFinite))) {
      throw new Bad('That formula has no value anywhere between x = −8 and 8, so it makes no sound.');
    }
    if (!view) view = engine.autoView(h, probes);
    const ymax = ymaxOf(view);
    let ok = 0;
    const plen = probes[0].length;
    for (let i = 0; i < plen; i++) {
      for (let li = 0; li < probes.length; li++) {
        if (audible(probes[li][i], ymax, view[2])) {
          ok++;
          break;
        }
      }
    }
    // A short mathematical impact may deliberately leave most of a bar empty.
    if (view[2] !== undefined ? ok === 0 : ok / plen < 0.03) {
      if (view[2] !== undefined) throw new Bad('Almost silent. Keep more of the pitch curve inside 20–4,000 Hz.');
      throw new Bad('Almost silent. Bring more of the curve into the playable range (50–4,000 Hz, y ≈ −2.83 to 6.91).');
    }
    return {
      h,
      display,
      defs,
      line: screenLine(display, defs),
      text: programText(display, defs),
      domain, view,
      unit,
      hit,
      hash,
    };
  } catch (e) {
    engine.release(h);
    throw e;
  }
}

export function randomFormula(engine, rand = Math.random) {
  for (let i = 0; i < 30; i++) {
    const src = TEMPLATES[Math.floor(rand() * TEMPLATES.length)](rand);
    let h = 0;
    try {
      const prog = compileProgram(src);
      h = engine.compile(prog.compiled);
      const probe = engine.eval(h, linspace(-8, 8, 4001));
      if (!probe.some(Number.isFinite)) continue;
      const view = engine.autoView(h);
      const ymax = ymaxOf(view);
      let ok = 0;
      for (const y of probe) if (audible(y, ymax)) ok++;
      if (ok / probe.length >= 0.3) return src;
    } catch {
      // try next template
    } finally {
      if (h) engine.release(h);
    }
  }
  return 'tan(x^3/20)';
}
