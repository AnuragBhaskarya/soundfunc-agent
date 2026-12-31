// A remake is one short file: tracks written once, sections that pick from them
// and a measured reference to score against. Positions are sixteenth steps.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { compare, nativePitches, playNative, translate } from '../../performance.js';
import { MAX_LEN, programText } from '../../program.js';
import { scoreSchema } from './daw.mjs';
import { KIT } from './kit.mjs';
import { PROJECTS_DIR, assertSlug, saveProject } from './projects.mjs';
import { judge, unpack } from './verdict.mjs';
import { calm, chordLanes, firstLanes, mendChords, nudge, snares } from './redraft.mjs';

const round = (v, n = 4) => Number(v.toFixed(n));
const clamp = (gain) => Math.max(-58, Math.min(3, round(gain, 1)));

/** "0-2:43 4.1-5.75:74+17@110" is start-end:pitch, then an optional slide and velocity. */
export function parseNotes(text) {
  return text.trim().split(/\s+/).map((word) => {
    const m = /^([\d.]+)-([\d.]+):([\d.]+)([+-][\d.]+)?(?:@(\d+))?$/.exec(word);
    if (!m) throw new Error('Cannot read the note ' + word);
    const [, a, b, pitch, bend, velocity] = m, row = [Number(a) / 4, (Number(b) - Number(a)) / 4, Number(pitch), Number(velocity ?? 116)];
    return bend ? [...row, 0, Number(bend)] : row;
  });
}
/** "0:0 6.05:-4" is step:decibels below the loudest hit. */
export function parseHits(text, { pitch, length }, steps) {
  const rows = text.trim().split(/\s+/).map((w) => w.split(':').map(Number)).filter(([a]) => a < steps - 0.1);
  return rows.map(([a, db = 0], i) => [round(a / 4), round((Math.min(a + length, (rows[i + 1]?.[0] ?? steps) - 0.03) - a) / 4), pitch, Math.max(8, Math.round(127 * 10 ** (db / 20)))]);
}
// Slightly detuned copies keep a held chord from sounding like one static wave.
const bank = (root, notes) => notes.flatMap((m, i) => [[2 ** ((m - root) / 12), 1, (i * 2.4) % 6.28], [2 ** ((m + 0.05 - root) / 12), 0.45, (i * 1.7) % 6.28]]).map((r) => r.map((v) => round(v, 5)));

// `saw` gives every note its overtones. 1 is a full saw wave, larger is duller.
const sawBank = (root, notes, tilt) => { const count = Math.max(1, Math.min(16, Math.floor(64 / notes.length))); return notes.flatMap((m, i) => Array.from({ length: count }, (_, h) => [round(2 ** ((m + (h % 2 ? 0.04 : -0.03) - root) / 12) * (h + 1), 5), round((h + 1) ** -tilt, 4), round((i * 2.4 + h * h * 1.3) % 6.28, 3)])); };

export function expand(remake) {
  const { bpm, bars } = remake, steps = bars * 16;
  const build = (id, { kit, notes, hits, chords, levels, boost, lock, saw = KIT[kit]?.saw, ...own }) => {
    if (kit && !KIT[kit]) throw new Error('No kit sound ' + kit + '. Use ' + Object.keys(KIT).join(', '));
    const { pitch, length, saw: _, ...sound } = { ...KIT[kit], ...own };
    if (saw && !chords && !own.partialsByNote) sound.partials = Array.from({ length: 16 }, (_, h) => [h + 1, round((h + 1) ** -saw, 4)]);
    const track = { ...sound, id, notes: hits !== undefined ? parseHits(hits, { pitch, length }, steps) : parseNotes(notes) };
    // Measured tones win over the written chord, which then only names it.
    if (chords && !own.partialsByNote) { track.partialsByNote = Object.fromEntries(Object.entries(chords).map(([root, list]) => [root, saw ? sawBank(Number(root), list, saw) : bank(Number(root), list)])); delete track.partials; }
    if (levels) track.automation = levels.trim().split(/\s+/).map((db, i, all) => [round(i * steps / all.length * 15 / bpm), Math.min(2, round(10 ** (Number(db) / 20), 3))]);
    return { track, boost: boost ?? 0 };
  };
  return remake.parts.map(({ label, use, set = {}, ref, heard }) => {
    const chosen = use.map((id) => { if (!remake.tracks[id]) throw new Error(label + ' uses the unknown track ' + id); return build(id, { ...remake.tracks[id], ...set[id] }); });
    const checked = scoreSchema.safeParse({ bpm, bars, linear: remake.linear ?? false, tracks: chosen.map((c) => c.track) });
    if (!checked.success) throw new Error(checked.error.issues.map((i) => `${label}, ${i.path[0] === 'tracks' ? 'track ' + use[i.path[1]] + ' ' + i.path.slice(2).join('.') : i.path.join('.')}: ${i.message}`).join('\n'));
    const score = checked.data;
    return { label, ref, heard, score, boost: Object.fromEntries(chosen.map(({ track, boost }) => [track.id, boost])) };
  });
}

