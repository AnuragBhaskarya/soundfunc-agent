// The first draft, corrected by ear. It plays its own version, measures it like the
// recording and moves every note and hit towards what the recording has.
const HARMONIC = [12, 19, 24, 28, 31, 34, 36];
const r2 = (v) => Math.round(v * 100) / 100;
const circle = (a, b, n) => Math.min(Math.abs(a - b), n - Math.abs(a - b));
/** Hits close to the grid belong on it. Real swing and flams stay where they are. */
export const snap = (at, steps) => (Math.abs(at - Math.round(at)) < 0.22 ? Math.round(at) % steps : r2(at));

// Tones that are not just overtones of a stronger tone below them. The loudest upper tone is always real to a listener.
function roots(row, low) {
  const found = row.filter((v) => v !== null), strength = (v) => (row.indexOf(v) % 3), bass = (v) => low !== null && v <= 60 && [11, 12, 13, 18, 19, 20, 23, 24, 25, 27, 28, 29, 31, 34, 36, 38].includes(v - low);
  return found.filter((v) => v === row[3] || (!bass(v) && !found.some((w) => HARMONIC.includes(v - w) && (w < 61 ? strength(w) < 2 : strength(w) <= strength(v))))).sort((a, b) => a - b);
}
const strikes = (rec, k) => rec.hits.tune.some(([at, db]) => db > -14 && circle(at, k, rec.steps) < 0.35);
/** The loudest upper tone at every step, as notes. */
export function tuneRows(rec) {
  const out = [];
  rec.tones.forEach((row, k) => { const q = row[3], last = out.at(-1); if (q === null) return; if (last && last.to === k && last.q === q && !strikes(rec, k)) last.to = k + 1; else out.push({ from: k, to: k + 1, q }); });
  return out.filter((n, i) => n.to - n.from > 1 || strikes(rec, n.from) || rec.steps < 17 || out[i - 1]?.q === n.q || out[i + 1]?.q === n.q);
}
/** The chord under the lead at every step, leaving out what the lead already plays. */
function chordSteps(rec, lead) {
  const rows = rec.tones.map((row, k) => { const own = lead[k]; return roots(row, rec.low[k]).filter((v) => own === undefined || (v !== own && !HARMONIC.includes(v - own))); });
  // A tone heard once, next to nothing similar, is a flicker.
  return rows.map((row, k) => row.filter((v) => rows[k - 1]?.includes(v) || rows[k + 1]?.includes(v)));
}
/** Tones the recording has and we do not are played. Tones only we have are dropped. */
export function mendChords(steps, rec, own, lead) {
  const lasts = (k, v) => rec.tones[k - 1]?.includes(v) || rec.tones[k + 1]?.includes(v);
  return steps.map((row, k) => {
    const want = rec.tones[k], have = own.tones[k];
    return [...new Set([...row.filter((v) => want.includes(v) || !have.includes(v)), ...want.filter((v) => v !== null && v !== lead[k] && !HARMONIC.includes(v - lead[k]) && !have.includes(v) && lasts(k, v))])].sort((a, b) => a - b);
  });
}
/** Steps as one lane of held chords and stabs. */
function chordLane(steps, rec) {
  const chords = [], table = {}, keys = {};
  steps.forEach((row, k) => { const last = chords.at(-1); if (!row.length) return; if (last && last.to === k && last.key === row.join() && !strikes(rec, k)) last.to = k + 1; else chords.push({ from: k, to: k + 1, key: row.join(), notes: row }); });
  if (!chords.length) return null;
  const notes = chords.map((c) => { let root = keys[c.key]; if (root === undefined) { root = c.notes[0]; while (table[root]) root++; keys[c.key] = root; table[root] = c.notes; } return `${c.from}-${r2(c.to - 0.06)}:${root}`; }).join(' ');
  const short = chords.map((c) => c.to - c.from).sort((a, b) => a - b)[chords.length >> 1] <= 4;
  return { kit: 'chords', notes, chords: table, ...(short && { attackMs: 5, scoop: 0, vibrato: 0, room: 0.25 }) };
}
/** One chord change fewer: the two touching neighbours that are most alike become one. */
export function calm(lane) {
  const notes = lane.notes.split(' ').map((w) => { const [time, root] = w.split(':'), [a, b] = time.split('-').map(Number); return { a, b, root }; });
  let best = null;
  for (let i = 1; i < notes.length; i++) {
    const [x, y] = [notes[i - 1], notes[i]], p = lane.chords[x.root], q = lane.chords[y.root], same = p.filter((v) => q.includes(v)).length / new Set([...p, ...q]).size;
    // A repeated chord is struck again on purpose.
    if (y.a - x.b > 0.1 || same === 1) continue;
    const cost = (1 - same) * Math.min(x.b - x.a, y.b - y.a); if (!best || cost < best.cost) best = { i, cost };
  }
  if (!best) return null;
  const [x, y] = [notes[best.i - 1], notes[best.i]]; notes.splice(best.i - 1, 2, { a: x.a, b: y.b, root: x.b - x.a >= y.b - y.a ? x.root : y.root });
  return { ...lane, notes: notes.map((n) => `${n.a}-${n.b}:${n.root}`).join(' '), chords: Object.fromEntries(Object.entries(lane.chords).filter(([root]) => notes.some((n) => n.root === root))) };
}
/** Tones above middle C get their own lane, so they get their own level. */
export const chordLanes = (steps, rec) => ({ chords: chordLane(steps.map((r) => r.filter((v) => v < 61)), rec), high: chordLane(steps.map((r) => r.filter((v) => v >= 61)), rec) });
export function bassRows(rec) {
  const hit = (x, w, db = -13) => rec.hits.low.some(([at, level]) => level > db && circle(at, x, rec.steps) < w), out = [];
  rec.low.forEach((q, k) => { const last = out.at(-1); if (q === null) return; if (last && last.to === k && last.q === q && !hit(k, 0.35)) last.to = k + 1; else out.push({ from: k, to: k + 1, q }); });
  // The attack of a kick hides the first step of the bass under it.
  out.forEach((n, i) => { const free = n.from - (out[i - 1]?.to ?? 0); if (free > 0 && hit(n.from - 1, 0.45)) n.from--; });
  // A lone step is the pitch of a kick, not a bass note.
  return out.filter((n, i) => n.to - n.from > 1 || out[i - 1]?.to === n.from && out[i - 1].q === n.q || out[i + 1]?.from === n.to && out[i + 1].q === n.q);
}

