// Typeset once in em units. Source offsets stay attached to the boxes even
// when a fraction, cases block or subscript changes the reading order.
import { notationTree } from './program.js';

const FACE = '"STIX Two Math", "Times New Roman", serif';
const operators = {
  Add: '+', Sub: '−', Mult: '·', Mod: 'mod', Div: '/',
  Lt: '<', Gt: '>', LtE: '≤', GtE: '≥', Eq: '=', NotEq: '≠',
};
const precedence = { Add: 2, Sub: 2, Mult: 3, Mod: 3, Div: 3, FloorDiv: 3, Pow: 5 };

// y = 0 is the math axis, with u above and d below.
function group(parts) {
  let w = 0, u = 0, d = 0;
  for (const [b, x, y = 0, s = 1] of parts) {
    w = Math.max(w, x + s * b.w);
    u = Math.max(u, s * b.u - y);
    d = Math.max(d, s * b.d + y);
  }
  return { parts, w, u, d };
}

function row(boxes, gap = 0) {
  let x = 0;
  return group(boxes.map(b => {
    const left = x;
    x += b.w + gap;
    return [b, left];
  }));
}

function stack(boxes, gap) {
  const h = boxes.reduce((sum, b) => sum + b.u + b.d, 0) + gap * (boxes.length - 1);
  let top = -h / 2;
  return group(boxes.map(b => {
    const y = top + b.u;
    top = y + b.d + gap;
    return [b, 0, y];
  }));
}

const rule = w => ({ rule: true, w, u: .023, d: .023 });
const scaled = (b, s) => group([[b, 0, 0, s]]);