// ------------------------------------------------------------------- Scoring

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let l = 2; l <= n; l <<= 1) for (let k = 0, a = -2 * Math.PI / l; k < l / 2; k++) {
    const c = Math.cos(a * k), s = Math.sin(a * k);
    for (let i = k; i < n; i += l) { const j = i + l / 2, x = re[j] * c - im[j] * s, y = re[j] * s + im[j] * c; re[j] = re[i] - x; im[j] = im[i] - y; re[i] += x; im[i] += y; }
  }
}
// The same measurement as `ref` in song-map.js: power in 8 octave bands per half beat.
export function measure(data, steps) {
  const W = 4096, P = 8192, n = data.length, out = new Array(steps * 4).fill(0);
  for (let t = 0; t < steps; t++) {
    const re = new Float64Array(P), im = new Float64Array(P), at = Math.round((t + 0.5) * n / steps - W / 2);
    for (let i = 0; i < W; i++) re[i] = data[((at + i) % n + n) % n] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / W));
    fft(re, im);
    for (let b = 0; b < 8; b++) {
      const f = 440 * 2 ** ((28 + 12 * b - 69) / 12) * P / 48000;
      for (let i = Math.max(1, Math.floor(f)); i <= Math.min(2047, f * 2); i++) out[(t >> 1) * 8 + b] += (re[i] ** 2 + im[i] ** 2) * 8 / W / W;
    }
  }
  return out;
}
const FLOOR = 10 ** -5.2, dB = (v) => 10 * Math.log10(v + FLOOR);
const target = (ref) => [...ref].map((c) => 10 ** ((parseInt(c, 36) * 2 - 75) / 10));

function agreement(a, b, steps) {
  const A = a.map(dB), B = b.map(dB), mean = (x) => x.reduce((p, q) => p + q) / x.length, u = mean(A), v = mean(B);
  let x = 0, y = 0, z = 0; A.forEach((p, i) => { x += (p - u) * (B[i] - v); y += (p - u) ** 2; z += (B[i] - v) ** 2; });
  const half = steps / 2, band = Array.from({ length: 8 }, (_, k) => { let p = 0, q = 0; for (let t = 0; t < half; t++) { p += a[t * 8 + k]; q += b[t * 8 + k]; } return Math.round(dB(p / half) - dB(q / half)); });
  const worst = []; for (let t = 0; t < half; t += 2) for (let k = 0; k < 8; k++) { const d = (A[t * 8 + k] - B[t * 8 + k] + A[t * 8 + 8 + k] - B[t * 8 + 8 + k]) / 2; worst.push([Math.abs(d), `steps ${2 * t}-${2 * t + 4}, notes ${28 + 12 * k}-${40 + 12 * k}: ${d > 0 ? 'too loud' : 'missing'} ${Math.round(Math.abs(d))} dB`]); }
  return { match: round(x / Math.sqrt(y * z), 2), bands: band.join(' '), worst: worst.sort((p, q) => q[0] - p[0]).slice(0, 4).map((w) => w[1]) };
}