const words = (text) => (text ?? '').split(' ').filter(Boolean).map((w) => w.split(':').map(Number));
const hitText = (list) => list.sort((a, b) => a[0] - b[0]).filter(([at], i, all) => !i || at - all[i - 1][0] > 0.3).map(([at, db]) => `${at}:${Math.round(db * 2) / 2}`).join(' ');

/** Fresh lanes for one section straight from its measurement. */
export function firstLanes(rec, lead) {
  const lanes = {};
  if (!lead) { const tune = tuneRows(rec); if (tune.length) { lead = tune.map((n) => [n.from, n.to, n.q]); lanes.lead = { kit: 'glide', notes: tune.map((n) => `${n.from}-${r2(n.to - 0.05)}:${n.q}`).join(' '), boost: 5 }; } }
  const line = []; for (const [a, b, m, , bend = 0] of lead ?? []) for (let k = Math.floor(a); k < b; k++) line[k] = Math.round(m + bend);
  const steps = chordSteps(rec, line), bass = bassRows(rec);
  const { chords, high } = chordLanes(steps, rec); if (chords) lanes.chords = chords; if (high) lanes.high = high;
  if (bass.length > 1 || bass[0]?.to - bass[0]?.from > 2) lanes.bass = { kit: 'bass', notes: bass.map((n) => `${n.from}-${r2(n.to - 0.04)}:${n.q}`).join(' ') };
  for (const [name, key] of [['kick', 'low'], ['snare', 'snare'], ['hat', 'hat']]) {
    const list = rec.hits[key].filter(([, db, click]) => click === undefined && db > (key === 'low' ? -20 : -17)).map(([at, db]) => [snap(at, rec.steps), db]);
    if (list.length && rec.hits[key].some(([, db]) => db > -13)) lanes[name] = { kit: name, hits: hitText(list) };
  }
  return { lanes, steps, line };
}

/** A hat reaches down into the snare's range. Only a hit near the loudest snare is one of its own. */
export const snares = (rec) => { const sure = rec.hits.snare.filter((h) => h.length < 3), top = Math.max(...sure.map(([, db]) => db)); return sure.filter(([at, db]) => db > top - 8 || !rec.hits.hat.some(([x]) => circle(at, x, rec.steps) < 0.3)); };

/** Move every drum hit towards the strength the recording has there. */
export function nudge(track, rec, own, steps) {
  const wide = own === undefined ? 0.45 : 0.6, at = (list, x) => list.filter(([b]) => circle(x, b, steps) < wide).sort((a, b) => b[1] - a[1])[0]?.[1];
  const next = words(track.hits).map(([x, db = 0]) => { const want = at(rec, x), have = at(own, x); return want === undefined ? null : [x, db + (have === undefined ? 4 : Math.max(-6, Math.min(6, 0.8 * (want - have))))]; }).filter(Boolean);
  for (const [x, db, click] of rec) if (click === undefined && db > -13 && !next.some(([b]) => circle(x, b, steps) < 0.45)) next.push([snap(x, steps), db]);
  if (!next.length) return null;
  // The lane's own level carries the shift. Hits are written below the loudest.
  const top = Math.max(...next.map(([, db]) => db));
  return { shift: top, hits: hitText(next.map(([x, db]) => [x, Math.max(-20, db - top)])) };
}