function typesetter(g) {
  const widths = new Map();
  g.font = '100px ' + FACE;
  function glyph(text) {
    if (!widths.has(text)) widths.set(text, g.measureText(text).width / 100);
    return { text, w: widths.get(text), u: .55, d: .49 };
  }

  function symbol(name) {
    const sub = /^(.+?)([0-9]+)$/.exec(name);
    if (sub) {
      const base = symbol(sub[1]);
      return group([[base, 0], [glyph(sub[2]), base.w + .02, .27, .72]]);
    }
    // Mathematical italic for single letters. A long identifier is one
    // upright word to distinguish it from a product of individual letters.
    if (/^[a-zA-Z]$/.test(name)) {
      const offset = name.charCodeAt(0) - (name < 'a' ? 65 : 97 - 26);
      const b = glyph(name === 'h' ? 'ℎ' : String.fromCodePoint(0x1d434 + offset));
      b.w += .065;
      return b;
    }
    return glyph(name);
  }

  function fence(b, left = '(', right = ')') {
    // A stacked numerator can be much taller than its denominator. Fit
    // both ends of the delimiter to the content, keeping its baseline.
    const up = Math.max(b.u, .54), down = Math.max(b.d, .54);
    function delimiter(text) {
      const h = (up + down) / 2;
      return group([[{ ...glyph(text), u: h, d: h, stretch: h / .54 }, 0, (down - up) / 2]]);
    }
    return row(right ? [delimiter(left), b, delimiter(right)] : [delimiter(left), b], .07);
  }

  function fraction(a, b) {
    const w = Math.max(a.w, b.w) * .88 + .22;
    return group([[rule(w), 0], [a, (w - .88 * a.w) / 2, -.13 - .88 * a.d, .88],
      [b, (w - .88 * b.w) / 2, .13 + .88 * b.u, .88]]);
  }

  function power(base, exponent) {
    return group([[base, 0], [exponent, base.w + .025, -Math.max(.42, base.u - .1), .72]]);
  }

  function cases(n, nested = false) {
    const pairs = [];
    for (let i = 0; i < n.args.length; i += 2) {
      const last = i + 1 === n.args.length;
      const j = last ? i : i + 1;
      const result = n.args[j].spans ? cases(n.args[j], true) : expression(n.args[j]);
      result.span = n.spans[j];
      pairs.push([result, scaled(last ? glyph('else') : expression(n.args[i]), .9)]);
    }
    // A single nested gate reads left to right. Keep the false branch
    // explicit: merging both guards could change first-match semantics.
    if (nested && n.args.length === 3 && pairs.every(pair => pair.every(b => b.u + b.d < 1.85))) {
      const [[yes, condition], [no]] = pairs;
      return { ...row([condition, glyph('?'), yes.choice ? fence(yes) : yes, glyph(':'), no], .16), choice: true };
    }
    function column(entries) {
      // Align on the condition, so a single long result cannot force a
      // column of unrelated conditions to the far edge of the page.
      const col = Math.max(...entries.map(([, cond]) => cond.w));
      const arrow = scaled(glyph('→'), .8);
      const lines = entries.map(([b, cond]) => group([
        [cond, col - cond.w], [arrow, col + .22], [b, col + .44 + arrow.w],
      ]));
      return stack(lines, .18);
    }
    // Very long scores read down each column, left to right. Keep each
    // result with its guard and leave the fallback at the very end.
    const single = column(pairs);
    const height = single.u + single.d;
    const shortTable = pairs.length >= 8 && single.w < 10 && height < 19;
    for (let n = Math.min(4, shortTable ? 2 : Math.ceil(height / 19), pairs.length); n > 1; n--) {
      const cols = [];
      let start = 0, remaining = height;
      for (let k = n; k > 0; k--) {
        let end = start, h = 0;
        do {
          const [b, cond] = pairs[end++];
          h += Math.max(b.u, cond.u) + Math.max(b.d, cond.d) + .18;
        } while (end <= pairs.length - k && (k === 1 || h < remaining / k));
        const c = column(pairs.slice(start, end));
        cols.push(c);
        remaining -= c.u + c.d + .18;
        start = end;
      }
      const top = Math.max(...cols.map(c => c.u));
      let x = 0;
      const table = group(cols.map(c => {
        const left = x;
        x += c.w + 1.25;
        return [c, left, c.u - top];
      }));
      if (shortTable || table.w <= Math.min(65, height * 1.4)) return fence(table, '{', '');
    }
    return fence(single, '{', '');
  }

  function call(n) {
    if (n.spans) return cases(n);
    const args = n.args.map(a => expression(a));
    const a = args[0];
    switch (n.f.id) {
      case 'abs': return fence(a, '|', '|');
      case 'floor': return fence(a, '⌊', '⌋');
      case 'ceil': return fence(a, '⌈', '⌉');
      case 'exp': return power(symbol('e'), a);
      case 'sqrt': {
        const root = glyph('√');
        // STIX radical extends .675 em above and .525 below the axis.
        const stretch = (a.u + a.d + .09) / 1.2;
        const x = root.w - .03;
        return group([[{ ...root, stretch, u: .675 * stretch, d: .525 * stretch }, 0, a.d - .525 * stretch],
          [rule(a.w + .12), x, -a.u - .09], [a, x + .06]]);
      }
      default: {
        const contents = args.flatMap((arg, i) => i ? [glyph(','), arg] : [arg]);
        return row([symbol(n.f.text), fence(row(contents, .08))], .045);
      }
    }
  }

  function expression(n, parent = 0) {
    let p = 6, b;
    switch (n.t) {
      case 'Name': return symbol(n.text);
      case 'Const': {
        // An integer can be a packed score. Preserve exact digit boundaries,
        // including repeated digits and two-digit cells.
        if (!/^\d+$/.test(n.text)) return glyph(n.text);
        const digits = [...n.text].map(c => glyph(c));
        return { ...row(digits), digitsAt: n.start };
      }
      case 'Call':
        if (n.f.id !== 'mod') return call(n);
        p = precedence.Mod;
        b = row([expression(n.args[0], p), glyph('mod'), expression(n.args[1], p + 1)], .18);
        break;
      case 'UnaryOp':
        p = 4;
        b = row([glyph(n.op === 'USub' ? '−' : '+'), expression(n.v, p)], .04);
        break;
      case 'Compare':
        p = 1;
        b = row([expression(n.l, 2), ...n.cs.flatMap((a, i) =>
          [glyph(operators[n.ops[i]]), expression(a, 2)])], .12);
        break;
      case 'BinOp':
        p = precedence[n.op];
        if (n.op === 'Pow') {
          const base = expression(n.l, 6);
          b = power(n.l.f?.id === 'exp' ? fence(base) : base, expression(n.r));
        } else if (n.op === 'FloorDiv' || (n.op === 'Div' && !(n.l.v === 0 && n.r.v === 0))) {
          const numerator = expression(n.l), denominator = expression(n.r);
          // A scale factor belongs beside a cases table. Avoid a fraction
          // bar that runs underneath the whole score.
          if (n.op === 'Div' && n.r.t === 'Const' && n.r.v !== 0 &&
              n.l.spans && numerator.w > 10) {
            b = row([fraction(glyph('1'), denominator), glyph('·'), numerator], .14);
            break;
          }
          b = fraction(numerator, denominator);
          return n.op === 'FloorDiv' ? fence(b, '⌊', '⌋') : b;
        } else if (n.op === 'Mult' && n.l.t === 'Const' &&
            ((n.r.t === 'Name' && /^[a-df-zA-Zπ]$/.test(n.r.text)) || n.r.f?.id === 'exp')) {
          b = row([expression(n.l), expression(n.r)], .04);
        } else {
          b = row([expression(n.l, p), glyph(operators[n.op]), expression(n.r, p + 1)],
            n.op === 'Mult' ? .065 : .12);
        }
        break;
      default: throw new Error('Unsupported notation ' + n.t);
    }
    return p < parent ? fence(b) : b;
  }

  function equation(lhs, rhs, functions) {
    const [name, arg] = lhs.split(/[()]/);
    const label = arg ? row([symbol(name), fence(symbol(arg))]) : symbol(name);
    const body = expression(notationTree(rhs, functions));
    body.span = { start: 0, end: rhs.length };
    return { ...row([label, glyph('='), body], .19), name, lhs, rhs };
  }

  function reading(name) {
    // The label is permanent ink. Only the right-aligned number is live.
    return row([scaled(symbol(name), .86), { value: name, w: 3.45, u: .5, d: .48 }], .18);
  }
  return { equation, reading };
}