/** Solve track levels from the reference. Shared tracks keep one level in every section. */
function fitLevels(items, steps) {
  const solo = items.map(({ score }) => {
    const lanes = nativePitches(score);
    return Object.fromEntries(score.tracks.map((t, i) => [t.id, measure(playNative({ ...score, linear: true, tracks: [{ ...t, gainDb: t.gainDb - 6 }] }, [lanes[i]]).data, steps).map((v) => v * 10 ** 0.6)]));
  });
  const power = items.map((x) => target(x.ref)), goal = power.map((x) => x.map(dB)), balance = (x) => Array.from({ length: 8 }, (_, k) => { let e = 0; for (let i = k; i < x.length; i += 8) e += x[i]; return dB(e * 8 / x.length); }), tilt = power.map(balance), ids = [...new Set(items.flatMap((x) => x.score.tracks.map((t) => t.id)))], move = Object.fromEntries(ids.map((id) => [id, 0]));
  const cost = () => {
    let sum = 0;
    items.forEach((_, p) => { const own = Object.entries(solo[p]).map(([id, e]) => [10 ** (move[id] / 10), e]); const mix = goal[p].map((_, i) => { let e = 0; for (const [g, s] of own) e += g * s[i]; return e; }); mix.forEach((e, i) => { const d = dB(e) - goal[p][i]; sum += (d > 0 ? 1.4 : 1) * d * d; }); balance(mix).forEach((v, k) => { sum += goal[p].length / 8 * (v - tilt[p][k]) ** 2; }); });
    return sum / goal[0].length / items.length + 0.02 * ids.reduce((s, id) => s + move[id] ** 2, 0) / ids.length;
  };
  let now = cost();
  for (const step of [8, 4, 2, 1, 0.5]) for (let again = true, n = 0; again && n < 12; n++) {
    again = false;
    for (const id of ids) for (const d of [step, -step]) { if (Math.abs(move[id] + d) > 24) continue; move[id] += d; const next = cost(); if (next < now - 1e-6) { now = next; again = true; } else move[id] -= d; }
  }
  return move;
}

