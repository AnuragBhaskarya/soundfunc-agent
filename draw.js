// Shared 2D graph & minimal MP4 frame renderer (2160x3840 virtual space) with Light/Dark monochrome themes.
import { audible, ymaxOf, yminOf, displaySpans, traceSignature } from './engine.js';
import { layoutSheet, drawSheet, drawSheetHighlights, drawSheetValues } from './formula-sheet.js';

export const W0 = 2160;
export const H0 = 3840;
export const X_ORIGIN = 1080;
export const X_SCALE = 101.25;
export const Y_TOP = 895;
export const Y_BOT = 2401;
export const CLIP_TOP = 896;
export const CLIP_BOT = 2444;
export const STEP = 0.0005;

export const THEMES = {
  light: {
    pageBg: '#ececec',
    surface: '#ffffff',
    surfaceAlt: '#e8e8e8',
    bg: '#ffffff',
    ink: '#000000',
    inv: '#ffffff',
    faint: '#c8c8c8',
    axis: '#363636',
    halo: '#cfcfcf',
    mark: '#bdbdbd',
    text: '#292929',
    soft: '#6b6b6b',
    wm: 'rgba(0,0,0,0.075)',
  },
  dark: {
    pageBg: '#0d0d0d',
    surface: '#111111',
    surfaceAlt: '#1b1b1b',
    bg: '#000000',
    ink: '#ffffff',
    inv: '#000000',
    faint: '#3d3d3d',
    axis: '#d4d4d4',
    halo: '#444444',
    mark: '#666666',
    text: '#f5f5f5',
    soft: '#a3a3a3',
    wm: 'rgba(255,255,255,0.08)',
  },
};

export const BG = THEMES.light.bg;
export const INK = THEMES.light.ink;
export const AXIS = THEMES.light.axis;
export const HALO = THEMES.light.halo;
export const MARK = THEMES.light.mark;
export const TEXT = THEMES.light.text;

const SANS = 'Arial, Helvetica, sans-serif';
const SERIF = '"Times New Roman", Times, serif';

export const WM_TEXT = '@soundfunc';
export const WM_SIZE = 100;
export const WM_SPEED = [90, 56];

export function paletteFor(dark) {
  return dark ? THEMES.dark : THEMES.light;
}

export function altThemeFor(pal) {
  return pal === THEMES.dark ? THEMES.light : THEMES.dark;
}

export const DROP_INVERT_THRESHOLD = 0.22;
export function isDropInverted(amp) {
  return amp >= DROP_INVERT_THRESHOLD;
}

/**
 * Tracks bass-drop polarity inversion across a video export:
 * - `'off'` / `false`: never invert
 * - `'flash'`: invert for a fixed duration (`flashSec`, default 120 ms) after each drop onset
 * - `'flip'`: flip black <-> white on every drop onset and hold until the next drop
 * - `'pulse'` / `true`: invert while drop intensity stays above threshold
 */
export function createDropInvertTracker(mode = 'off', flashSec = 0.12) {
  const m = mode === true ? 'pulse' : !mode || mode === 'off' ? 'off' : String(mode);
  let armed = true;
  let lastDropT = -1;
  let flashUntil = -1;
  let flipped = false;

  return (rawShake, t) => {
    if (m === 'off') return false;
    if (m === 'pulse') return isDropInverted(rawShake);

    if (!armed && rawShake < 0.15 && t - lastDropT >= 0.09) {
      armed = true;
    }
    if (armed && rawShake >= 0.25 && (lastDropT < 0 || t - lastDropT >= 0.09)) {
      lastDropT = t;
      flashUntil = t + flashSec;
      flipped = !flipped;
      armed = false;
    }
    return m === 'flip' ? flipped : t < flashUntil;
  };
}

/** Draws x and y axes, arrowheads, labels, and axis brand mark. */
export function axisX(domain) {
  return domain ? X_ORIGIN + X_SCALE * (-8 - 16 * domain[0] / (domain[1] - domain[0])) : X_ORIGIN;
}

export function drawAxes(g, ax, brandMark = 'soundfunc', pal = THEMES.light, domain = null) {
  const origin = axisX(domain);
  const hasZero = origin >= 260 && origin <= 1900;
  g.save();
  g.strokeStyle = pal.axis;
  g.fillStyle = pal.axis;
  g.lineWidth = 3;
  g.lineCap = 'butt';
  g.beginPath();
  g.moveTo(230, ax);
  g.lineTo(1950, ax);
  if (hasZero) {
    g.moveTo(origin, Y_BOT);
    g.lineTo(origin, 905);
  }
  g.stroke();

  g.beginPath();
  g.moveTo(1972, ax);
  g.lineTo(1946, ax - 10);
  g.lineTo(1946, ax + 10);
  g.closePath();
  if (hasZero) {
    g.moveTo(origin, 882);
    g.lineTo(origin - 10, 908);
    g.lineTo(origin + 10, 908);
    g.closePath();
  }
  g.fill();

  g.font = `italic 62px ${SERIF}`;
  g.textBaseline = 'alphabetic';
  g.textAlign = 'left';
  g.fillText('x', 1982, ax + 16);
  g.textAlign = 'center';
  if (hasZero) g.fillText('y', origin - 2, 878);

  if (brandMark) {
    g.textAlign = 'right';
    g.fillStyle = pal.mark;
    g.font = `bold 46px ${SANS}`;
    g.fillText(brandMark, 1930, ax - 24, 790);
  }
  g.restore();
}