// Keep all live values together in a quiet footer. Balance the number of
// columns across rows, leaving each slot wide enough for signed values.
function valueGrid(cells, width) {
  const gap = .92;
  for (let rows = 1; rows <= cells.length; rows++) {
    const cols = Math.ceil(cells.length / rows);
    const widths = Array(cols).fill(0);
    cells.forEach((c, i) => { widths[i % cols] = Math.max(widths[i % cols], c.w); });
    const w = widths.reduce((a, b) => a + b) + gap * (cols - 1);
    if (w > width && cols > 1) continue;
    const parts = [];
    let x = 0;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i], col = i % cols;
      if (!col) x = 0;
      parts.push([c, x + widths[col] - c.w, Math.floor(i / cols) * 1.2]);
      x += widths[col] + gap;
    }
    return scaled(group(parts), Math.min(1, width / w));
  }
}

// Find the shortest arrangement of consecutive equations at a given size.
// Shrink outlier expressions individually so a single long line cannot
// determine the type size for the entire page.
function pack(boxes, width) {
  const best = [];
  best[boxes.length] = { height: 0 };
  for (let i = boxes.length - 1; i >= 0; i--) {
    let w = 0, h = 0;
    for (let j = i; j < boxes.length; j++) {
      const b = boxes[j];
      const s = Math.min(j === 0 ? 1.16 : 1, width / b.w);
      w += b.w * s + (j === i ? 0 : 1.15);
      if (w > width + 1e-6) break;
      h = Math.max(h, (b.u + b.d) * s);
      const after = j + 1 === boxes.length ? 0 : i === 0 ? 1.05 : .65;
      const height = h + after + best[j + 1].height;
      if (!best[i] || height < best[i].height) best[i] = { height, w, h, after, next: j + 1 };
      if (i === 0) break; // Give the main equation its own line.
    }
  }
  return best;
}

function flatten(layout, box, x, y, size, block) {
  const start = layout.items.length;
  if (box.parts) {
    for (const [child, dx, dy = 0, s = 1] of box.parts) {
      flatten(layout, child, x + size * dx, y + size * dy, size * s, block);
    }
  } else if (box.value) {
    layout.slots.push({ name: box.value, x, y, size, w: size * box.w });
  } else {
    layout.items.push({ text: box.text, stretch: box.stretch, x, y, size, w: size * box.w });
  }
  function target(from, to, first, last, left, w) {
    block.targets.set(from + ':' + to, {
      first, last, x: left, y: y - size * box.u, w, h: size * (box.u + box.d),
    });
  }
  if (box.span) target(box.span.start, box.span.end, start, layout.items.length, x, size * box.w);
  if (box.digitsAt !== undefined) {
    for (let i = 0; i < box.parts.length; i++) {
      const first = layout.items[start + i];
      let w = 0;
      for (let len = 1; len <= 2 && i + len <= box.parts.length; len++) {
        w += layout.items[start + i + len - 1].w;
        target(box.digitsAt + i, box.digitsAt + i + len, start + i, start + i + len, first.x, w);
      }
    }
  }
}