/** Correct a new draft by ear until it stops improving. Each section gets its own lanes, equal ones are shared again. */
async function redraft(doc) {
  const listenTo = await earsFor(doc), steps = doc.bars * 16, drums = { kick: 'low', snare: 'snare', hat: 'hat' };
  for (const part of doc.parts) {
    if (!part.heard) continue;
    const rec = unpack(part.heard); rec.hits.snare = snares(rec); const q = part.label.split(' ').at(-1).toLowerCase(), leadId = part.use.find((id) => id.startsWith('lead_'));
    const lead = leadId && parseNotes(doc.tracks[leadId].notes).map(([a, l, m, v, , bend]) => [a * 4, (a + l) * 4, m, v, bend]);
    // The tracked lead stays only where the recording really has it on top.
    const on = lead?.flatMap(([a, b, m, , bend = 0]) => Array.from({ length: Math.max(0, Math.floor(b) - Math.ceil(a)) }, (_, i) => rec.tones[Math.ceil(a) + i]?.includes(Math.round(m + bend)))) ?? [];
    const keep = on.length > 3 && on.filter(Boolean).length / on.length > 0.7;
    const make = (track) => ({ bpm: doc.bpm, bars: doc.bars, tracks: Object.fromEntries(track), parts: [{ label: part.label, use: track.map(([id]) => id), ref: part.ref, heard: part.heard }] });
    const first = firstLanes(rec, keep ? lead : null); let lanes = Object.entries(first.lanes), chords = first.steps; if (keep) lanes.unshift(['lead', { ...doc.tracks[leadId] }]);
    let best = null; const top = {}, lift = {};
    for (let round = 0; round < 5; round++) {
      const work = make(lanes), [one] = expand(work);
      if (round < 4) { const move = fitLevels([one], steps); for (const [id, d] of Object.entries(move)) { const t = work.tracks[id]; if (round === 0 || !drums[id]) t.gainDb = clamp((t.gainDb ?? KIT[t.kit].gainDb) + d); } }
      for (const [id, db] of Object.entries(lift)) if (work.tracks[id]) work.tracks[id].gainDb = clamp(work.tracks[id].gainDb + db);
      const [now] = expand(work), own = listenTo(playNative(now.score).data, rec), verdict = judge(now.score, rec, own);
      const rights = Object.values(verdict.lanes).map((l) => l.right ?? 0.9), score = rights.reduce((a, b) => a + b, 0) / rights.length + 0.5 * Math.min(...rights);
      // Drums and tones improve in different rounds, so each keeps its own best.
      const keepBest = (name, right, own) => { if (!top[name] || right > top[name].right) top[name] = { right, lanes: structuredClone(Object.entries(work.tracks).filter(([id]) => own(id))) }; };
      for (const id of Object.keys(drums)) keepBest(id, verdict.lanes[id]?.right ?? 0, (x) => x === id);
      const tonal = Object.entries(verdict.lanes).filter(([id]) => !drums[id] && id !== 'rhythm').map(([, l]) => l.right ?? 0.9);
      keepBest('tones', tonal.reduce((a, b) => a + b, 0) / tonal.length + 0.5 * Math.min(...tonal), (x) => !drums[x]);
      if (!best || score > best.score) best = { score, lanes: structuredClone(Object.entries(work.tracks)) };
      if (verdict.state === 'ok' && Math.min(...rights) > 0.92) break;
      // Notes that are written and still not heard need a louder lane.
      for (const [id, side] of [['chords', (v) => v < 61], ['high', (v) => v >= 61]]) { const want = chords.flatMap((row, k) => row.filter((v) => side(v) && rec.tones[k].includes(v)).map((v) => own.tones[k].includes(v))); if (want.length && want.filter(Boolean).length < 0.85 * want.length) lift[id] = Math.min(9, (lift[id] ?? 0) + 3); }
      chords = mendChords(chords, rec, own, first.line);
      const tones = chordLanes(chords, rec); for (const id of ['chords', 'high']) if (tones[id] && !work.tracks[id]) work.tracks[id] = tones[id];
      lanes = Object.entries(work.tracks).flatMap(([id, t]) => {
        if (id in tones) return tones[id] ? [[id, { ...t, notes: tones[id].notes, chords: tones[id].chords }]] : [];
        if (!drums[id]) return [[id, t]];
        const next = nudge(t, rec.hits[drums[id]], own.hits[drums[id]], steps);
        return next ? [[id, { ...t, hits: next.hits, gainDb: clamp((t.gainDb ?? KIT[t.kit].gainDb) + next.shift) }]] : [];
      });
    }
    // An 808 thumps by itself. A drum that changes nothing when it is taken out was never there.
    const mark = (lanes) => { const [now] = expand(make(lanes)), v = judge(now.score, rec, listenTo(playNative(now.score).data, rec)), r = Object.values(v.lanes).map((l) => l.right ?? 0.9); return { score: r.reduce((x, y) => x + y, 0) / r.length + 0.5 * Math.min(...r), lanes: v.lanes }; };
    const mix = ['tones', ...Object.keys(drums)].flatMap((id) => top[id].lanes), mixed = mark(mix);
    if (mixed.score > best.score) best = { score: mixed.score, lanes: mix };
    // A formula has a length limit. Chord changes give way first, the lead and the beat never.
    const size = () => { const { display, defs } = translate(expand(make(best.lanes))[0].score); return programText(display, defs).length; };
    for (let spare = 60; spare && size() > MAX_LEN - 60; spare--) {
      const i = best.lanes.map(([, t], k) => [t.chords ? t.notes.length : 0, k]).sort((a, b) => b[0] - a[0])[0][1], next = best.lanes[i][1].chords && calm(best.lanes[i][1]);
      if (!next) break; best.lanes[i] = [best.lanes[i][0], next];
    }
    let now = mark(best.lanes);
    for (const id of Object.keys(drums)) {
      const rest = best.lanes.filter(([x]) => x !== id); if (!rest.length || rest.length === best.lanes.length) continue;
      const without = mark(rest); if (without.score >= now.score - 0.01 && (without.lanes[id]?.right ?? 1) >= Math.max(0.8, (now.lanes[id]?.right ?? 0) - 0.02)) { best = { score: without.score, lanes: rest }; now = without; }
    }
    part.use = [];
    for (const [id, t] of best.lanes) {
      const text = t.hits ?? t.notes, twin = Object.entries(doc.shared ?? {}).find(([, o]) => o.kit === t.kit && Math.abs(o.gainDb - t.gainDb) < 2 && (t.hits ? sameHits(o.hits, t.hits) : (o.notes === text && JSON.stringify(o.chords) === JSON.stringify(t.chords))));
      const name = twin?.[0] ?? (doc.shared?.[id] ? id + '_' + q : id); (doc.shared ??= {})[name] ??= t; part.use.push(name);
    }
  }
  doc.tracks = doc.shared; delete doc.shared;
}