function buildSinglePath(xs, ys, view, inkCols, stepTrace) {
  const [s, ax] = view;
  const ymax = ymaxOf(view);
  const ymin = yminOf(view);
  const n = xs.length;
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const fin = new Uint8Array(n);
  const yc = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const y = ys[i];
    fin[i] = audible(y, ymax, view[2]) && y >= ymin ? 1 : 0;
    const v = Number.isNaN(y) ? 0 : y;
    yc[i] = Math.min(1e4, Math.max(-1e4, v));
    px[i] = X_ORIGIN + xs[i] * X_SCALE;
    py[i] = Math.min(2e4, Math.max(-2e4, ax - yc[i] * s));
  }

  // Hold the last visible pitch until the next attack, then turn vertically.
  // Keep the underlying samples intact so rests still mute audio and markers.
  if (stepTrace) {
    const path = new Path2D();
    let prev = -1;
    for (let i = 0; i < n; i++) {
      if (!fin[i]) continue;
      if (prev < 0) path.moveTo(px[i], py[i]);
      else if (py[i] !== py[prev]) {
        path.lineTo(px[i], py[prev]);
        path.lineTo(px[i], py[i]);
      }
      if (prev < 0) inkCols.fill(1, Math.max(0, Math.floor(px[i]) - 8), Math.ceil(px[n-1]) + 7);
      prev = i;
    }
    if (prev >= 0) path.lineTo(px[n-1], py[prev]);
    return { p: path, heavy: false };
  }

  const mid = (ymin + ymax) / 2;
  const span = ymax - ymin;
  const brk = new Uint8Array(n);
  for (let i = 1; i < n; i++) {
    brk[i] =
      !fin[i] ||
      !fin[i - 1] ||
      (Math.abs(yc[i] - yc[i - 1]) > span && (yc[i] - mid) * (yc[i - 1] - mid) < 0)
        ? 1
        : 0;
  }

  const topLim = CLIP_TOP - 8;
  const botLim = CLIP_BOT + 8;
  for (let i = 0; i < n; i++) {
    if (!fin[i]) continue;
    const y0 = py[i];
    const crossesClip =
      i > 0 &&
      fin[i - 1] &&
      !brk[i] &&
      ((py[i - 1] < topLim && y0 >= topLim) ||
        (py[i - 1] > botLim && y0 <= botLim) ||
        (py[i - 1] <= botLim && y0 > botLim) ||
        (py[i - 1] >= topLim && y0 < topLim));
    if ((y0 >= topLim && y0 <= botLim) || crossesClip) {
      const c0 = Math.max(0, Math.floor(px[i]) - 8);
      const c1 = Math.min(W0 - 1, Math.ceil(px[i]) + 8);
      for (let c = c0; c <= c1; c++) inkCols[c] = 1;
    }
  }

  let turns = 0;
  let prev = NaN;
  let prevD = NaN;
  for (let i = 0; i < n; i++) {
    if (!fin[i]) continue;
    const yy = ax - yc[i] * s;
    if (!Number.isNaN(prev)) {
      const d = Math.sign(yy - prev);
      if (!Number.isNaN(prevD) && d !== prevD) turns++;
      prevD = d;
    }
    prev = yy;
  }

  const p = new Path2D();
  if (turns > 3000) {
    let i = 0;
    while (i < n) {
      while (i < n && !fin[i]) i++;
      if (i >= n) break;
      const top = [];
      const bot = [];
      let col = Math.floor(px[i]);
      let lo = py[i];
      let hi = py[i];
      let cx = px[i];
      let j = i + 1;
      for (; j < n && fin[j] && !brk[j]; j++) {
        const c = Math.floor(px[j]);
        if (c !== col) {
          top.push(cx, hi);
          bot.push(cx, lo);
          col = c;
          cx = px[j];
          lo = hi = py[j];
        } else {
          lo = Math.min(lo, py[j]);
          hi = Math.max(hi, py[j]);
        }
      }
      top.push(cx, hi);
      bot.push(cx, lo);
      p.moveTo(top[0], top[1]);
      for (let k = 2; k < top.length; k += 2) p.lineTo(top[k], top[k + 1]);
      for (let k = bot.length - 2; k >= 0; k -= 2) p.lineTo(bot[k], bot[k + 1]);
      p.closePath();
      i = j;
    }
    return { p, heavy: true };
  }

  let pen = false;
  for (let i = 0; i < n; i++) {
    if (!fin[i]) {
      pen = false;
      continue;
    }
    if (!pen || brk[i]) {
      p.moveTo(px[i], py[i]);
      pen = true;
    } else {
      p.lineTo(px[i], py[i]);
    }
  }
  return { p, heavy: false };
}

/** Builds a Path2D for the primary curve plus any secondary layers (`y2..y9`). */
export function curvePath(cur) {
  const { xs, ys, extraYs } = cur.curve;
  const [s, ax] = cur.view;
  if (cur._curveCache && cur._curveCache.curve === cur.curve && cur._curveCache.s === s && cur._curveCache.ax === ax) {
    return cur._curveCache.path;
  }

  const inkCols = new Uint8Array(W0);
  const rack = cur.tone?.rack;
  const main = buildSinglePath(xs, ys, cur.view, inkCols, rack?.[0]?.stepTrace);
  const extras = (extraYs || []).map((eys, i) => buildSinglePath(xs, eys, cur.view, inkCols, rack?.[i+1]?.stepTrace));
  const path = { p: main.p, heavy: main.heavy, inkCols, extras, even: !!cur.even };
  cur._curveCache = { curve: cur.curve, s, ax, path };
  return path;
}

