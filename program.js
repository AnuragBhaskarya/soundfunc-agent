// Math formula parser, normalizer, validator, pretty-printer, and canonical key generator.
// Pure JS recursive-descent parser for a safe math subset (no eval / Function).

export class Bad extends Error {}

export const MAX_LEN = 4000;
const MAX_NODES = 10000;
const MAX_DEPTH = 190;
const LAYER_RE = /^y[2-9]$/;

export const FUNCS = [
  'sin', 'cos', 'tan', 'sec', 'csc', 'cot', 'asin', 'acos', 'atan',
  'sinh', 'cosh', 'tanh', 'exp', 'log', 'ln', 'log2', 'log10',
  'sqrt', 'cbrt', 'abs', 'sign', 'floor', 'ceil', 'round',
  'mod', 'min', 'max', 'piecewise',
];
const FUNC_SET = new Set(FUNCS);
const CONSTS = new Set(['pi', 'e', 'nan', 'x']);
const ARITY = { piecewise: 0, mod: 2, min: 2, max: 2 };
const RESERVED = new Set([...FUNCS, ...CONSTS, 'y']);
const GENERIC = 'I could not play that one. Check the brackets and the commas.';
const PY_KEYWORDS = new Set([
  'and', 'or', 'not', 'if', 'else', 'elif', 'lambda', 'in', 'is', 'for', 'while', 'def',
  'class', 'return', 'yield', 'await', 'async', 'import', 'from', 'as', 'with', 'try',
  'except', 'finally', 'raise', 'del', 'pass', 'break', 'continue', 'global', 'nonlocal', 'assert',
]);

// ---------------------------------------------------------------- Normalization

const W = '[\\p{L}\\p{N}_]';

function pyStrip(s, chars) {
  if (chars === undefined) return s.trim();
  let a = 0;
  let b = s.length;
  while (a < b && chars.includes(s[a])) a++;
  while (b > a && chars.includes(s[b - 1])) b--;
  return s.slice(a, b);
}

const PAIRS = [
  ['·', '*'], ['×', '*'], ['⋅', '*'], ['∗', '*'],
  ['÷', '/'], ['−', '-'], ['–', '-'],
  ['π', 'pi'], ['²', '^2'], ['³', '^3'], ['√', 'sqrt'],
  ['|', '¦'], ['，', ','], ['（', '('], ['）', ')'],
  ['[', '('], [']', ')'], ['≤', '<='], ['≥', '>='],
];

/**
 * Normalizes human-friendly math notation into canonical Python-like expression syntax.
 */
export function normalize(src) {
  let s = pyStrip(pyStrip(pyStrip(src), '`'));
  s = s.replace(/^\s*(y|f\s*\(\s*x\s*\))\s*=\s*/u, '');
  for (const [a, b] of PAIRS) s = s.split(a).join(b);
  s = s.replace(/¦([^¦]*)¦/gu, 'abs($1)');
  s = s.replace(new RegExp(`(?<=${W.slice(0, -1)})])\\s*(?=abs\\()`, 'gu'), '*');
  if (s.includes('¦')) throw new Bad('Unmatched | … | (absolute value).');
  s = s.split('^').join('**');
  s = s.replace(/(?<![<>!=])=(?!=)/gu, '==');
  s = s.replace(new RegExp(`(?<!${W.slice(0, -1)}.])0+(?=\\d)`, 'gu'), '');
  s = s.replace(/(\d)\s*(?![eE][-+]?\d)([a-zA-Z(])/gu, '$1*$2');
  s = s.replace(/\)\s*([a-zA-Z0-9(])/gu, ')*$1');
  s = s.replace(/\bx\s*\(/gu, 'x*(');
  s = s.replace(/\b(x|pi|e)\s*(x|pi|e)\b/gu, '$1*$2');
  s = s.replace(/\b(log2|log10)\*/gu, '$1');
  return s;
}

const DEF_RE = /^\s*([\p{L}_][\p{L}\p{N}_]*)\s*(?:\(\s*([\p{L}_][\p{L}\p{N}_]*)\s*\))?\s*=(?!=)\s*(.*)$/su;

/**
 * Splits a multi-line or semicolon-delimited program into `{ y, defs }`.
 * Optionally record each RHS start in the original textarea's UTF-16 offsets.
 */
export function splitProgram(src, offsets) {
  let s = pyStrip(pyStrip(pyStrip(src), '`'));
  s = s.replace(/^(\/play\b\s*)+/u, '');
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if ('([{（'.includes(ch)) depth++;
    else if (')]}）'.includes(ch)) depth = Math.max(0, depth - 1);
    if ((ch === ';' || ch === '\n') && depth === 0) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch === '\n' ? ' ' : ch;
    }
  }
  parts.push(cur);
  // Only outer whitespace, backticks and /play were stripped. A newline
  // inside an expression became one space, so all body offsets still match.
  let cursor = offsets ? src.indexOf(s) : 0;
  let y = null;
  const defs = [];
  const seen = new Set();
  for (const part of parts) {
    const q = part.trim();
    const start = cursor;
    cursor += part.length + 1;
    if (!q) continue;
    const m = DEF_RE.exec(q);
    const [name, arg, body] = m ? [m[1], m[2] || null, m[3]] : [null, null, q];
    const main = name === null || name === 'y' || (name === 'f' && arg === 'x');
    if (offsets) offsets.set(main ? 'y' : name, start + part.trimEnd().length - body.length);
    if (main) {
      if (y !== null) throw new Bad('Write y = … only once. Put the other lines as name = …');
      y = body;
      continue;
    }
    if (name !== null && LAYER_RE.test(name)) {
      if (arg) throw new Bad(`Write ${name} = … without (…).`);
      if (seen.has(name)) throw new Bad(`“${name}” is defined twice.`);
      seen.add(name);
      defs.push([name, null, body]);
      continue;
    }
    if (RESERVED.has(name) || name === 'x' || name.startsWith('_')) {
      throw new Bad(`“${name}” is already taken. Pick another name, like v or n.`);
    }
    if (arg && (RESERVED.has(arg) || arg.startsWith('_'))) {
      throw new Bad(`Use another letter than “${arg}” inside ${name}(…).`);
    }
    if (seen.has(name)) throw new Bad(`“${name}” is defined twice.`);
    seen.add(name);
    defs.push([name, arg, body]);
  }
  if (y === null || !y.trim()) throw new Bad('Send a formula, like tan(x^3/20).');
  return { y, defs };
}