/** Score a remake file. With `fit` its levels are solved and written back. */
export async function remake(file, { fit, save } = {}) {
  const doc = JSON.parse(await readFile(file, 'utf8')), steps = doc.bars * 16;
  let parts = expand(doc);
  const judged = () => parts.filter((p) => p.ref);
  const result = {};
  if (fit && judged().length) {
    const level = () => {
      for (const [id, d] of Object.entries(fitLevels(judged(), steps))) { const t = doc.tracks[id]; if (!t.lock) t.gainDb = clamp((t.gainDb ?? KIT[t.kit]?.gainDb ?? -12) + d); }
      parts = expand(doc);
    };
    const heard = doc.parts.some((p) => p.heard);
    if (!doc.fresh || !heard) level();
    if (doc.fresh && heard) { await redraft(doc); delete doc.fresh; parts = expand(doc); }
    result.levels = Object.fromEntries(Object.entries(doc.tracks).map(([id, t]) => [id, t.gainDb]));
    await writeFile(file, layout(doc));
  }
  const listenTo = await earsFor(doc);
  result.parts = judged().map((p) => {
    const { data } = playNative(p.score), { match, bands, worst } = agreement(measure(data, steps), target(p.ref), steps);
    return { label: p.label, ...(p.heard && verdictOf(doc, p, judge(p.score, unpack(p.heard), listenTo(data, unpack(p.heard))))), balance: match, bands, worst: worst.slice(0, 2) };
  });
  if (save) {
    const lift = doc.loud ?? 3, out = [];
    for (const [i, p] of parts.entries()) {
      const score = { ...p.score, tracks: p.score.tracks.map((t) => ({ ...t, gainDb: clamp(t.gainDb + p.boost[t.id] + lift) })) }, { part } = await compare(score);
      out.push({ score, part: { ...part, id: 'part-' + (i + 1), label: p.label, tone: { ...part.tone, rack: part.tone.rack.map((ch, k) => ({ ...ch, id: score.tracks[k].id })) } } });
    }
    await saveProject({ id: doc.id, title: doc.title, bpm: doc.bpm, parts: out.map((o) => o.part), performance: { parts: out.map((o) => ({ id: o.part.id, score: o.score })) }, createOnly: save !== 'replace' && !doc.replace, replace: save === 'replace' });
    result.saved = doc.id;
  }
  return result;
}
// One line per track and part keeps the file short enough to read and edit.
export const layout = (doc) => { const { tracks, parts, ...top } = doc, row = (o) => Object.entries(o).map(([k, v]) => '    ' + JSON.stringify(k) + ': ' + JSON.stringify(v)).join(',\n'); return '{\n' + Object.entries(top).map(([k, v]) => '  ' + JSON.stringify(k) + ': ' + JSON.stringify(v)).join(',\n') + ',\n  "tracks": {\n' + row(tracks) + '\n  },\n  "parts": [\n' + parts.map((p) => '    ' + JSON.stringify(p)).join(',\n') + '\n  ]\n}\n'; };