export function strokeCurve(g, path, color, muted = null, spotlight = -1) {
  g.save();
  g.beginPath();
  g.rect(0, CLIP_TOP, W0, CLIP_BOT - CLIP_TOP);
  g.clip();
  g.strokeStyle = color;
  g.fillStyle = color;
  g.lineCap = 'round';
  g.lineJoin = 'round';
  if (path.extras && path.extras.length) {
    for (let i = 0; i < path.extras.length; i++) {
      const ex = path.extras[i];
      const lane = i + 1;
      g.save();
      // A shape drawn by two curves needs matching outlines.
      g.lineWidth = path.even ? 11 : spotlight === lane ? 9.5 : 7;
      g.globalAlpha = muted?.[lane] ? 0.16 : path.even || spotlight === lane ? 1 : 0.68;
      if (ex.heavy) {
        g.fill(ex.p);
        g.stroke(ex.p);
      } else {
        g.stroke(ex.p);
      }
      g.restore();
    }
  }
  g.save();
  g.lineWidth = spotlight === 0 ? 13 : 11;
  if (muted?.[0]) g.globalAlpha = 0.2;
  if (path.heavy) {
    g.fill(path.p);
    g.stroke(path.p);
  } else {
    g.stroke(path.p);
  }
  g.restore();
  g.restore();
}

export function dotPos(cur, xcur) {
  return dotPositions(cur, xcur).find(d => d.primary)?.pt ?? null;
}

// A rest must clear its own marker immediately, even if another layer is
// sounding. Use the very same evaluation that selected the highlighted math.
export function dotPositions(cur, xcur, trace = null) {
  if (trace && !trace.audible) return [];
  const { xs, ys, extraYs = [] } = cur.curve;
  const k = Math.min(xs.length - 1, Math.floor((xcur + 8) / STEP + 1e-9));
  const pitches = trace?.pitches ?? [ys[k], ...extraYs.map(layer => layer[k])];
  const list = [];
  for (const [i, y] of pitches.entries()) {
    if (!audible(y, ymaxOf(cur.view), cur.view[2]) || y < yminOf(cur.view) - .03) continue;
    list.push({ pt: [X_ORIGIN + xcur * X_SCALE, cur.view[1] - y * cur.view[0]], primary: i === 0 });
  }
  return list;
}

export function drawHalo(g, dp, pal = THEMES.light, radius = 48) {
  g.fillStyle = pal.halo;
  g.beginPath();
  g.arc(dp[0], dp[1], radius, 0, 2 * Math.PI);
  g.fill();
}

export function drawDot(g, dp, pal = THEMES.light, radius = 18) {
  g.fillStyle = pal.ink;
  g.beginPath();
  g.arc(dp[0], dp[1], radius, 0, 2 * Math.PI);
  g.fill();
}

// ---------------------------------------------------------------- Live oscilloscope watermark

export function makeWatermark(rand = Math.random, text = WM_TEXT, measureContext) {
  const g = measureContext ?? (
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(8, 8)
      : document.createElement('canvas')
  ).getContext('2d');
  g.font = `bold ${WM_SIZE}px ${SANS}`;
  const gap = WM_SIZE * 0.35;
  const iconW = WM_SIZE * 0.9;
  const unit = Math.ceil(iconW + gap + g.measureText(text).width + WM_SIZE * 0.8);
  return {
    text,
    angle: ((26 + rand() * 8) * Math.PI) / 180,
    cx: (rand() - 0.5) * 600,
    cy: (rand() - 0.5) * 600,
    shift: rand() * unit,
    unit,
    gap,
    rowGap: Math.floor(WM_SIZE * 1.9),
  };
}

export function instagramIcon(g, x, base, size) {
  const y = base - size * .86;
  const border = size * .095;
  for (const inset of [0, border]) {
    const w = size - inset * 2;
    g.roundRect(x + inset, y + inset, w, w, size * .28 - inset);
  }
  for (const [cx, cy, radius] of [[.5,.5,.26],[.5,.5,.165],[.775,.225,.064]]) {
    const px = x + cx * size, py = y + cy * size, r = radius * size;
    g.moveTo(px + r, py);
    g.arc(px, py, r, 0, 2 * Math.PI);
  }
  return size;
}

export function drawWatermark(g, W, t, cx, cy, w, h, pal = THEMES.light) {
  const a = W.angle;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  const dx = -t * WM_SPEED[0];
  const dy = -t * WM_SPEED[1];
  const ux = cos * dx - sin * dy;
  const uy = sin * dx + cos * dy;
  const bb = uy / W.rowGap;
  const aa = (ux + (bb * W.unit) / 2) / W.unit;
  const af = aa - Math.floor(aa);
  const bf = bb - Math.floor(bb);
  const ox = af * W.unit - (bf * W.unit) / 2;
  const oy = bf * W.rowGap;

  g.save();
  g.translate(cx + W.cx, cy + W.cy);
  g.rotate(-a);
  g.translate(ox - W.shift, oy);
  // Cache a pair of staggered rows. Only the pattern offset changes per frame.
  if (!W.pattern || W.color !== pal.wm) {
    const tile = document.createElement('canvas');
    tile.width = W.unit;
    tile.height = 2 * W.rowGap;
    const pen = tile.getContext('2d');
    pen.fillStyle = pal.wm;
    pen.font = `bold ${WM_SIZE}px ${SANS}`;
    const icons = new Path2D();
    for (const [x,y] of [[0,0],[-W.unit/2,W.rowGap],[W.unit/2,W.rowGap]]) {
      const base = y + WM_SIZE * 1.25;
      const iw = instagramIcon(icons, x, base, WM_SIZE * 0.9);
      pen.fillText(W.text, x + iw + W.gap, base);
    }
    pen.fill(icons, 'evenodd');
    W.pattern = g.createPattern(tile, 'repeat');
    W.color = pal.wm;
  }
  g.fillStyle = W.pattern;
  const radius = Math.hypot(w, h) / 2 + 2 * W.unit + 500;
  g.fillRect(-radius, -radius, 2 * radius, 2 * radius);
  g.restore();
  return { t, dx, dy, ox, oy };
}

