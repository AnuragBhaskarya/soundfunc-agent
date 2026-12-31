// Precision graph coordinate mapping, note-segment indexing, hit-testing, and AI reference pinning.
import { STEP, SUB_Y, audible, freqOf, ymaxOf } from './engine.js';
import { splitProgram } from './program.js';
import { carrier } from './rack.js';
import { CLIP_BOT, CLIP_TOP, X_ORIGIN, X_SCALE } from './draw.js';

export const CX0 = 120;
export const CY0 = 620;
export const CW = 1940;
export const CH = 2030;

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const SAMPLE_PER_X = Math.round(1 / STEP);
const LAYER_NAME_RE = /^y[2-9]$/;

export const LANE_COLORS = {
  light: ['#673fbb', '#007658', '#974007', '#005cc5', '#b31d28', '#5a32a3', '#1b7f37', '#9a6700', '#444d56'],
  dark: ['#c6afff', '#65ebbd', '#ffc496', '#79b8ff', '#fdaeb7', '#d2a8ff', '#85e89d', '#ffea7f', '#b3b3b3'],
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const roundTo = (v, d = 2) => Number(v.toFixed(d));

export function laneColor(idx, dark = false) {
  const bank = dark ? LANE_COLORS.dark : LANE_COLORS.light;
  return bank[idx % bank.length];
}

export function midiToNoteName(midi) {
  const m = Math.round(midi);
  const name = NOTE_NAMES[((m % 12) + 12) % 12];
  const oct = Math.floor(m / 12) - 1;
  return `${name}${oct}`;
}

export function hzToNoteDetail(hz) {
  if (!(hz > 0) || !Number.isFinite(hz)) return null;
  const midi = 69 + 12 * Math.log2(hz / 440);
  const nearest = Math.round(midi);
  const cents = Math.round((midi - nearest) * 100);
  const note = midiToNoteName(nearest);
  const label = Math.abs(cents) >= 3 ? `${note}${cents > 0 ? '+' : ''}${cents}c` : note;
  return { midi, nearest, cents, note, label, hz };
}

export function screenNormToVirtual(nx, ny) {
  return [CX0 + nx * CW, CY0 + ny * CH];
}

export function virtualToGraph(vx, vy, view) {
  const [s, ax] = view;
  return [(vx - X_ORIGIN) / X_SCALE, (ax - vy) / s];
}

export function graphToVirtual(x, y, view) {
  const [s, ax] = view;
  return [X_ORIGIN + x * X_SCALE, ax - y * s];
}

export function xToBeat(x, bars) {
  return ((x + 8) * bars) / 4;
}

export function beatToX(beat, bars) {
  return -8 + (4 * beat) / bars;
}

export function formatBarBeat(beat) {
  const b = Math.max(0, beat);
  const bar = 1 + Math.floor(b / 4 + 1e-9);
  const inBar = 1 + (b - (bar - 1) * 4);
  return `${bar}:${inBar.toFixed(2)}`;
}

export function extractExtraVarNames(src, defs) {
  try {
    if (src) {
      return splitProgram(src)
        .defs.map(([name]) => name)
        .filter((name) => LAYER_NAME_RE.test(name))
        .sort();
    }
  } catch {}
  return (defs || [])
    .map(([name]) => name)
    .filter((name) => LAYER_NAME_RE.test(name))
    .sort();
}

export function describeLanes(cur, performancePart = null) {
  const extraCount = cur?.curve?.extraYs?.length || 0;
  const total = 1 + extraCount;
  const extraNames = extractExtraVarNames(cur?.src, cur?.defs);
  const rack = cur?.tone?.rack || null;
  const perfTracks = performancePart?.score?.tracks || null;

  return Array.from({ length: total }, (_, idx) => {
    const varName = idx === 0 ? 'y' : (extraNames[idx - 1] || `y${idx + 1}`);
    const rackCh = rack?.[idx] || null;
    const perfTrack = perfTracks?.[idx] || null;
    const id = perfTrack?.id || rackCh?.id || null;
    const instrument = perfTrack?.instrument || rackCh?.instrument || null;
    const directHz = !!rackCh?.directHz;
    const ratio = directHz ? 1 : (instrument ? carrier(instrument) : 1);
    const floor = directHz ? SUB_Y : cur?.view?.[2];
    const role = id || instrument || varName;
    return {
      index: idx,
      varName,
      id,
      instrument,
      role,
      ratio,
      floor,
      directHz,
      stepTrace: !!rackCh?.stepTrace,
      graphSweep: !!rackCh?.graphSweep,
      retrigger: rackCh?.retrigger || null,
    };
  });
}

function laneArray(cur, idx) {
  return idx === 0 ? cur.curve.ys : cur.curve.extraYs[idx - 1];
}

function noteOffsetMs(track, at, ms = 0) {
  return ms + (Math.abs(at * 4 - Math.round(at * 4)) < 1e-7 && Math.round(at * 4) % 2 ? (track.swingMs ?? 0) : 0);
}

function buildScoreSegments(lane, arr, xs, view, bars, bpm, perfTrack) {
  const n = xs.length;
  const ymax = ymaxOf(view);
  const totalBeats = bars * 4;
  const beatMs = 60000 / bpm;
  const segs = [];

  for (let noteIdx = 0; noteIdx < perfTrack.notes.length; noteIdx++) {
    const noteTuple = perfTrack.notes[noteIdx];
    const [at, length, midi, velocity, ms = 0, bend = 0] = noteTuple;
    const offBeats = noteOffsetMs(perfTrack, at, ms) / beatMs;
    const b0 = at + offBeats;
    const b1 = b0 + length;
    const x0 = clamp(beatToX(b0, bars), -8, 8);
    const x1 = clamp(beatToX(b1, bars), -8, 8);
    let i0 = clamp(Math.ceil((x0 + 8) * SAMPLE_PER_X - 1e-9), 0, n - 1);
    let i1 = clamp(Math.floor((x1 + 8) * SAMPLE_PER_X + 1e-9), i0, n - 1);

    let yMin = Infinity;
    let yMax = -Infinity;
    let sum = 0;
    let count = 0;
    const w0 = Math.max(0, i0 - 2);
    const w1 = Math.min(n - 1, i1 + 2);
    for (let i = w0; i <= w1; i++) {
      const y = arr[i];
      if (!audible(y, ymax, lane.floor)) continue;
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
      sum += y;
      count++;
      if (i < i0 && count === 1) i0 = i;
      if (i > i1) i1 = i;
    }
    if (!count) {
      const estMidi = midi + (lane.ratio === 2 ? 12 : 0);
      const estHz = 440 * 2 ** ((estMidi - 69) / 12);
      const estY = Math.log(estHz / 178.75) / 0.45;
      yMin = yMax = estY;
      sum = estY;
      count = 1;
    }
    const yMid = sum / count;
    const [vx0, vyTop] = graphToVirtual(xs[i0], yMax, view);
    const [vx1, vyBot] = graphToVirtual(xs[i1], yMin, view);
    const pitch0 = hzToNoteDetail(freqOf(yMin) / lane.ratio);
    const pitch1 = hzToNoteDetail(freqOf(yMax) / lane.ratio);
    segs.push({
      key: `${lane.index}:n:${noteIdx}`,
      laneIdx: lane.index,
      segIdx: noteIdx,
      noteIdx,
      note: [...noteTuple],
      i0,
      i1,
      x0: xs[i0],
      x1: xs[i1],
      b0,
      b1,
      yMin,
      yMax,
      yMid,
      vx0,
      vx1,
      vyTop,
      vyBot,
      midi,
      bend,
      velocity,
      ms,
      noteName: midiToNoteName(midi),
      bendName: bend ? midiToNoteName(midi + bend) : null,
      hz0: 440 * 2 ** ((midi - 69) / 12),
      hz1: 440 * 2 ** ((midi + bend - 69) / 12),
      pitch0,
      pitch1,
    });
  }
  return segs;
}

function buildCurveSegments(lane, arr, xs, view, bars) {
  const n = xs.length;
  const ymax = ymaxOf(view);
  const cuts = (lane.retrigger || []).map((f) => clamp(Math.round(f * (n - 1)), 1, n - 2));
  let cutPtr = 0;
  const segs = [];
  let inSeg = false;
  let i0 = 0;

  const flush = (end) => {
    let yMin = Infinity;
    let yMax = -Infinity;
    let sum = 0;
    let firstY = 0;
    let lastY = 0;
    let count = 0;
    for (let i = i0; i <= end; i++) {
      const y = arr[i];
      if (!audible(y, ymax, lane.floor)) continue;
      if (!count) firstY = y;
      lastY = y;
      if (y < yMin) yMin = y;
      if (y > yMax) yMax = y;
      sum += y;
      count++;
    }
    if (!count) return;
    const x0 = xs[i0];
    const x1 = xs[end];
    const b0 = xToBeat(x0, bars);
    const b1 = xToBeat(x1, bars);
    const [vx0, vyTop] = graphToVirtual(x0, yMax, view);
    const [vx1, vyBot] = graphToVirtual(x1, yMin, view);
    const pitch0 = hzToNoteDetail(freqOf(firstY) / lane.ratio);
    const pitch1 = hzToNoteDetail(freqOf(lastY) / lane.ratio);
    segs.push({
      key: `${lane.index}:s:${segs.length}`,
      laneIdx: lane.index,
      segIdx: segs.length,
      noteIdx: null,
      note: null,
      i0,
      i1: end,
      x0,
      x1,
      b0,
      b1,
      yMin,
      yMax,
      yMid: sum / count,
      vx0,
      vx1,
      vyTop,
      vyBot,
      midi: pitch0 ? Math.round(pitch0.midi) : null,
      bend: 0,
      velocity: null,
      ms: 0,
      noteName: pitch0?.label || null,
      bendName: null,
      hz0: pitch0?.hz || null,
      hz1: pitch1?.hz || null,
      pitch0,
      pitch1,
    });
  };

  for (let i = 0; i < n; i++) {
    const ok = audible(arr[i], ymax, lane.floor);
    if (!inSeg) {
      if (ok) {
        inSeg = true;
        i0 = i;
        while (cutPtr < cuts.length && cuts[cutPtr] <= i) cutPtr++;
      }
      continue;
    }
    let split = !ok;
    if (!split && cutPtr < cuts.length && i >= cuts[cutPtr]) {
      split = true;
      cutPtr++;
    }
    if (!split && !lane.graphSweep && Math.abs(arr[i] - arr[i - 1]) > 0.08) {
      split = true;
    }
    if (split) {
      flush(i - 1);
      inSeg = ok;
      if (ok) i0 = i;
    }
  }
  if (inSeg) flush(n - 1);
  return segs;
}

export function buildGraphIndex(cur, performancePart = null, bpmOverride = null) {
  if (!cur?.curve?.xs || !cur?.view) return null;
  const bars = cur.bars || 4;
  const bpm = bpmOverride || (15 * bars) / (cur.unit || 0.35);
  const lanes = describeLanes(cur, performancePart);
  const xs = cur.curve.xs;
  const perfTracks = performancePart?.score?.tracks;
  const canUseScore = Array.isArray(perfTracks) && perfTracks.length === lanes.length;

  const segmentsByLane = lanes.map((lane) => {
    const arr = laneArray(cur, lane.index);
    const track = canUseScore ? perfTracks[lane.index] : null;
    if (track?.notes?.length) {
      return buildScoreSegments(lane, arr, xs, cur.view, bars, bpm, track);
    }
    return buildCurveSegments(lane, arr, xs, cur.view, bars);
  });

  const allSegments = segmentsByLane.flat();
  const byKey = new Map(allSegments.map((seg) => [seg.key, seg]));

  return {
    cur,
    view: cur.view,
    bars,
    bpm,
    xs,
    lanes,
    segmentsByLane,
    allSegments,
    byKey,
    projectId: performancePart?.projectId || cur.preset?.projectId || null,
    partId: performancePart?.partId || (cur.preset?.id?.includes('/') ? cur.preset.id.split('/')[1] : cur.preset?.id) || null,
    presetId: cur.preset?.id || null,
  };
}

export function hitTestPoint(index, vx, vy, { muted = null, spotlight = -1, tolPx = 28 } = {}) {
  if (!index) return null;
  const { cur, view, bars, xs, lanes, segmentsByLane } = index;
  const [xCursor, yCursor] = virtualToGraph(vx, vy, view);
  const cursorBeat = xToBeat(xCursor, bars);
  const ymax = ymaxOf(view);
  const n = xs.length;
  const k = clamp(Math.round((xCursor + 8) * SAMPLE_PER_X), 0, n - 1);
  const sampleRad = Math.ceil(tolPx / (STEP * X_SCALE));
  const tolX = tolPx / X_SCALE;

  const hasUnmuted = lanes.some((_, i) => !muted?.[i]);
  const testOrder = [];
  for (let i = 0; i < lanes.length; i++) {
    if (hasUnmuted && muted?.[i]) continue;
    testOrder.push(i);
  }
  if (!testOrder.length) {
    for (let i = 0; i < lanes.length; i++) testOrder.push(i);
  }
  if (spotlight >= 0 && testOrder.includes(spotlight)) {
    testOrder.splice(testOrder.indexOf(spotlight), 1);
    testOrder.unshift(spotlight);
  }

  let best = null;
  for (const laneIdx of testOrder) {
    const lane = lanes[laneIdx];
    const arr = laneArray(cur, laneIdx);
    const segs = segmentsByLane[laneIdx];
    for (const seg of segs) {
      if (seg.x1 < xCursor - tolX || seg.x0 > xCursor + tolX) continue;
      if (vy < seg.vyTop - tolPx || vy > seg.vyBot + tolPx) continue;
      const w0 = Math.max(seg.i0, k - sampleRad);
      const w1 = Math.min(seg.i1, k + sampleRad);
      let segDist = Infinity;
      let segSample = -1;
      for (let i = w0; i <= w1; i += 4) {
        const y = arr[i];
        if (!audible(y, ymax, lane.floor)) continue;
        const [sx, sy] = graphToVirtual(xs[i], y, view);
        const d = Math.hypot(sx - vx, sy - vy);
        if (d < segDist) {
          segDist = d;
          segSample = i;
        }
      }
      // Always inspect exact edges + cursor sample index so tiny 1px triggers never slip through stride=4.
      for (const i of [seg.i0, clamp(k, seg.i0, seg.i1), seg.i1]) {
        const y = arr[i];
        if (!audible(y, ymax, lane.floor)) continue;
        const [sx, sy] = graphToVirtual(xs[i], y, view);
        const d = Math.hypot(sx - vx, sy - vy);
        if (d < segDist) {
          segDist = d;
          segSample = i;
        }
      }
      if (segSample < 0 && seg.yMid !== undefined) {
        const [sx, sy] = graphToVirtual(clamp(xCursor, seg.x0, seg.x1), seg.yMid, view);
        segDist = Math.hypot(sx - vx, sy - vy);
      }
      // Slight tie-breaker favoring spotlighted lane when curves sit identically on top of each other.
      const rank = segDist - (laneIdx === spotlight ? 4 : 0);
      if (segDist <= tolPx && (!best || rank < best.rank)) {
        const sampleY = segSample >= 0 ? arr[segSample] : seg.yMid;
        const sampleX = segSample >= 0 ? xs[segSample] : clamp(xCursor, seg.x0, seg.x1);
        const [snapVx, snapVy] = graphToVirtual(sampleX, sampleY, view);
        const sampleHz = freqOf(sampleY) / lane.ratio;
        best = {
          rank,
          distPx: segDist,
          lane,
          segment: seg,
          sampleIdx: segSample,
          snapVx,
          snapVy,
          sampleX,
          sampleY,
          sampleHz,
          samplePitch: hzToNoteDetail(sampleHz),
        };
      }
    }
  }

  return {
    vx,
    vy,
    x: xCursor,
    y: yCursor,
    beat: cursorBeat,
    barBeat: formatBarBeat(cursorBeat),
    cursorPitch: hzToNoteDetail(freqOf(yCursor) / (best?.lane.ratio || 1)),
    hit: best,
  };
}

export function selectInBox(index, vx0, vy0, vx1, vy1, { muted = null } = {}) {
  if (!index) return [];
  const minVx = Math.min(vx0, vx1);
  const maxVx = Math.max(vx0, vx1);
  const minVy = Math.min(vy0, vy1);
  const maxVy = Math.max(vy0, vy1);
  const { cur, view, xs, lanes, segmentsByLane } = index;
  const ymax = ymaxOf(view);
  const [xMin] = virtualToGraph(minVx, maxVy, view);
  const [xMax] = virtualToGraph(maxVx, minVy, view);
  const hasUnmuted = lanes.some((_, i) => !muted?.[i]);
  const selected = [];

  for (let laneIdx = 0; laneIdx < lanes.length; laneIdx++) {
    if (hasUnmuted && muted?.[laneIdx]) continue;
    const lane = lanes[laneIdx];
    const arr = laneArray(cur, laneIdx);
    for (const seg of segmentsByLane[laneIdx]) {
      if (seg.x1 < xMin || seg.x0 > xMax || seg.vyBot < minVy || seg.vyTop > maxVy) continue;
      let hits = false;
      for (let i = seg.i0; i <= seg.i1; i += 4) {
        const y = arr[i];
        if (!audible(y, ymax, lane.floor)) continue;
        const [sx, sy] = graphToVirtual(xs[i], y, view);
        if (sx >= minVx && sx <= maxVx && sy >= minVy && sy <= maxVy) {
          hits = true;
          break;
        }
      }
      if (!hits) {
        for (const i of [seg.i0, seg.i1]) {
          const y = arr[i];
          if (!audible(y, ymax, lane.floor)) continue;
          const [sx, sy] = graphToVirtual(xs[i], y, view);
          if (sx >= minVx && sx <= maxVx && sy >= minVy && sy <= maxVy) {
            hits = true;
            break;
          }
        }
      }
      if (hits) selected.push(seg);
    }
  }
  return selected;
}

function formatSegmentDetail(seg, lane) {
  if (seg.noteIdx !== null) {
    const [, length, midi, velocity, ms, bend] = seg.note;
    const pitch = bend ? `${midiToNoteName(midi)}/${midi}->${midiToNoteName(midi + bend)}/${midi + bend}` : `${midiToNoteName(midi)}/${midi}`;
    const extras = [`vel=${velocity}`];
    if (ms) extras.push(`${ms > 0 ? '+' : ''}${ms}ms`);
    if (bend) extras.push(`bend=${bend > 0 ? '+' : ''}${bend}`);
    return `note#${seg.noteIdx} [${roundTo(seg.note[0], 3)}, ${roundTo(length, 3)}, ${pitch}, ${extras.join(' ')}]`;
  }
  const p0 = seg.pitch0 ? `${seg.pitch0.label}(${roundTo(seg.hz0, 1)}Hz)` : `y=${roundTo(seg.yMin, 2)}`;
  const p1 = seg.pitch1 && seg.pitch1.label !== seg.pitch0?.label ? `->${seg.pitch1.label}(${roundTo(seg.hz1, 1)}Hz)` : '';
  return `seg#${seg.segIdx} @beat ${roundTo(seg.b0, 3)}..${roundTo(seg.b1, 3)} (${formatBarBeat(seg.b0)}..${formatBarBeat(seg.b1)}) ${p0}${p1}`;
}

export function formatAiPin(index, selectedSegments) {
  if (!index || !selectedSegments?.length) return '';
  const segs = [...selectedSegments].sort((a, b) => a.laneIdx - b.laneIdx || a.i0 - b.i0);
  const b0 = Math.min(...segs.map((s) => s.b0));
  const b1 = Math.max(...segs.map((s) => s.b1));
  const x0 = Math.min(...segs.map((s) => s.x0));
  const x1 = Math.max(...segs.map((s) => s.x1));
  const scope = index.projectId
    ? `project=${index.projectId}${index.partId ? '/' + index.partId : ''}`
    : index.presetId
      ? `preset=${index.presetId}`
      : 'formula=custom';
  const span = `beats=${roundTo(b0, 3)}..${roundTo(b1, 3)} (bar ${formatBarBeat(b0)}..${formatBarBeat(b1)}) x=${roundTo(x0, 3)}..${roundTo(x1, 3)}`;
  const head = `[SF-PIN] ${scope} bpm=${roundTo(index.bpm, 2)} bars=${index.bars} | ${span}`;

  if (segs.length === 1) {
    const seg = segs[0];
    const lane = index.lanes[seg.laneIdx];
    const role = lane.id ? `${lane.varName} ${lane.id}` : lane.varName;
    const inst = lane.instrument ? ` (${lane.instrument})` : '';
    return `${head} | ${role}${inst} | ${formatSegmentDetail(seg, lane)}`;
  }

  const byLane = new Map();
  for (const seg of segs) {
    if (!byLane.has(seg.laneIdx)) byLane.set(seg.laneIdx, []);
    byLane.get(seg.laneIdx).push(seg);
  }
  const lines = [head];
  for (const [laneIdx, list] of byLane) {
    const lane = index.lanes[laneIdx];
    const role = lane.id ? `${lane.varName} ${lane.id}` : lane.varName;
    const inst = lane.instrument ? ` (${lane.instrument})` : '';
    lines.push(`- ${role}${inst}: ${list.map((s) => formatSegmentDetail(s, lane)).join(' | ')}`);
  }
  return lines.join('\n');
}

export function parseAiPin(text) {
  if (!text || typeof text !== 'string') return null;
  const raw = text.trim();
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const head = lines.find((l) => l.includes('[SF-PIN]')) || lines[0];
  if (!head || !head.includes('[SF-PIN]')) return null;

  const projMatch = head.match(/\bproject=([a-z0-9_-]+)(?:\/([a-z0-9_-]+))?/i);
  const presetMatch = head.match(/\bpreset=([^\s|]+)/);
  const bpmMatch = head.match(/\bbpm=([\d.]+)/);
  const barsMatch = head.match(/\bbars=([\d.]+)/);
  const beatsMatch = head.match(/\bbeats=([-\d.]+)\.\.([-\d.]+)/);
  const xMatch = head.match(/\bx=([-\d.]+)\.\.([-\d.]+)/);

  const parseItems = (headerToken, detailText) => {
    const laneMatch = headerToken.match(/^(y[2-9]?)(?:\s+([a-z0-9_-]+))?(?:\s+\(([^)]+)\))?/i);
    if (!laneMatch) return null;
    const noteIndices = [...detailText.matchAll(/\bnote#(\d+)\b/g)].map((m) => Number(m[1]));
    const segIndices = [...detailText.matchAll(/\bseg#(\d+)\b/g)].map((m) => Number(m[1]));
    const segBeats = [...detailText.matchAll(/@beat\s+([-\d.]+)\.\.([-\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    return {
      varName: laneMatch[1],
      id: laneMatch[2] || null,
      instrument: laneMatch[3] || null,
      noteIndices,
      segIndices,
      segBeats,
    };
  };

  const targets = [];
  if (lines.length === 1) {
    const parts = head.split(/\s*\|\s*/);
    const lanePart = parts.find((p) => /^y[2-9]?(?:\s|$|\()/i.test(p));
    const detailPart = parts.slice(parts.indexOf(lanePart) + 1).join(' | ');
    if (lanePart) {
      const item = parseItems(lanePart, detailPart);
      if (item) targets.push(item);
    }
  } else {
    for (const line of lines) {
      if (!line.startsWith('- ')) continue;
      const colon = line.indexOf(':');
      if (colon < 0) continue;
      const item = parseItems(line.slice(2, colon).trim(), line.slice(colon + 1).trim());
      if (item) targets.push(item);
    }
  }

  return {
    projectId: projMatch?.[1] || null,
    partId: projMatch?.[2] || null,
    presetId: presetMatch?.[1] || null,
    bpm: bpmMatch ? Number(bpmMatch[1]) : null,
    bars: barsMatch ? Number(barsMatch[1]) : null,
    beats: beatsMatch ? [Number(beatsMatch[1]), Number(beatsMatch[2])] : null,
    x: xMatch ? [Number(xMatch[1]), Number(xMatch[2])] : null,
    targets,
  };
}

export function resolvePinTargets(index, parsedPin) {
  if (!index || !parsedPin) return null;
  const resolved = [];
  for (const target of parsedPin.targets || []) {
    const lane = index.lanes.find((l) =>
      (target.id && l.id === target.id) || (target.varName && l.varName === target.varName));
    if (!lane) continue;
    const segs = index.segmentsByLane[lane.index] || [];
    const matchedSegs = [];
    if (target.noteIndices.length) {
      for (const ni of target.noteIndices) {
        const hit = segs.find((s) => s.noteIdx === ni);
        if (hit) matchedSegs.push(hit);
      }
    } else if (target.segIndices.length) {
      for (const si of target.segIndices) {
        const hit = segs.find((s) => s.segIdx === si);
        if (hit) matchedSegs.push(hit);
      }
    }
    if (!matchedSegs.length && parsedPin.beats) {
      const [b0, b1] = parsedPin.beats;
      for (const s of segs) {
        if (s.b1 >= b0 - 0.02 && s.b0 <= b1 + 0.02) matchedSegs.push(s);
      }
    }
    resolved.push({
      lane: { index: lane.index, varName: lane.varName, id: lane.id, instrument: lane.instrument },
      notes: matchedSegs.map((s) => ({
        segIdx: s.segIdx,
        noteIdx: s.noteIdx,
        note: s.note,
        beatStart: roundTo(s.b0, 4),
        beatEnd: roundTo(s.b1, 4),
        barBeatStart: formatBarBeat(s.b0),
        barBeatEnd: formatBarBeat(s.b1),
        xStart: roundTo(s.x0, 4),
        xEnd: roundTo(s.x1, 4),
        pitch: s.noteName || s.pitch0?.label || null,
        hzStart: s.hz0 ? roundTo(s.hz0, 2) : null,
        prevNote: s.segIdx > 0 ? (segs[s.segIdx - 1].note || segs[s.segIdx - 1].noteName) : null,
        nextNote: s.segIdx + 1 < segs.length ? (segs[s.segIdx + 1].note || segs[s.segIdx + 1].noteName) : null,
      })),
    });
  }
  return {
    projectId: index.projectId || parsedPin.projectId,
    partId: index.partId || parsedPin.partId,
    presetId: index.presetId || parsedPin.presetId,
    bpm: roundTo(index.bpm, 2),
    bars: index.bars,
    beats: parsedPin.beats,
    x: parsedPin.x,
    lanes: resolved,
  };
}

function strokeLaneSlice(g, arr, xs, view, ymax, floor, i0, i1, stepTrace) {
  g.beginPath();
  let started = false;
  let prevX = 0;
  let prevY = 0;
  for (let i = i0; i <= i1; i++) {
    const y = arr[i];
    if (!audible(y, ymax, floor)) {
      if (!stepTrace) started = false;
      continue;
    }
    const [px, py] = graphToVirtual(xs[i], y, view);
    if (!started) {
      g.moveTo(px, py);
      started = true;
    } else if (stepTrace && py !== prevY) {
      g.lineTo(px, prevY);
      g.lineTo(px, py);
    } else {
      g.lineTo(px, py);
    }
    prevX = px;
    prevY = py;
  }
  if (stepTrace && started) {
    const endX = X_ORIGIN + xs[i1] * X_SCALE;
    if (endX > prevX) g.lineTo(endX, prevY);
  }
  g.stroke();
}

export function drawInspectorOverlay(g, index, { selected = [], hover = null, dragBox = null, spotlight = -1 } = {}, dark = false) {
  if (!index) return;
  const { cur, view, xs, lanes } = index;
  const ymax = ymaxOf(view);
  const ink = dark ? '#ffffff' : '#000000';

  g.save();
  g.beginPath();
  g.rect(CX0, CLIP_TOP, CW, CLIP_BOT - CLIP_TOP);
  g.clip();
  g.lineCap = 'round';
  g.lineJoin = 'round';

  // Selected note segments glow + crisp stroke + endpoint caps.
  for (const seg of selected) {
    const lane = lanes[seg.laneIdx];
    const arr = laneArray(cur, seg.laneIdx);
    const color = laneColor(seg.laneIdx, dark);
    g.save();
    g.strokeStyle = color;
    g.globalAlpha = 0.28;
    g.lineWidth = 22;
    strokeLaneSlice(g, arr, xs, view, ymax, lane.floor, seg.i0, seg.i1, lane.stepTrace);
    g.globalAlpha = 1;
    g.lineWidth = 12;
    strokeLaneSlice(g, arr, xs, view, ymax, lane.floor, seg.i0, seg.i1, lane.stepTrace);
    const yStart = audible(arr[seg.i0], ymax, lane.floor) ? arr[seg.i0] : seg.yMid;
    const [sx, sy] = graphToVirtual(seg.x0, yStart, view);
    g.fillStyle = color;
    g.beginPath();
    g.arc(sx, sy, 12, 0, 2 * Math.PI);
    g.fill();
    g.strokeStyle = ink;
    g.lineWidth = 3;
    g.stroke();
    g.restore();
  }

  // Soft hover preview glow before clicking + crisp vertical guide.
  if (hover) {
    g.save();
    g.strokeStyle = ink;
    g.globalAlpha = 0.26;
    g.lineWidth = 2.5;
    g.setLineDash([10, 10]);
    g.beginPath();
    g.moveTo(hover.vx, CLIP_TOP);
    g.lineTo(hover.vx, CLIP_BOT);
    g.stroke();
    g.restore();

    if (hover.hit) {
      const { lane, segment, snapVx, snapVy } = hover.hit;
      const arr = laneArray(cur, lane.index);
      const color = laneColor(lane.index, dark);
      g.save();
      g.strokeStyle = color;
      g.globalAlpha = 0.45;
      g.lineWidth = 14;
      strokeLaneSlice(g, arr, xs, view, ymax, lane.floor, segment.i0, segment.i1, lane.stepTrace);
      g.globalAlpha = 1;
      g.fillStyle = color;
      g.beginPath();
      g.arc(snapVx, snapVy, 13, 0, 2 * Math.PI);
      g.fill();
      g.strokeStyle = ink;
      g.lineWidth = 3.5;
      g.stroke();
      g.restore();
    }
  }

  // Active drag marquee box.
  if (dragBox) {
    const x = Math.min(dragBox.x0, dragBox.x1);
    const y = Math.min(dragBox.y0, dragBox.y1);
    const w = Math.abs(dragBox.x1 - dragBox.x0);
    const h = Math.abs(dragBox.y1 - dragBox.y0);
    g.save();
    g.fillStyle = dark ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.07)';
    g.fillRect(x, y, w, h);
    g.strokeStyle = ink;
    g.lineWidth = 3;
    g.setLineDash([12, 8]);
    g.strokeRect(x, y, w, h);
    g.restore();
  }

  g.restore();
}