// -------------------------------------------------------------------- Drafts

// Half-rate copy of our own sound, so both sides pass through the same ears.
function halve(data) {
  const N = 31, taps = Array.from({ length: N }, (_, i) => { const x = i - 15; return (x ? Math.sin(Math.PI * x * 0.48) / (Math.PI * x) : 0.48) * (0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / N)); });
  const n = data.length >> 1, out = new Float32Array(n);
  for (let i = 0; i < n; i++) { let v = 0; for (let j = 0; j < N; j++) v += taps[j] * data[(2 * i + j - 15 + data.length) % data.length]; out[i] = v; }
  return out;
}
/** Measure a rendered loop the way the recording was measured, at the recording's level. */
export async function earsFor({ bars }) {
  const { SF } = await ears();
  return (data, { db: level, tops } = {}) => {
    const sig = halve(data), rms = Math.sqrt(sig.reduce((s, v) => s + v * v, 0) / sig.length), gain = level === undefined || !rms ? 1 : 10 ** (level / 20) / rms;
    for (let i = 0; i < sig.length; i++) sig[i] *= gain;
    Object.assign(SF.S, { bars, steps: bars * 16, n: sig.length });
    return unpack(heardText(SF.ears(sig, tops), 0));
  };
}
export const heardText = (e, level) => [`${e.tones} ${e.low} ${level}`, e.hits.low, e.hits.snare, e.hits.hat, e.hits.tune].join('|');

// A lane passes, or the maker signs for it by name and the user is told.
function verdictOf(doc, part, { lanes }) {
  const open = [], signed = [], hidden = [], scores = {};
  for (const [lane, l] of Object.entries(lanes)) {
    scores[lane] = l.right ?? 'hidden';
    if (l.state === 'hidden') hidden.push(lane);
    if (l.state !== 'wrong' && l.state !== 'unsure') continue;
    if (doc.accept?.[part.label + '/' + lane]) signed.push(lane); else open.push([lane, l]);
  }
  const line = ({ from, to, text }) => (/ at steps /.test(text) ? text : `steps ${from}-${to}: ${text}`);
  return {
    result: open.some(([, l]) => l.state === 'wrong') ? 'WRONG' : open.length ? 'NOT SURE' : 'PASS', scores,
    ...(open.length && { fix: open.flatMap(([lane, l]) => [`${lane}: ${l.state === 'wrong' ? 'wrong' : 'not sure'}, ${l.right ?? 0} of 1`, ...l.fix.slice(0, 6).map((f) => '  ' + line(f))]) }),
    ...(signed.length && { signed }), ...(hidden.length && { hidden }),
  };
}

export const stamp = (parts) => createHash('sha256').update(JSON.stringify(parts.map((p) => [p.display, p.defs, p.unit, p.tone]))).digest('hex').slice(0, 16);

/**
 * The whole job in one call: measure, draft, fit, judge, and save only what passes.
 * `source` is an audio file or the JSON copied from a page. Leave it out to try
 * again after editing projects/ID/remake.json.
 */