// ---------------------------------------------------------------- Minimal Classic Video Layout (2160x3840)

function wrapIndexed(g, text, maxw) {
  const lines = [];
  // Preserve original indices, even when a packed expression has no spaces.
  let start = 0;
  while (start < text.length) {
    let lo = start + 1;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (g.measureText(text.slice(start, mid)).width <= maxw) lo = mid;
      else hi = mid - 1;
    }
    const space = lo < text.length ? text.lastIndexOf(' ', lo) : -1;
    const end = space > start ? space : lo;
    lines.push({ start, end, text: text.slice(start, end) });
    start = end;
    while (text[start] === ' ') start++;
  }
  return lines;
}

export function layoutFormula(g, display, defs, maxw = 1640, maxh = 1120) {
  const paras = [['y', display], ...defs];
  const measureAt = (sz) => {
    g.font = `${sz}px ${SERIF}`;
    const blks = paras.map(([n, e]) => ({
      name: n,
      baseName: n.replace(/\([^)]*\)$/, ''),
      rhsOffset: n.length + 3,
      lines: wrapIndexed(g, `${n} = ${e}`, maxw),
    }));
    const nlines = blks.reduce((a, b) => a + b.lines.length, 0) + 0.5 * (blks.length - 1);
    return { size: sz, blocks: blks, fits: nlines * sz * 1.2 <= maxh };
  };

  let low = 6;
  let high = 52;
  while (low < high) {
    const mid = Math.ceil((high + low) / 2);
    if (measureAt(mid).fits) low = mid;
    else high = mid - 1;
  }
  const res = measureAt(low);

  // Precompute line coordinates, name widths, and tight virtual bounding box once
  const { size, blocks } = res;
  const lh = size * 1.2;
  let yb = 2462 + size * 0.9;
  let minX = X_ORIGIN - 20;
  let maxX = X_ORIGIN + 20;
  const minY = Math.min(2454, Math.floor(yb - size * 1.05));

  g.font = `italic ${size}px ${SERIF}`;
  const italicWidths = new Map();
  for (const blk of blocks) {
    if (!italicWidths.has(blk.name)) {
      italicWidths.set(blk.name, g.measureText(blk.name).width);
    }
    blk.nameWidth = italicWidths.get(blk.name);
  }

  g.font = `${size}px ${SERIF}`;
  for (const blk of blocks) {
    blk.spanXCache = new Map();
    for (let k = 0; k < blk.lines.length; k++) {
      const ln = blk.lines[k];
      const w = g.measureText(ln.text).width;
      const x0 = X_ORIGIN - w / 2;
      ln.w = w;
      ln.x0 = x0;
      ln.yb = yb;
      ln.isFirst = k === 0 && ln.start === 0;
      if (x0 < minX) minX = x0;
      if (x0 + w > maxX) maxX = x0 + w;
      yb += lh;
    }
    yb += lh * 0.5;
  }
  const maxY = Math.ceil(yb - lh * 0.5 + size * 0.45 + 16);
  return {
    size,
    blocks,
    bounds: {
      x: Math.max(0, Math.floor(minX - 24)),
      y: Math.max(2452, minY),
      w: Math.min(W0, Math.ceil(maxX + 24)) - Math.max(0, Math.floor(minX - 24)),
      h: Math.min(H0, maxY) - Math.max(2452, minY),
    },
  };
}

function measureLineX(g, lineText, isFirstLine, nameLen, charIdx, size, nameWidth = null) {
  if (charIdx <= 0) return 0;
  if (isFirstLine && lineText.slice(0, nameLen + 3).endsWith(' = ')) {
    const lhs = lineText.slice(0, nameLen);
    if (charIdx <= nameLen) {
      g.font = `italic ${size}px ${SERIF}`;
      return g.measureText(lineText.slice(0, charIdx)).width;
    }
    let nw = nameWidth;
    if (nw === null) {
      g.font = `italic ${size}px ${SERIF}`;
      nw = g.measureText(lhs).width;
    }
    g.font = `${size}px ${SERIF}`;
    return nw + g.measureText(lineText.slice(nameLen, charIdx)).width;
  }
  g.font = `${size}px ${SERIF}`;
  return g.measureText(lineText.slice(0, charIdx)).width;
}

export function drawFormula(g, { size, blocks }, pal = THEMES.light, trace = null) {
  g.save();
  g.textBaseline = 'alphabetic';
  g.textAlign = 'left';
  const lh = size * 1.2;
  let yb = 2462 + size * 0.9;

  blocks.forEach((blk, idx) => {
    let rawSpans = null;
    if (trace && trace.audible) {
      rawSpans = idx === 0 ? trace.ySpans : displaySpans(trace.defSpans.get(blk.baseName)) || null;
    }
    const spans = rawSpans && rawSpans.length
      ? rawSpans.map((sp) => ({ start: sp.start + blk.rhsOffset, end: sp.end + blk.rhsOffset }))
      : null;

    blk.lines.forEach((ln, k) => {
      g.font = `${size}px ${SERIF}`;
      const x0 = ln.x0 !== undefined ? ln.x0 : X_ORIGIN - g.measureText(ln.text).width / 2;
      const lineYb = ln.yb !== undefined ? ln.yb : yb;
      const isFirst = ln.isFirst !== undefined ? ln.isFirst : k === 0 && ln.start === 0;

      g.fillStyle = pal.text;
      if (isFirst && ln.text.slice(0, blk.name.length + 3) === `${blk.name} = `) {
        const rest = ln.text.slice(blk.name.length);
        g.font = `italic ${size}px ${SERIF}`;
        g.fillText(blk.name, x0, lineYb);
        const nw = blk.nameWidth !== undefined ? blk.nameWidth : g.measureText(blk.name).width;
        g.font = `${size}px ${SERIF}`;
        g.fillText(rest, x0 + nw, lineYb);
      } else {
        g.fillText(ln.text, x0, lineYb);
      }

      if (spans) {
        for (const sp of spans) {
          const a = Math.max(sp.start, ln.start);
          const b = Math.min(sp.end, ln.end);
          if (b <= a) continue;
          const u0 = a - ln.start;
          const u1 = b - ln.start;
          const px0 = measureLineX(g, ln.text, isFirst, blk.name.length, u0, size, blk.nameWidth);
          const px1 = measureLineX(g, ln.text, isFirst, blk.name.length, u1, size, blk.nameWidth);
          g.fillStyle = pal.ink;
          g.fillRect(x0 + px0 - 1, lineYb - size * 0.88, px1 - px0 + 2, size * 1.18);
          g.fillStyle = pal.inv;
          g.font = `${size}px ${SERIF}`;
          g.fillText(ln.text.slice(u0, u1), x0 + px0, lineYb);
        }
      }
      yb += lh;
    });
    yb += lh * 0.5;
  });
  g.restore();
}