export function layoutSheet(g, display, defs, maxw = 1640, maxh = 1120) {
  const { equation, reading } = typesetter(g);
  const functions = new Set(defs.filter(([n]) => n.includes('(')).map(([n]) => n.split('(')[0]));
  const sources = [['y', display], ...defs];
  const input = sources.findIndex(([, rhs]) => /(?<![\p{L}\p{N}_])x(?![\p{L}\p{N}_])/u.test(rhs));
  const boxes = sources.map(([lhs, rhs]) => equation(lhs, rhs, functions));
  const names = boxes.filter(b => !b.lhs.includes('(')).map(b => b.name);
  if (input >= 0) names.splice(1, 0, 'x');
  const cells = names.map(reading);
  const out = { sheet: true, items: [], blocks: [], slots: [] };
  // Keep outputs first, then group similarly tall definitions to avoid
  // wasting the space alongside nested piecewise functions.
  const tail = boxes.splice(1);
  const rank = b => /^y[2-9]$/.test(b.name) ? Infinity : b.u + b.d;
  boxes.push(...tail.sort((a, b) => rank(b) - rank(a)));
  const footer = size => scaled(valueGrid(cells, maxw / (size * .86)), .86);
  const gap = 1.12;
  // Keep the helpers subordinate to the main equation, unless fitting
  // an unusually wide main expression would make every line illegible.
  let lo = 0, hi = Math.min(52, Math.max(34, maxw / boxes[0].w / 1.1));
  for (let k = 0; k < 20; k++) {
    const size = (lo + hi) / 2;
    const values = footer(size);
    if ((pack(boxes, maxw / size)[0].height + gap + values.u + values.d) * size <= maxh) lo = size;
    else hi = size;
  }
  const rows = pack(boxes, maxw / lo);
  let w = 0;
  let top = 2462;
  for (let i = 0; i < boxes.length;) {
    const r = rows[i];
    w = Math.max(w, r.w * lo);
    let x = 1080 - r.w * lo / 2;
    for (; i < r.next; i++) {
      const b = boxes[i];
      const size = Math.min(i === 0 ? 1.16 * lo : lo, maxw / b.w);
      const block = { name: b.name, lhs: b.lhs, rhs: b.rhs, size, targets: new Map() };
      out.blocks.push(block);
      // Center adjacent equations optically, even beside a tall numerator.
      flatten(out, b, x, top + (r.h * lo + (b.u - b.d) * size) / 2, size, block);
      x += b.w * size + 1.15 * lo;
    }
    top += (r.h + r.after) * lo;
  }
  const values = footer(lo);
  const bottom = 2462 + rows[0].height * lo;
  const valueWidth = values.w * lo;
  const valueY = bottom + (gap + values.u) * lo;
  flatten(out, values, 1080 - valueWidth / 2, valueY, lo);
  w = Math.max(w, valueWidth);
  out.separator = { x: 1080 - w / 2, y: bottom + .54 * lo, w };
  out.bounds = { x: 1080 - w / 2 - 10, y: 2452, w: w + 20, h: valueY + values.d * lo - 2462 + 20 };
  return out;
}

function paint(g, items, first, last, color) {
  g.textAlign = 'left';
  g.textBaseline = 'alphabetic';
  g.fillStyle = color;
  let size = 0;
  for (let i = first; i < last; i++) {
    const item = items[i];
    if (item.size !== size) {
      size = item.size;
      g.font = size + 'px ' + FACE;
    }
    if (!item.text) {
      const thickness = Math.max(1.6, .046 * size);
      g.fillRect(item.x, item.y - thickness / 2, item.w, thickness);
    } else if (item.stretch) {
      g.save();
      g.translate(item.x, item.y);
      g.scale(1, item.stretch);
      g.fillText(item.text, 0, .255 * size);
      g.restore();
    } else {
      g.fillText(item.text, item.x, item.y + .255 * size);
    }
  }
}

export function drawSheet(g, layout, pal) {
  paint(g, layout.items, 0, layout.items.length, pal.ink);
  const line = layout.separator;
  g.fillRect(line.x, line.y, line.w, 1.5);
}

export function drawSheetHighlights(g, layout, pal, trace) {
  for (const block of layout.blocks) {
    const spans = block.name === 'y' ? trace.ySpans : trace.defSpans.get(block.name);
    if (!spans) continue;
    for (const span of spans) {
      const { start, end } = span.digits ?? span;
      const hit = block.targets.get(start + ':' + end);
      if (!hit) continue;
      g.fillStyle = pal.ink;
      g.fillRect(hit.x, hit.y, hit.w, hit.h);
      paint(g, layout.items, hit.first, hit.last, pal.inv);
    }
  }
}

export function drawSheetValues(g, layout, pal, values, active) {
  g.textAlign = 'right';
  g.textBaseline = 'alphabetic';
  for (const slot of layout.slots) {
    const v = values?.get(slot.name);
    const scientific = Math.abs(v) >= 10000 || (v !== 0 && Math.abs(v) < .0005);
    const text = !Number.isFinite(v) ? '—' : (scientific ? v.toExponential(2) : v.toFixed(3));
    const size = slot.size * .77;
    g.font = size + 'px ' + FACE;
    const selected = active?.has(slot.name);
    g.fillStyle = pal.ink;
    if (selected) {
      g.fillRect(slot.x, slot.y - size * .54, slot.w, size * 1.08);
      g.fillStyle = pal.inv;
    }
    const pad = size * .1;
    g.fillText(text.replace('-', '−'), slot.x + slot.w - pad, slot.y + .255 * size, slot.w - 2 * pad);
  }
}