export async function makeSong(id, { source, title, map: fix, replace, whole, asBpm, at, bars } = {}) {
  assertSlug(id);
  const { hasStems, stemSong } = await import('./stems.mjs'), old = await readFile(path.join(PROJECTS_DIR, id, 'remake.json'), 'utf8').then(JSON.parse, () => null);
  if (source ? !whole && !/\.json$/.test(source) && await hasStems() : old?.stems) return stemSong(id, { source, title, replace, asBpm, bpm: fix?.bpm, at, bars });
  const dir = path.join(PROJECTS_DIR, id), file = path.join(dir, 'remake.json'), has = (name) => readFile(path.join(dir, name)).then(() => true, () => false);
  const known = await has('remake.json'); let map;
  if (source) {
    if (!replace && (known || await has('project.json'))) throw new Error(`projects/${id} already exists. Leave out the recording to continue it, choose a new name, or add --replace to start it again.`);
    let song;
    if (/\.json$/.test(source)) {
      song = JSON.parse(await readFile(source, 'utf8'));
      const { SF } = await ears(), bad = Object.entries(song.parts).filter(([, p]) => p.sum !== SF.sum(p)).map(([k]) => k);
      if (bad.length) throw new Error(`Section ${bad.join(', ')} was not copied exactly. Copy it again from SF.all().`);
    } else ({ map, song } = await listen(source, { map: fix ?? {} }));
    await mkdir(dir, { recursive: true });
    await writeFile(file, layout(draft(song, { id, title })));
  } else if (!known) throw new Error(`projects/${id}/remake.json does not exist. Give the recording: song ${id} RECORDING`);
  const { parts } = await remake(file, { fit: true }), doc = JSON.parse(await readFile(file, 'utf8'));
  const stops = parts.filter((p) => p.result !== 'PASS').map((p) => p.label + ': ' + (p.result ?? 'never measured'));
  if (doc.exact === false && !doc.accept?.loop) stops.unshift('loop: the recording never repeats exactly, so the notes are hints');
  if (doc.startSure === false && !doc.accept?.start) stops.unshift('start: bar one could be on another beat');
  const out = { ...(map && { heard: { bpm: map.bpm, bars: map.bars, start: map.start, order: map.order } }), parts, edit: `projects/${id}/remake.json` };
  if (stops.length) { delete doc.passed; await writeFile(file, layout(doc)); return { status: 'STOPPED, nothing saved', stops, ...out }; }
  await remake(file, { save: 'replace' });
  const saved = JSON.parse(await readFile(path.join(dir, 'project.json'), 'utf8'));
  await writeFile(file, layout({ ...doc, passed: stamp(saved.parts) }));
  return { status: 'PASSED and saved', project: id, ...(doc.accept && { tellTheUser: Object.entries(doc.accept).map(([k, why]) => `${k} is not proven: ${why}`) }), ...out };
}

// The page script runs as a plain function. A separate VM context makes every Math call slow.
async function ears() {
  const box = {};
  new Function('window', await readFile(new URL('../song-map.js', import.meta.url), 'utf8'))(box);
  return box;
}

/** Measure an audio file with the script that measures a playing page. */
export async function listen(file, options = {}) {
  const raw = await new Promise((done, fail) => {
    const out = [], ff = spawn('ffmpeg', ['-v', 'error', ...(options.from ? ['-ss', String(options.from)] : []), ...(options.seconds ? ['-t', String(options.seconds)] : ['-t', '420']), '-i', file, '-vn', '-ac', '2', '-ar', '24000', '-f', 'f32le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'inherit'] });
    ff.stdout.on('data', (b) => out.push(b)); ff.once('error', fail); ff.once('close', (code) => code ? fail(new Error('ffmpeg could not read ' + file)) : done(Buffer.concat(out)));
  });
  const all = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + (raw.length & ~7))), n = all.length / 2, box = await ears(), S = box.SF.S; S.L = new Float32Array(n); S.R = new Float32Array(n); S.M = new Float32Array(n); S.from = 0; S.done = true;
  for (let i = 0; i < n; i++) { S.L[i] = all[2 * i]; S.R[i] = all[2 * i + 1]; S.M[i] = (S.L[i] + S.R[i]) / 2; }
  const map = box.SF.map(options.map ?? {});
  return { map, song: JSON.parse(box.SF.all()) };
}

function chordLane(text, steps) {
  const chords = {}, words = []; let end = 0;
  for (const word of text.split(' ')) {
    const [time, list] = word.split(':'), [a, b] = time.split('-').map(Number), notes = list.split(',').map(Number);
    const key = Object.keys(chords).find((k) => chords[k].join() === notes.join()); let root = Number(key ?? notes[0]); while (!key && chords[root]) root++;
    chords[root] = notes; // Measured chords may overlap by a step. One lane plays them in turn.
    const from = Math.max(a + 0.1, end), to = round(Math.min(b, steps) - 0.05, 2);
    if (to - from < 0.25) continue;
    words.push(`${round(from, 2)}-${to}:${root}`); end = to;
  }
  return { notes: words.join(' '), chords };
}