function drawFormulaHighlightsOnly(g, { size, blocks }, pal, trace) {
  g.save();
  g.textBaseline = 'alphabetic';
  g.textAlign = 'left';
  for (let idx = 0; idx < blocks.length; idx++) {
    const blk = blocks[idx];
    const rawSpans = idx === 0 ? trace.ySpans : displaySpans(trace.defSpans.get(blk.baseName)) || null;
    if (!rawSpans || !rawSpans.length) continue;

    for (let s = 0; s < rawSpans.length; s++) {
      const spStart = rawSpans[s].start + blk.rhsOffset;
      const spEnd = rawSpans[s].end + blk.rhsOffset;
      for (let k = 0; k < blk.lines.length; k++) {
        const ln = blk.lines[k];
        const a = Math.max(spStart, ln.start);
        const b = Math.min(spEnd, ln.end);
        if (b <= a) continue;
        const u0 = a - ln.start;
        const u1 = b - ln.start;
        const cacheKey = `${k}:${u0}:${u1}`;
        let cached = blk.spanXCache.get(cacheKey);
        if (!cached) {
          const px0 = measureLineX(g, ln.text, ln.isFirst, blk.name.length, u0, size, blk.nameWidth);
          const px1 = measureLineX(g, ln.text, ln.isFirst, blk.name.length, u1, size, blk.nameWidth);
          cached = { px0, px1, slice: ln.text.slice(u0, u1) };
          blk.spanXCache.set(cacheKey, cached);
        }
        g.fillStyle = pal.ink;
        g.fillRect(ln.x0 + cached.px0 - 1, ln.yb - size * 0.88, cached.px1 - cached.px0 + 2, size * 1.18);
        g.fillStyle = pal.inv;
        g.font = `${size}px ${SERIF}`;
        g.fillText(cached.slice, ln.x0 + cached.px0, ln.yb);
      }
    }
  }
  g.restore();
}

export function drawHeader(g, part, hook, pal = THEMES.light) {
  g.save();
  g.textBaseline = 'alphabetic';
  g.textAlign = 'center';
  g.fillStyle = pal.ink;
  if (hook && hook.length) {
    const hasSub = hook.length > 1;
    g.font = `bold ${hasSub ? 110 : 112}px ${SANS}`;
    g.fillText(hook[0], X_ORIGIN, hasSub ? 440 : 495, W0 - 200);
    if (hasSub) {
      g.fillStyle = pal.soft;
      g.font = `56px ${SANS}`;
      g.fillText(hook[1], X_ORIGIN, 530);
    }
  }
  if (part?.box) {
    const { width, height, y, font } = labelBox(g, part.box);
    g.fillStyle = pal.ink;
    g.beginPath();
    g.roundRect(X_ORIGIN - width / 2, y, width, height, 22);
    g.fill();
    g.fillStyle = pal.bg;
    g.font = font;
    g.fillText(part.box, X_ORIGIN, y + 86, width - 60);
  } else if (part) {
    g.fillStyle = pal.soft;
    g.font = `bold 52px ${SANS}`;
    g.fillText(part, X_ORIGIN, 710);
  }
  g.restore();
}

// Names the playing instrument where the BPM normally sits.
function labelBox(g, text) {
  const font = `bold 76px ${SANS}`;
  g.font = font;
  return { font, y: 612, height: 118, width: Math.min(W0 - 240, g.measureText(text).width + 96) };
}

export const FPS = 60;
export const VW = 1080;
export const VH = 1920;
export const HOOK = ['math functions you can hear'];

export function xAt(t, passDur) {
  const cycles = t / passDur;
  const phase = cycles - Math.floor(cycles);
  // Correct floating-point drift on exact loop and sixteenth boundaries.
  const tick = Math.round(phase * 64);
  return -8 + 16 * (Math.abs(phase * 64 - tick) < 1e-10 ? (tick % 64) / 64 : phase);
}

/** Samples the 120 Hz bass-drop shake intensity at elapsed loop time `t`. */
export function shakeAt(loop, t, passDur) {
  if (!loop || !loop.shake || !loop.shake.length || !passDur) return 0;
  const wrapped = ((t % passDur) + passDur) % passDur;
  const idx = Math.min(loop.shake.length - 1, Math.floor((wrapped / passDur) * loop.shake.length));
  return loop.shake[idx] || 0;
}

// Short travel at 21–25 Hz. Keep the envelope from the audio analysis,
// including the exact zero between kicks. Coordinates are in the 2160 grid.
export function shakeOffset(amp, t) {
  if (!amp || amp < .01) return { dx: 0, dy: 0, zoom: 1 };
  const e = Math.min(1, amp) ** .86;
  return {
    dx: e * (7 * Math.sin(t * 144) + 3 * Math.cos(t * 158)),
    dy: e * (5 + 9 * Math.cos(t * 132)),
    zoom: 1 + e * .013,
  };
}