// ---------------------------------------------------------------- Parser

class PySyntax extends Error {}

function tokenize(s, atoms) {
  const out = [];
  let i = 0;
  const n = s.length;
  const isIdStart = (c) => /[\p{L}_]/u.test(c);
  const isId = (c) => /[\p{L}\p{N}\p{Mn}\p{Mc}_]/u.test(c);
  while (i < n) {
    const c = s[i];
    if (/\s/u.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(s[i + 1] || ''))) {
      const m = /^(?:(?:\d(?:_?\d)*)?\.\d(?:_?\d)*|\d(?:_?\d)*\.?)(?:[eE][-+]?\d(?:_?\d)*)?[jJ]?/.exec(s.slice(i));
      const txt = m[0];
      atoms?.push({ start: i, end: i + txt.length });
      i += txt.length;
      if (i < n && isId(s[i])) throw new PySyntax('invalid literal');
      if (/[jJ]$/.test(txt)) {
        out.push({ k: 'num', complex: true, v: 0 });
      } else {
        const clean = txt.replace(/_/g, '');
        if (/^0\d/.test(clean) && !/[.eE]/.test(clean) && /[1-9]/.test(clean)) throw new PySyntax('leading zeros');
        out.push({ k: 'num', v: Number(clean.startsWith('.') ? '0' + clean : clean.endsWith('.') ? clean + '0' : clean) });
      }
      continue;
    }
    if (c === '"' || c === "'") {
      const j = s.indexOf(c, i + 1);
      if (j < 0) throw new PySyntax('unterminated string');
      out.push({ k: 'str' });
      i = j + 1;
      continue;
    }
    if (isIdStart(c)) {
      let j = i + 1;
      while (j < n && isId(s[j])) j++;
      atoms?.push({ start: i, end: j });
      const name = s.slice(i, j).normalize('NFKC');
      i = j;
      if (i < n && (s[i] === '"' || s[i] === "'") && /^[rbfuRBFU]{1,2}$/.test(name)) continue;
      out.push({ k: 'name', v: name });
      continue;
    }
    const three = s.slice(i, i + 3);
    if (['**=', '//=', '>>=', '<<=', '...'].includes(three)) {
      out.push({ k: 'op', v: three });
      i += 3;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (['**', '//', '<=', '>=', '==', '!=', '<<', '>>', '->', ':=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '@='].includes(two)) {
      out.push({ k: 'op', v: two });
      i += 2;
      continue;
    }
    if ('+-*/%<>()[]{},.:;@&|^~='.includes(c)) {
      out.push({ k: 'op', v: c });
      i++;
      continue;
    }
    throw new PySyntax(`invalid character ${c}`);
  }
  return out;
}

class PyParser {
  constructor(toks) {
    this.t = toks;
    this.p = 0;
    this.depth = 0;
  }
  peek(o = 0) { return this.t[this.p + o]; }
  isOp(v, o = 0) { const t = this.peek(o); return t && t.k === 'op' && t.v === v; }
  isKw(v, o = 0) { const t = this.peek(o); return t && t.k === 'name' && t.v === v; }
  eatOp(...vs) {
    const t = this.peek();
    if (t && t.k === 'op' && vs.includes(t.v)) {
      this.p++;
      return t.v;
    }
    return null;
  }
  expect(v) { if (!this.eatOp(v)) throw new PySyntax(`expected ${v}`); }
  enter() { if (++this.depth > MAX_DEPTH) throw new PySyntax('too deep'); }
  leave() { this.depth--; }

  parseAll() {
    if (!this.t.length) throw new PySyntax('empty');
    const e = this.test();
    if (this.p < this.t.length) {
      if (this.isOp(',')) {
        while (this.eatOp(',')) if (this.p < this.t.length) this.test();
        if (this.p < this.t.length) throw new PySyntax('trailing');
        return { t: 'Other' };
      }
      throw new PySyntax('trailing');
    }
    return e;
  }

  test() {
    this.enter();
    try {
      if (this.isKw('lambda')) {
        this.p++;
        while (this.p < this.t.length && !this.isOp(':')) this.p++;
        this.expect(':');
        this.test();
        return { t: 'Other' };
      }
      let e = this.orTest();
      if (this.isKw('if')) {
        this.p++;
        this.orTest();
        if (!this.isKw('else')) throw new PySyntax('expected else');
        this.p++;
        this.test();
        e = { t: 'Other' };
      }
      return e;
    } finally {
      this.leave();
    }
  }

  orTest() {
    let e = this.andTest();
    while (this.isKw('or')) { this.p++; this.andTest(); e = { t: 'Other' }; }
    return e;
  }

  andTest() {
    let e = this.notTest();
    while (this.isKw('and')) { this.p++; this.notTest(); e = { t: 'Other' }; }
    return e;
  }

  notTest() {
    if (this.isKw('not')) { this.p++; this.notTest(); return { t: 'Other' }; }
    return this.comparison();
  }

  comparison() {
    const first = this.bor();
    const ops = [];
    const cs = [];
    const MAP = { '<': 'Lt', '>': 'Gt', '<=': 'LtE', '>=': 'GtE', '==': 'Eq', '!=': 'NotEq' };
    for (;;) {
      const o = this.eatOp('<', '>', '<=', '>=', '==', '!=');
      if (o) { ops.push(MAP[o]); cs.push(this.bor()); continue; }
      if (this.isKw('in') || this.isKw('is') || (this.isKw('not') && this.isKw('in', 1))) {
        this.p += this.isKw('not') ? 2 : 1;
        if (this.isKw('not')) this.p++;
        ops.push('Other');
        cs.push(this.bor());
        continue;
      }
      break;
    }
    return ops.length ? { t: 'Compare', l: first, ops, cs } : first;
  }

  bor() {
    let e = this.bxor();
    while (this.eatOp('|')) { this.bxor(); e = { t: 'Other' }; }
    return e;
  }

  bxor() {
    let e = this.band();
    while (this.eatOp('^')) { this.band(); e = { t: 'Other' }; }
    return e;
  }

  band() {
    let e = this.shift();
    while (this.eatOp('&')) { this.shift(); e = { t: 'Other' }; }
    return e;
  }

  shift() {
    let e = this.arith();
    while (this.eatOp('<<', '>>')) { this.arith(); e = { t: 'Other' }; }
    return e;
  }

  arith() {
    let e = this.term();
    for (;;) {
      const o = this.eatOp('+', '-');
      if (!o) return e;
      e = { t: 'BinOp', op: o === '+' ? 'Add' : 'Sub', l: e, r: this.term() };
    }
  }

  term() {
    let e = this.factor();
    const MAP = { '*': 'Mult', '/': 'Div', '//': 'FloorDiv', '%': 'Mod', '@': 'MatMult' };
    for (;;) {
      const o = this.eatOp('*', '/', '//', '%', '@');
      if (!o) return e;
      e = { t: 'BinOp', op: MAP[o], l: e, r: this.factor() };
    }
  }

  factor() {
    const o = this.eatOp('+', '-', '~');
    if (o) {
      this.enter();
      try {
        return { t: 'UnaryOp', op: o === '+' ? 'UAdd' : o === '-' ? 'USub' : 'Invert', v: this.factor() };
      } finally {
        this.leave();
      }
    }
    return this.power();
  }

  power() {
    if (this.isKw('await')) { this.p++; this.primary(); return { t: 'Other' }; }
    const a = this.primary();
    if (this.eatOp('**')) {
      this.enter();
      try {
        return { t: 'BinOp', op: 'Pow', l: a, r: this.factor() };
      } finally {
        this.leave();
      }
    }
    return a;
  }

  primary() {
    let e = this.atom();
    for (;;) {
      if (this.eatOp('(')) {
        this.enter();
        const args = [];
        let other = false;
        while (!this.isOp(')')) {
          if (this.p >= this.t.length) throw new PySyntax('missing )');
          if (this.eatOp('*', '**')) other = true;
          if (this.peek() && this.peek().k === 'name' && this.isOp('==', 1) === false && this.isOp('=', 1)) {
            this.p += 2;
            other = true;
          }
          const a = this.test();
          if (this.isKw('for')) {
            while (this.p < this.t.length && !this.isOp(')')) this.p++;
            other = true;
          }
          args.push(a);
          if (!this.eatOp(',')) break;
        }
        this.expect(')');
        this.leave();
        e = other ? { t: 'Other' } : { t: 'Call', f: e, args };
        continue;
      }
      if (this.eatOp('.')) {
        const t = this.peek();
        if (!t || t.k !== 'name') throw new PySyntax('attr');
        this.p++;
        e = { t: 'Other' };
        continue;
      }
      if (this.eatOp('[')) {
        this.enter();
        this.test();
        while (this.eatOp(',', ':')) if (!this.isOp(']')) this.test();
        this.expect(']');
        this.leave();
        e = { t: 'Other' };
        continue;
      }
      return e;
    }
  }

  atom() {
    const t = this.peek();
    if (!t) throw new PySyntax('ends early');
    if (t.k === 'num') {
      this.p++;
      return t.complex ? { t: 'Const', kind: 'complex' } : { t: 'Const', kind: 'num', v: t.v };
    }
    if (t.k === 'str') {
      while (this.peek() && this.peek().k === 'str') this.p++;
      return { t: 'Const', kind: 'str' };
    }
    if (t.k === 'name') {
      this.p++;
      if (t.v === 'True' || t.v === 'False') return { t: 'Const', kind: 'bool' };
      if (t.v === 'None') return { t: 'Const', kind: 'none' };
      if (PY_KEYWORDS.has(t.v)) throw new PySyntax('keyword');
      return { t: 'Name', id: t.v };
    }
    if (this.eatOp('(')) {
      this.enter();
      try {
        if (this.eatOp(')')) return { t: 'Other' };
        const e = this.test();
        if (this.isOp(',')) {
          while (this.eatOp(',')) if (!this.isOp(')')) this.test();
          this.expect(')');
          return { t: 'Other' };
        }
        if (this.isKw('for')) {
          while (this.p < this.t.length && !this.isOp(')')) this.p++;
          this.expect(')');
          return { t: 'Other' };
        }
        this.expect(')');
        return e;
      } finally {
        this.leave();
      }
    }
    if (this.eatOp('[') || this.eatOp('{')) {
      const close = this.t[this.p - 1].v === '[' ? ']' : '}';
      let d = 1;
      while (this.p < this.t.length && d) {
        const q = this.t[this.p++];
        if (q.k === 'op' && (q.v === '[' || q.v === '{' || q.v === '(')) d++;
        if (q.k === 'op' && (q.v === ']' || q.v === '}' || q.v === ')')) d--;
      }
      if (d) throw new PySyntax(`missing ${close}`);
      return { t: 'Other' };
    }
    if (this.isOp('...')) { this.p++; return { t: 'Const', kind: 'none' }; }
    throw new PySyntax('unexpected');
  }
}

function pyParse(src) {
  return new PyParser(tokenize(src)).parseAll();
}

// ---------------------------------------------------------------- AST Rewrites & Validation

function varCalls(n, funcs) {
  if (!n || typeof n !== 'object') return n;
  switch (n.t) {
    case 'BinOp': return { ...n, l: varCalls(n.l, funcs), r: varCalls(n.r, funcs) };
    case 'UnaryOp': return { ...n, v: varCalls(n.v, funcs) };
    case 'Compare': return { ...n, l: varCalls(n.l, funcs), cs: n.cs.map((c) => varCalls(c, funcs)) };
    case 'Call': {
      const c = { ...n, f: varCalls(n.f, funcs), args: n.args.map((a) => varCalls(a, funcs)) };
      if (c.f.t === 'Name' && !funcs.has(c.f.id) && !FUNC_SET.has(c.f.id) && c.args.length === 1) {
        return { t: 'BinOp', op: 'Mult', l: c.f, r: c.args[0] };
      }
      return c;
    }
    default: return n;
  }
}

function chains(n) {
  if (!n || typeof n !== 'object') return n;
  switch (n.t) {
    case 'BinOp': return { ...n, l: chains(n.l), r: chains(n.r) };
    case 'UnaryOp': return { ...n, v: chains(n.v) };
    case 'Call': return { ...n, f: chains(n.f), args: n.args.map(chains) };
    case 'Compare': {
      const l0 = chains(n.l);
      const cs = n.cs.map(chains);
      if (n.ops.length === 1) return { ...n, l: l0, cs };
      let left = l0;
      let out = null;
      n.ops.forEach((op, k) => {
        const c = { t: 'Compare', l: left, ops: [op], cs: [cs[k]] };
        out = out === null ? c : { t: 'BinOp', op: 'Mult', l: out, r: c };
        left = cs[k];
      });
      return out;
    }
    default: return n;
  }
}

function children(n) {
  switch (n.t) {
    case 'BinOp': return [n.l, n.r];
    case 'UnaryOp': return [n.v];
    case 'Compare': return [n.l, ...n.cs];
    case 'Call': return [n.f, ...n.args];
    default: return [];
  }
}

function weight(n) {
  switch (n.t) {
    case 'BinOp':
    case 'UnaryOp':
      return 2;
    case 'Compare':
      return 1 + n.ops.length;
    case 'Name':
      return 2;
    default:
      return 1;
  }
}

function check(tree, names, funcs, count) {
  count.n += 1;
  const queue = [tree];
  while (queue.length) {
    const n = queue.shift();
    count.n += weight(n);
    if (count.n > MAX_NODES) throw new Bad('That formula is too long.');
    if (n.t === 'BinOp') {
      if (n.op === 'MatMult') throw new Bad('That is not a math formula I can play.');
    } else if (n.t === 'UnaryOp') {
      if (n.op === 'Invert') throw new Bad('That is not a math formula I can play.');
    } else if (n.t === 'Compare') {
      if (n.ops.includes('Other')) throw new Bad('That is not a math formula I can play.');
    } else if (n.t === 'Const') {
      if (n.kind !== 'num') throw new Bad('Only numbers are allowed as values.');
    } else if (n.t === 'Name') {
      if (!FUNC_SET.has(n.id) && !CONSTS.has(n.id) && !names.has(n.id) && !funcs.has(n.id)) {
        const hint = !n.id.startsWith('_')
          ? `Define it after a semicolon, like \`…; ${n.id} = mod(x, 1)\`, or use`
          : 'Use';
        throw new Bad(`Unknown name “${n.id}”. ${hint} x, numbers, pi, e and: ${[...FUNCS].sort().join(', ')}.`);
      }
    } else if (n.t === 'Call') {
      if (n.f.t !== 'Name' || (!FUNC_SET.has(n.f.id) && !funcs.has(n.f.id))) {
        throw new Bad('Only the listed functions (and ones you define) can be called.');
      }
      const id = n.f.id;
      const want = funcs.has(id) ? 1 : (ARITY[id] ?? 1);
      if (!n.args.length || (want && n.args.length !== want)) {
        throw new Bad(
          id === 'piecewise'
            ? `Check the arguments of ${id}(…).`
            : want === 1
              ? `${id}(…) takes one number.`
              : `${id}(…) takes ${want} numbers, like ${id}(x, 2).`
        );
      }
    } else {
      throw new Bad('That is not a math formula I can play.');
    }
    queue.push(...children(n));
  }
}

function runtimeCheck(n, funcs) {
  switch (n.t) {
    case 'Const':
      return 'num';
    case 'Name':
      if (FUNC_SET.has(n.id) || funcs.has(n.id)) throw new Bad(GENERIC);
      return 'num';
    case 'UnaryOp': {
      const t = runtimeCheck(n.v, funcs);
      if (t === 'bool' && n.op === 'USub') throw new Bad(GENERIC);
      return 'num';
    }
    case 'BinOp': {
      const a = runtimeCheck(n.l, funcs);
      const b = runtimeCheck(n.r, funcs);
      if (a === 'bool' && b === 'bool') {
        if (n.op === 'Sub') throw new Bad(GENERIC);
        if (n.op === 'Add' || n.op === 'Mult') return 'bool';
      }
      return 'num';
    }
    case 'Compare':
      runtimeCheck(n.l, funcs);
      n.cs.forEach((c) => runtimeCheck(c, funcs));
      return 'bool';
    case 'Call': {
      const ts = n.args.map((a) => runtimeCheck(a, funcs));
      const id = n.f.id;
      if (funcs.has(id)) return 'num';
      if (id === 'abs') return ts[0];
      if ((id === 'min' || id === 'max') && ts.every((t) => t === 'bool')) return 'bool';
      if (id === 'piecewise') {
        const vals = ts.filter((_, k) => k % 2 === 1 || k === ts.length - 1);
        return ts.length % 2 === 1 && vals.every((t) => t === 'bool') ? 'bool' : 'num';
      }
      return 'num';
    }
    default:
      return 'num';
  }
}

// ---------------------------------------------------------------- Canonical Key

export function pyFloatRepr(v) {
  if (Number.isNaN(v)) return 'nan';
  if (v === Infinity) return 'inf';
  if (v === -Infinity) return '-inf';
  if (v === 0) return Object.is(v, -0) ? '-0.0' : '0.0';
  const sign = v < 0 ? '-' : '';
  const [mant, expS] = Math.abs(v).toExponential().split('e');
  const digits = mant.replace('.', '');
  const exp = Number(expS);
  if (exp < -4 || exp >= 16) {
    const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
    const e = Math.abs(exp) < 10 ? `0${Math.abs(exp)}` : String(Math.abs(exp));
    return `${sign}${m}e${exp < 0 ? '-' : '+'}${e}`;
  }
  if (exp < 0) return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`;
  if (digits.length <= exp + 1) return `${sign}${digits}${'0'.repeat(exp + 1 - digits.length)}.0`;
  return `${sign}${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}`;
}

function canon(n) {
  switch (n.t) {
    case 'BinOp': return `(${canon(n.l)} ${n.op} ${canon(n.r)})`;
    case 'UnaryOp': return `(${n.op} ${canon(n.v)})`;
    case 'Compare': return `(${canon(n.l)}${n.ops.map((o, k) => ` ${o} ${canon(n.cs[k])}`).join('')})`;
    case 'Call': return `${canon(n.f)}[${n.args.map(canon).join(', ')}]`;
    case 'Name': return n.id;
    case 'Const': return pyFloatRepr(n.v);
    default: throw new Bad('That is not a math formula I can play.');
  }
}

function pyStrRepr(s) {
  if (s.includes("'") && !s.includes('"')) return `"${s.replace(/\\/g, '\\\\')}"`;
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function cmpStr(a, b) {
  const A = [...a];
  const B = [...b];
  for (let i = 0; i < Math.min(A.length, B.length); i++) {
    const d = A[i].codePointAt(0) - B[i].codePointAt(0);
    if (d) return d;
  }
  return A.length - B.length;
}

// ---------------------------------------------------------------- Pretty Printer

export function pretty(py) {
  // Keep the sign inside scientific literals out of operator spacing.
  const literal = py.replace(/(\d\.?[eE])([+-])(?=\d)/g,
    (_, prefix, sign) => prefix + (sign === '-' ? '\u0001' : '\u0002'));
  let s = literal.split('**').join('^').split('*').join(' · ').replace(/\bpi\b/gu, 'π');
  s = s.replace(new RegExp(`(?<=${W.slice(0, -1)})\\s])-(?=${W.slice(0, -1)}(\\s])`, 'gu'), ' − ');
  s = s.replace(/(^|[(,^])\s*-/gu, '$1−');
  s = s.replace(/\s*([+<>]=?|==|!=)\s*/gu, ' $1 ');
  s = s.replace(/\s*\/\s*/gu, '/');
  s = s.replace(/\s*,\s*/gu, ', ');
  s = s.replace(/\s+/gu, ' ').trim();
  s = s.split('( ').join('(').split(' )').join(')');
  s = s.replace(/(?<=\d)\.0\b/gu, '');
  s = s.replaceAll('\u0001', '−').replaceAll('\u0002', '+');
  return s;
}

// ---------------------------------------------------------------- Emitter

function numLit(v) {
  if (v === Infinity) return '1e999';
  return String(v);
}

function emit(n, ren, arg) {
  switch (n.t) {
    case 'Const':
      return numLit(n.v);
    case 'Name':
      if (arg && n.id === arg) return 'q';
      if (CONSTS.has(n.id)) return n.id;
      return ren.get(n.id);
    case 'UnaryOp':
      return n.op === 'USub' ? `(-${emit(n.v, ren, arg)})` : `(+${emit(n.v, ren, arg)})`;
    case 'BinOp': {
      const OP = { Add: '+', Sub: '-', Mult: '*', Div: '/', Pow: '**', Mod: '%', FloorDiv: '//' };
      return `(${emit(n.l, ren, arg)} ${OP[n.op]} ${emit(n.r, ren, arg)})`;
    }
    case 'Compare': {
      const OP = { Lt: '<', Gt: '>', LtE: '<=', GtE: '>=', Eq: '==', NotEq: '!=' };
      return `(${emit(n.l, ren, arg)} ${OP[n.ops[0]]} ${emit(n.cs[0], ren, arg)})`;
    }
    case 'Call': {
      const id = n.f.id;
      const name = FUNC_SET.has(id) && !ren.has(id) ? id : ren.get(id);
      return `${name}(${n.args.map((a) => emit(a, ren, arg)).join(', ')})`;
    }
    default:
      throw new Bad(GENERIC);
  }
}

function namesIn(n, out = []) {
  if (n.t === 'Name') out.push(n.id);
  children(n).forEach((c) => namesIn(c, out));
  return out;
}

/**
 * Validates and compiles a user formula string into:
 * - `display`, `defs`: pretty-printed display strings
 * - `key`: canonical AST string for SHA-1 catalog lookup
 * - `engineText`: normalized tab-separated representation
 * - `compiled`: topologically sorted AST for `engine.js`
 */
export function compileProgram(src) {
  if ([...src].length > MAX_LEN) throw new Bad(`Keep it under ${MAX_LEN} characters.`);
  const { y, defs } = splitProgram(src);
  const helperDefs = defs.filter((d) => !LAYER_RE.test(d[0]));
  const funcs = new Set(helperDefs.filter((d) => d[1]).map((d) => d[0]));
  const vars = new Set(helperDefs.filter((d) => !d[1]).map((d) => d[0]));
  const count = { n: 0 };
  const items = [];
  for (const [name, arg, body] of [['y', null, y], ...defs]) {
    const py = normalize(body);
    if (!py) throw new Bad(`${name} = … is empty.`);
    let tree;
    try {
      tree = pyParse(py);
    } catch (e) {
      if (e instanceof PySyntax) throw new Bad(`I could not read ${name} = … Check the brackets and operators.`);
      throw e;
    }
    tree = chains(varCalls(tree, funcs));
    check(tree, new Set([...vars, ...(arg ? [arg] : [])]), funcs, count);
    items.push({ name, arg, py, tree });
  }
  const keyItems = items.map((it) => [it.name, it.arg || '', canon(it.tree)]);
  keyItems.sort((a, b) => cmpStr(a[0], b[0]) || cmpStr(a[1], b[1]) || cmpStr(a[2], b[2]));
  const key = `[${keyItems.map((t) => `(${t.map(pyStrRepr).join(', ')})`).join(', ')}]`;

  const helperItems = items.slice(1).filter((it) => !LAYER_RE.test(it.name));
  const extraItems = items.slice(1).filter((it) => LAYER_RE.test(it.name)).sort((a, b) => cmpStr(a.name, b.name));

  const deps = new Map();
  for (const it of helperItems) {
    deps.set(it.name, new Set(namesIn(it.tree).filter((m) => (funcs.has(m) || vars.has(m)) && m !== it.arg)));
  }
  const order = [];
  const state = new Map();
  const visit = (n) => {
    if (state.get(n) === 1) throw new Bad(`“${n}” depends on itself.`);
    if (state.get(n) === 2) return;
    state.set(n, 1);
    for (const d of deps.get(n)) visit(d);
    state.set(n, 2);
    order.push(n);
  };
  for (const n of deps.keys()) visit(n);
  for (const it of items) {
    const shadow = new Set(funcs);
    runtimeCheck(it.tree, it.arg ? new Set([...shadow].filter((f) => f !== it.arg)) : shadow);
  }

  const ren = new Map();
  let k = 0;
  for (const n of order) ren.set(n, funcs.has(n) ? `f${k++}` : `v${k++}`);
  const byName = new Map(helperItems.map((it) => [it.name, it]));
  const lines = [`y\t${emit(items[0].tree, ren, null)}`];
  for (const it of extraItems) {
    lines.push(`${it.name}\t${emit(it.tree, ren, null)}`);
  }
  for (const n of order) {
    const it = byName.get(n);
    lines.push(it.arg ? `${ren.get(n)}(q)\t${emit(it.tree, ren, it.arg)}` : `${ren.get(n)}\t${emit(it.tree, ren, null)}`);
  }
  const display = pretty(items[0].py);
  const shownDefs = items.slice(1).map((it) => [it.arg ? `${it.name}(${it.arg})` : it.name, pretty(it.py)]);

  const compiled = {
    y: items[0].tree,
    extraYs: extraItems.map((it) => ({ name: it.name, tree: it.tree })),
    defs: order.map((n) => {
      const it = byName.get(n);
      return { name: it.name, arg: it.arg, tree: it.tree };
    }),
  };
  return { display, defs: shownDefs, key, engineText: lines.join('\n'), compiled };
}

const PW_SPANS_CACHE = new Map();

/**
 * Finds all `piecewise(...)` calls in a displayed formula string in pre-order
 * and returns character `[start, end]` spans for each argument.
 */
export function findPiecewiseSpans(text) {
  const cached = PW_SPANS_CACHE.get(text);
  if (cached) return cached;
  const list = [];
  const stack = [];
  const isId = (c) => /[\p{L}\p{N}_]/u.test(c);
  const trimSpan = (s, a, b) => {
    while (a < b && /\s/.test(s[a])) a++;
    while (b > a && /\s/.test(s[b - 1])) b--;
    return { start: a, end: b };
  };

  let i = 0;
  while (i < text.length) {
    if (text.startsWith('piecewise', i)) {
      const prev = i > 0 ? text[i - 1] : '';
      let j = i + 9;
      while (j < text.length && /\s/.test(text[j])) j++;
      if ((!prev || !isId(prev)) && text[j] === '(') {
        const entry = { args: [], curStart: j + 1 };
        list.push(entry);
        stack.push({ type: 'pw', entry });
        i = j + 1;
        continue;
      }
    }
    const ch = text[i];
    if (ch === '(') {
      stack.push({ type: 'paren' });
    } else if (ch === ',' && stack.length && stack[stack.length - 1].type === 'pw') {
      const top = stack[stack.length - 1].entry;
      top.args.push(trimSpan(text, top.curStart, i));
      top.curStart = i + 1;
    } else if (ch === ')') {
      const top = stack.pop();
      if (top && top.type === 'pw') {
        top.entry.args.push(trimSpan(text, top.entry.curStart, i));
      }
    }
    i++;
  }
  if (PW_SPANS_CACHE.size >= 256) PW_SPANS_CACHE.clear();
  PW_SPANS_CACHE.set(text, list);
  return list;
}

// Parse the already formatted RHS without running normalize again. All
// substitutions here preserve UTF-16 offsets used by the execution tracer.
// Keep explicit comparison chains and the spelling of every numeric literal.
export function notationTree(text, functions) {
  const atoms = [];
  const tokens = tokenize(text.replace(/[·×⋅∗]/g, '*').replace(/−/g, '-').replace(/÷/g, '/'), atoms);
  for (const token of tokens) if (token.v === '^') token.v = '**';
  const root = varCalls(new PyParser(tokens).parseAll(), functions);
  const cases = findPiecewiseSpans(text);
  let atom = 0, branch = 0;
  function locate(node) {
    if (node.t === 'Name' || node.t === 'Const') {
      const { start, end } = atoms[atom++];
      node.start = start;
      node.text = text.slice(start, end);
    }
    if (node.t === 'Call' && node.f.id === 'piecewise') node.spans = cases[branch++].args;
    for (const child of children(node)) locate(child);
  }
  locate(root);
  return root;
}

export function screenLine(display, defs) {
  return [display, ...defs.map(([n, e]) => `${n} = ${e}`)].join('; ');
}

// Keep raw scores keyboard-friendly without reprinting expressions or changing
// implicit products, whitespace, decimal tables or graph typography.
export function rawFormula(text) {
  return text.replace(/[·×⋅∗]/g, '*').replace(/[−–]/g, '-').replace(/÷/g, '/')
    .replace(/π/g, 'pi').replace(/≤/g, '<=').replace(/≥/g, '>=');
}

export function rawScore(display, defs = []) {
  return { display: rawFormula(display), defs: defs.map(([name, body]) => [name, rawFormula(body)]) };
}

export function programText(display, defs) {
  return [`y = ${display}`, ...defs.map(([n, e]) => `${n} = ${e}`)].join('\n');
}

export async function sha1Hex(text) {
  const data = new TextEncoder().encode(text);
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (subtle) {
    const h = await subtle.digest('SHA-1', data);
    return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  throw new Error('SHA-1 is not available');
}

const ri = (r, a, b) => a + Math.floor(r() * (b - a + 1));
const ch = (r, a) => a[Math.floor(r() * a.length)];
export const TEMPLATES = [
  (r) => `tan(x^3/${ri(r, 12, 32)})`,
  (r) => `tan(x^3/${ri(r, 14, 30)})/2`,
  (r) => `1/cos(x^3/${ri(r, 14, 30)})/2`,
  (r) => `1/cos(${ch(r, [2, 2.5, 3])}sinh(x/${ch(r, [2.5, 3])}))/2`,
  (r) => `tan(${ch(r, [6, 8, 10, 12])}sin(pi x/${ch(r, [8, 16])}))/2`,
  (r) => `tan(x|x|/${ch(r, [3, 4, 5])} − ${ch(r, [2, 3, 4])}sin(x/2))/2`,
  (r) => `tan(x^2/${ri(r, 4, 12)})/2`,
  (r) => `1/cos(x^2/${ri(r, 4, 10)})/3`,
  (r) => `tan(${ch(r, [4, 6, 8])}cos(x/${ch(r, [2, 3, 4])}))/2`,
  (r) => `${ch(r, [2, 3, 4])}sin(x)cos(${ch(r, [2, 3, 5])}x)`,
  (r) => `sin(x^2/${ri(r, 2, 6)})·${ch(r, [2, 3, 4])}`,
  (r) => `floor(x)^2/${ri(r, 5, 10)}`,
  (r) => `tan(x^3/${ri(r, 15, 30)}) + sin(${ch(r, [4, 6, 8])}x)/2`,
  (r) => `1/cos(x·sin(x)/${ch(r, [2, 3, 4])})/2`,
  (r) => `tan(sinh(x/${ch(r, [2, 2.5, 3])})·${ch(r, [2, 3, 4])})/2`,
];