const DRUMS = [['kick', 'low'], ['snare', 'snare'], ['hat', 'hat']];
function sameHits(a, b) {
  const list = (t) => (t ?? '').split(' ').filter(Boolean).map((w) => Number(w.split(':')[0])), x = list(a), y = list(b);
  const found = (p, q) => p.filter((u) => q.some((v) => Math.abs(u - v) < 0.35)).length;
  return found(x, y) + found(y, x) > 0.8 * (x.length + y.length);
}

/** Turn measurements into an editable remake with every section in place. */
export function draft(song, { id, title }) {
  // Clicks that may only be the attack of a tone are kept for the check, not played.
  const raw = song.parts, sure = (text) => text?.split(' ').filter((w) => w.split(':').length < 3).join(' ') || undefined;
  song = { ...song, parts: Object.fromEntries(Object.entries(raw).map(([k, p]) => [k, { ...p, low: sure(p.low), snare: sure(p.snare), hat: sure(p.hat) }])) };
  const names = [...new Set(song.order.split(' '))].filter((k) => song.parts[k]), bed = song.parts[song.bed] ?? song.parts[names[0]], tracks = {}, own = {};
  // Short high notes in the bass table are drum tones.
  const low = (text) => text.split(' ').filter((n) => { const [a, b, m] = n.split(/[-:]/).map(Number); return m < 49 || b - a >= 2; }).join(' ');
  if (bed.bass) tracks.bass = { kit: 'bass', notes: low(bed.bass) };
  for (const [name, key] of DRUMS) if (bed[key]) tracks[name] = { kit: name, hits: bed[key] };
  const drums = Object.keys(tracks).filter((id) => id !== 'bass');
  for (const k of names) {
    const p = song.parts[k], q = k.toLowerCase(), o = own[k] = {};
    if (p.lead) tracks[o.lead = 'lead_' + q] = { kit: 'glide', notes: p.lead, levels: p.levels, partials: p.tone.split(' ').map((g, i) => [i + 1, Math.max(0.01, Number(g))]), boost: 5 };
    if (p.chords) tracks[o.chords = 'chords_' + q] = { kit: 'chords', ...chordLane(p.chords, song.bars * 16) };
    // A section shares the main beat's drums only where it really plays them.
    if (p !== bed) for (const [name, key] of DRUMS) {
      if (!p[key]) continue;
      if (sameHits(p[key], bed[key])) (o.hits ??= []).push(name);
      else { tracks[name + '_' + q] = { kit: name, hits: p[key] }; (o.hits ??= []).push(name + '_' + q); }
    }
    if (p.bass && low(p.bass) && p !== bed) tracks[o.bass = 'bass_' + q] = { kit: 'bass', notes: low(p.bass) };
  }
  const base = own[song.bed] ?? {};
  const parts = names.map((k) => {
    const p = song.parts[k], o = own[k], main = p === bed;
    const use = p.alone && !main ? [o.lead, o.chords, o.bass, ...o.hits ?? []] : [o.lead ?? base.lead, o.bass ?? 'bass', ...(main ? drums : o.hits ?? []), base.chords, o.chords];
    return { label: 'Section ' + k, use: [...new Set(use.filter((id) => tracks[id]))], ref: p.ref, ...(p.heard && { heard: [p.heard, ...['low', 'snare', 'hat', 'tune'].map((key) => raw[k][key] ?? '')].join('|') }) };
  });
  return { id, title: title ?? id, bpm: Math.abs(song.bpm - Math.round(song.bpm)) < 0.1 ? Math.round(song.bpm) : song.bpm, bars: song.bars, order: song.order, bed: song.bed, fresh: true, ...(song.exact !== undefined && { exact: song.exact, startSure: song.startSure }), tracks, parts };
}