// Small rigid translation for the whole live instrument, in CSS pixels.
// Never scale text, and avoid restarting CSS animations on consecutive hits.
export function panelOffset(shake) {
  return { x: shake.dx * .14, y: shake.dy * .12 };
}

export function shakeTextOffset(amp, t) {
  const sh = shakeOffset(amp, t);
  return { dx: sh.dx * .2, dy: sh.dy * .2, zoom: 1 + (sh.zoom - 1) * .2 };
}

function pxBox(vx, vy, wv, hv, scale, maxW, maxH) {
  const dx = Math.max(0, Math.floor(vx * scale));
  const dy = Math.max(0, Math.floor(vy * scale));
  const x2 = Math.min(maxW, Math.ceil((vx + wv) * scale));
  const y2 = Math.min(maxH, Math.ceil((vy + hv) * scale));
  return { dx, dy, dw: Math.max(1, x2 - dx), dh: Math.max(1, y2 - dy) };
}

function hasInkBetween(inkCols, cut0, cut1) {
  if (!inkCols) return true;
  const c0 = Math.max(0, Math.floor(cut0) - 8);
  const c1 = Math.min(inkCols.length - 1, Math.ceil(cut1) + 8);
  for (let c = c0; c <= c1; c++) {
    if (inkCols[c]) return true;
  }
  return false;
}

function blitIntersect(g, srcCv, sb, x0, y0, x1, y1) {
  const ix0 = Math.max(sb.dx, x0);
  const iy0 = Math.max(sb.dy, y0);
  const ix1 = Math.min(sb.dx + sb.dw, x1);
  const iy1 = Math.min(sb.dy + sb.dh, y1);
  const iw = ix1 - ix0;
  const ih = iy1 - iy0;
  if (iw > 0 && ih > 0) {
    g.drawImage(srcCv, ix0 - sb.dx, iy0 - sb.dy, iw, ih, ix0, iy0, iw, ih);
  }
}

function getFormulaCanvas(L, pal, trace, sig) {
  if (sig === 'SILENT' || !trace || !trace.audible) return L.fBase;
  const hit = L.fCache.get(sig);
  if (hit) return hit;

  const { fBox } = L;
  const cv = L.mk(fBox.dw, fBox.dh);
  const fg = L.ctxOpts ? cv.getContext('2d', L.ctxOpts) : cv.getContext('2d');
  fg.drawImage(L.fBase, 0, 0);
  fg.setTransform(L.scale, 0, 0, L.scale, -fBox.dx, -fBox.dy);
  if (L.fLayout.sheet) drawSheetHighlights(fg, L.fLayout, pal, trace);
  else drawFormulaHighlightsOnly(fg, L.fLayout, pal, trace);
  // Bound the backing stores as resolution grows. An inverted theme
  // owns its own independent cache.
  const limit = Math.max(2, Math.min(24, Math.floor(12 * 1024 * 1024 / (4 * fBox.dw * fBox.dh))));
  if (L.fCache.size >= limit) {
    for (const k of L.fCache.keys()) {
      if (k !== 'SILENT') {
        const old = L.fCache.get(k);
        old.width = old.height = 0;
        L.fCache.delete(k);
        break;
      }
    }
  }
  L.fCache.set(sig, cv);
  return cv;
}

export function makeLayers(cur, mk, opts = {}) {
  const pal = opts.pal || THEMES.light;
  const vw = opts.vw || VW;
  const vh = opts.vh || VH;
  const scale = vw / W0;
  const ctxOpts = opts.ctxOpts || null;
  const ctx2d = (c) => (ctxOpts ? c.getContext('2d', ctxOpts) : c.getContext('2d'));

  const bpm = `${Math.round((15 * (cur.bars ?? 4) / cur.unit) * 100) / 100} BPM`;
  const part = opts.part !== undefined ? opts.part : bpm;
  const hook = opts.hook !== undefined ? opts.hook : HOOK;

  // Tight-cropped axes (also acts as scratch measurement context)
  const ax = cur.view[1];
  const axY0 = Math.min(804, Math.floor(ax) - 76);
  const axY1 = Math.max(2456, Math.ceil(ax) + 44);
  const axesFaintBox = pxBox(205, axY0, 1855, axY1 - axY0, scale, vw, vh);
  const axesFaint = mk(axesFaintBox.dw, axesFaintBox.dh);
  const ag = ctx2d(axesFaint);
  ag.setTransform(scale, 0, 0, scale, -axesFaintBox.dx, -axesFaintBox.dy);
  drawAxes(ag, ax, opts.brandMark !== undefined ? opts.brandMark : 'soundfunc', pal, cur.domain);

  const path = curvePath(cur);

  // Measure header text on `ag` so `header` is tight-cropped to just the wordmark & BPM
  let maxHalfW = 120;
  if (hook && hook.length) {
    ag.font = `bold ${hook.length > 1 ? 110 : 112}px ${SANS}`;
    maxHalfW = Math.max(maxHalfW, ag.measureText(hook[0]).width / 2);
    if (hook.length > 1) {
      ag.font = `56px ${SANS}`;
      maxHalfW = Math.max(maxHalfW, ag.measureText(hook[1]).width / 2);
    }
  }
  if (part?.box) maxHalfW = Math.max(maxHalfW, labelBox(ag, part.box).width / 2);
  else if (part) {
    ag.font = `bold 52px ${SANS}`;
    maxHalfW = Math.max(maxHalfW, ag.measureText(part).width / 2);
  }
  const hx0 = Math.max(0, Math.floor(X_ORIGIN - maxHalfW - 60));
  const hx1 = Math.min(W0, Math.ceil(X_ORIGIN + maxHalfW + 60));
  const headerBox = pxBox(hx0, 310, hx1 - hx0, 450, scale, vw, vh);
  const header = mk(headerBox.dw, headerBox.dh);
  const hg = ctx2d(header);
  hg.setTransform(scale, 0, 0, scale, -headerBox.dx, -headerBox.dy);
  drawHeader(hg, part, hook, pal);

  // Tight-cropped played ink curve (blitted horizontally via 9-arg drawImage without clip())
  const inkBox = pxBox(256, 884, 1648, 1572, scale, vw, vh);
  const ink = mk(inkBox.dw, inkBox.dh);
  const ig = ctx2d(ink);
  ig.setTransform(scale, 0, 0, scale, -inkBox.dx, -inkBox.dy);
  strokeCurve(ig, path, pal.ink);

  // Pre-rendered tight base formula bitmap + per-signature highlight sprite cache
  let fLayout;
  try {
    const layout = opts.formulaStyle === 'beautified' ? layoutSheet : layoutFormula;
    fLayout = layout(ag, cur.display, cur.defs);
  } catch (err) {
    // A legacy display string may not be a parseable program.
    console.warn('Using plain formula layout', err);
    fLayout = layoutFormula(ag, cur.display, cur.defs);
  }
  const fb = fLayout.bounds;
  const fBox = pxBox(fb.x, fb.y, fb.w, fb.h, scale, vw, vh);
  const fBase = mk(fBox.dw, fBox.dh);
  const fg = ctx2d(fBase);
  fg.setTransform(scale, 0, 0, scale, -fBox.dx, -fBox.dy);
  if (fLayout.sheet) drawSheet(fg, fLayout, pal);
  else drawFormula(fg, fLayout, pal, null);

  return {
    mk,
    ctxOpts,
    header,
    headerBox,
    axesFaint,
    axesFaintBox,
    ink,
    inkBox,
    inkCols: path.inkCols,
    fBase,
    fBox,
    fCache: new Map([['SILENT', fBase]]),
    fLayout,
    scale,
    vw,
    vh,
  };
}

export function frameBackground(g, pal = THEMES.light, vw = VW, vh = VH) {
  const scale = vw / W0;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = pal.bg;
  g.fillRect(0, 0, vw, vh);
  g.setTransform(scale, 0, 0, scale, 0, 0);
}

export function frameContent(
  g,
  L,
  cur,
  xcur,
  pal = THEMES.light,
  sh = { dx: 0, dy: 0, zoom: 1 },
  trace = null,
  shText = { dx: 0, dy: 0, zoom: 1 },
  state = null
) {
  const scale = L.scale || VW / W0;
  const vw = L.vw || VW;
  const vh = L.vh || VH;
  const dps = dotPositions(cur, xcur, trace);
  const sig = traceSignature(trace);
  // Only hold the last readouts through a rest. Highlights and dots are
  // always from this exact frame, including when a voice cuts out.
  const values = trace?.values ?? (state && xcur >= state.xcur ? state.values : null);
  if (state) state.values = values;
  function blitFormula(cv) {
    g.drawImage(cv, fb.dx, fb.dy);
    if (!L.fLayout.sheet) return;
    g.save();
    g.scale(scale, scale);
    drawSheetValues(g, L.fLayout, pal, values, trace?.active);
    g.restore();
  }
  const hasAnyDot = dps.length > 0;
  const cut = X_ORIGIN + xcur * X_SCALE;
  const ib = L.inkBox;
  const ab = L.axesFaintBox;
  const hb = L.headerBox;
  const fb = L.fBox;
  const cutPx = Math.min(ib.dx + ib.dw, Math.max(ib.dx, Math.round(cut * scale)));
  const isShake = !!(sh.dx || sh.dy || sh.zoom !== 1 || shText.dx || shText.dy || shText.zoom !== 1);

  // Fast incremental dirty-rect update when frame is unshaken & advancing along the same pass
  if (state && state.ready && !state.hadShake && !isShake && state.pal === pal && xcur >= state.xcur) {
    const prevDps = state.dps || (state.dp ? [{ pt: state.dp, primary: true }] : []);
    const newInk = cutPx > state.cutPx && hasInkBetween(L.inkCols, state.cut, cut);
    const sigChanged = sig !== state.sig || !!(trace?.values && L.fLayout.sheet);
    if (!hasAnyDot && !prevDps.length && !newInk && !sigChanged) {
      state.xcur = xcur;
      state.cut = cut;
      state.cutPx = cutPx;
      return false;
    }

    let bx0 = vw;
    let by0 = vh;
    let bx1 = 0;
    let by1 = 0;
    const expandList = (list) => {
      for (let i = 0; i < list.length; i++) {
        const d = list[i].pt;
        const pad = list[i].primary ? 52 : 38;
        bx0 = Math.min(bx0, Math.max(0, Math.floor((d[0] - pad) * scale)));
        by0 = Math.min(by0, Math.max(0, Math.floor((d[1] - pad) * scale)));
        bx1 = Math.max(bx1, Math.min(vw, Math.ceil((d[0] + pad) * scale)));
        by1 = Math.max(by1, Math.min(vh, Math.ceil((d[1] + pad) * scale)));
      }
    };
    expandList(prevDps);
    expandList(dps);
    const hasDirty = bx1 > bx0 && by1 > by0;
    const fOverlap = hasDirty && by1 > fb.dy && bx1 > fb.dx && bx0 < fb.dx + fb.dw;

    g.setTransform(1, 0, 0, 1, 0, 0);
    if (sigChanged) {
      g.fillStyle = pal.bg;
      g.fillRect(fb.dx, fb.dy, fb.dw, fb.dh);
    }
    if (hasDirty) {
      g.fillStyle = pal.bg;
      g.fillRect(bx0, by0, bx1 - bx0, by1 - by0);
      blitIntersect(g, L.axesFaint, ab, bx0, by0, bx1, by1);
    }

    if (hasAnyDot) {
      g.setTransform(scale, 0, 0, scale, 0, 0);
      for (let i = dps.length - 1; i >= 0; i--) {
        drawHalo(g, dps[i].pt, pal, dps[i].primary ? 48 : 32);
      }
      g.setTransform(1, 0, 0, 1, 0, 0);
    }

    if (hasDirty && cutPx > ib.dx) {
      blitIntersect(g, L.ink, ib, bx0, by0, Math.min(bx1, cutPx), by1);
    }
    const rx0 = Math.max(ib.dx, state.cutPx);
    if (cutPx > rx0 && newInk) {
      if (!hasDirty) {
        blitIntersect(g, L.ink, ib, rx0, ib.dy, cutPx, ib.dy + ib.dh);
      } else {
        if (bx0 > rx0) blitIntersect(g, L.ink, ib, rx0, ib.dy, Math.min(cutPx, bx0), ib.dy + ib.dh);
        if (cutPx > bx1) blitIntersect(g, L.ink, ib, Math.max(rx0, bx1), ib.dy, cutPx, ib.dy + ib.dh);
        const mx0 = Math.max(rx0, bx0);
        const mx1 = Math.min(cutPx, bx1);
        if (mx1 > mx0) {
          if (by0 > ib.dy) blitIntersect(g, L.ink, ib, mx0, ib.dy, mx1, by0);
          if (ib.dy + ib.dh > by1) blitIntersect(g, L.ink, ib, mx0, by1, mx1, ib.dy + ib.dh);
        }
      }
    }

    if (hasAnyDot) {
      g.setTransform(scale, 0, 0, scale, 0, 0);
      for (let i = dps.length - 1; i >= 0; i--) {
        drawDot(g, dps[i].pt, pal, dps[i].primary ? 18 : 11);
      }
      g.setTransform(1, 0, 0, 1, 0, 0);
    }

    if (sigChanged) {
      blitFormula(getFormulaCanvas(L, pal, trace, sig));
    } else if (fOverlap) {
      blitIntersect(g, getFormulaCanvas(L, pal, trace, sig), fb, bx0, by0, bx1, by1);
    }

    state.xcur = xcur;
    state.cut = cut;
    state.cutPx = cutPx;
    state.dps = dps;
    state.dp = dps.length ? dps[0].pt : null;
    state.sig = sig;
    return true;
  }

  // Full redraw path (tight-cropped layers + zero-clip ink slice + cached formula sprite)
  const fCv = getFormulaCanvas(L, pal, trace, sig);

  // 1. Steady minimal header
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in g) g.imageSmoothingQuality = 'high';
  g.drawImage(L.header, hb.dx, hb.dy);

  // 2. Graph with short bass twitch + zoom
  const cx = vw / 2;
  const cy = vh / 2;
  g.save();
  g.setTransform(1, 0, 0, 1, 0, 0);
  if (sh.dx || sh.dy || sh.zoom !== 1) {
    g.translate(cx + sh.dx * scale, cy + sh.dy * scale);
    g.scale(sh.zoom, sh.zoom);
    g.translate(-cx, -cy);
  }
  g.drawImage(L.axesFaint, ab.dx, ab.dy);

  // Halos -> horizontal ink slice -> dots in matching shaken coordinates
  const sw = cutPx - ib.dx;
  if (hasAnyDot) {
    g.save();
    g.setTransform(scale, 0, 0, scale, 0, 0);
    if (sh.dx || sh.dy || sh.zoom !== 1) {
      g.translate(W0 / 2 + sh.dx, H0 / 2 + sh.dy);
      g.scale(sh.zoom, sh.zoom);
      g.translate(-W0 / 2, -H0 / 2);
    }
    for (let i = dps.length - 1; i >= 0; i--) {
      drawHalo(g, dps[i].pt, pal, dps[i].primary ? 48 : 32);
    }
    g.restore();
  }
  if (sw > 0) {
    g.drawImage(L.ink, 0, 0, sw, ib.dh, ib.dx, ib.dy, sw, ib.dh);
  }
  if (hasAnyDot) {
    g.save();
    g.setTransform(scale, 0, 0, scale, 0, 0);
    if (sh.dx || sh.dy || sh.zoom !== 1) {
      g.translate(W0 / 2 + sh.dx, H0 / 2 + sh.dy);
      g.scale(sh.zoom, sh.zoom);
      g.translate(-W0 / 2, -H0 / 2);
    }
    for (let i = dps.length - 1; i >= 0; i--) {
      drawDot(g, dps[i].pt, pal, dps[i].primary ? 18 : 11);
    }
    g.restore();
  }
  g.restore();

  // 3. Formula text with its own distinct, subtler shake
  g.save();
  g.setTransform(1, 0, 0, 1, 0, 0);
  if (shText.dx || shText.dy || shText.zoom !== 1) {
    const fcy = 2780 * scale;
    g.translate(cx + shText.dx * scale, fcy + shText.dy * scale);
    g.scale(shText.zoom, shText.zoom);
    g.translate(-cx, -fcy);
  }
  blitFormula(fCv);
  g.restore();

  if (state) {
    state.ready = true;
    state.hadShake = isShake;
    state.pal = pal;
    state.xcur = xcur;
    state.cut = cut;
    state.cutPx = cutPx;
    state.dps = dps;
    state.dp = dps.length ? dps[0].pt : null;
    state.sig = sig;
  }
  return true;
}
