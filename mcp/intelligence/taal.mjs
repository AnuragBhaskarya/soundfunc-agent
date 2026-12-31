// Pulse evidence in quarter-note beats. Independent of key and tempo.
// Compare bar shapes at a tolerant resolution while retaining exact event times.
import { offsetMs } from '../../performance.js';
import { events } from './theory.mjs';

const round = (n) => Math.round(n * 1000) / 1000;
const melodic = (t) => ['reed', 'bell', 'gliss', 'cowbell', 'pluck', 'rawSaw'].includes(t.instrument);
const onset = (track, n, bpm) => n[0] + (offsetMs(track, n[0], n[4]) * bpm) / 60000;

export function timing(onsets, bars) {
  const rows = Array.from({ length: bars }, () => []);
  for (const t of onsets) {
    const bar = Math.floor(t / 4);
    if (rows[bar]) rows[bar].push(t - bar * 4);
  }
  const active = rows.filter((r) => r.length);
  if (!active.length) return;
  // One-to-one matches within 1/8 of a beat. Empty bars are deliberate space.
  function similarity(a, b) {
    let j = 0,
      matches = 0;
    for (const x of a) {
      while (j < b.length && b[j] < x - 0.125) j++;
      if (j < b.length && Math.abs(b[j] - x) <= 0.125) {
        matches++;
        j++;
      }
    }
    return (2 * matches) / (a.length + b.length);
  }
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const anchor = mean(active.map((r) => Number(r[0] <= 0.125)));
  const recall = (k) =>
    mean(rows.slice(k).flatMap((r, i) => (r.length && rows[i].length ? [similarity(r, rows[i])] : [])));
  const result = { downbeat: round(anchor), repeat: null };
  if (active.length > 1) {
    const values = [recall(1)];
    if (bars >= 4) values.push(recall(2)); // allow call and answer
    const valid = values.filter(Number.isFinite);
    if (valid.length) result.repeat = round(Math.max(...valid));
  }
  return result;
}

export function phraseTiming(p) {
  return timing(
    events(p).map((n) => n[0] / 4),
    p.bars,
  );
}

// Small tie-breaker only for exposed original hooks. Repeated syncopation
// can carry its own pulse. No grid snapping and no penalties for rests.
export function timingBonus(sections, brief) {
  if (brief.motif || brief.pulse === 'free') return 0;
  if (!brief.pulse && /syncopat|polyrhythm|free.time|rubato|off.?beat|experimental/i.test(brief.mood))
    return 0;
  let sum = 0,
    count = 0;
  for (const p of sections) {
    if (p.bass || p.hats?.length || p.snares?.length) continue;
    const t = phraseTiming(p);
    if (t?.repeat == null) continue;
    sum += 0.12 * t.repeat + 0.06 * t.downbeat;
    count++;
  }
  return count ? ((brief.pulse === 'steady' ? 2 : 1) * sum) / count : 0;
}

export function dawTiming(score, trackId) {
  const track = trackId ? score.tracks.find((t) => t.id === trackId) : score.tracks.find(melodic);
  if (!track) return;
  const times = track.notes.map((n) => onset(track, n, score.bpm));
  return { track: track.id, ...timing(times, score.bars) };
}

// Explicit timing-only fork. One array per bar, including [] for rests.
// Preserve gate fractions so a late note cannot run into the following one.
export function placeNotes(score, { track, doubles = [], bars }) {
  const ids = [track, ...doubles];
  if (new Set(ids).size !== ids.length || bars.length !== score.bars)
    throw Error('Use distinct track IDs and one onset list per bar.');
  const tracks = ids.map((id) => score.tracks.find((t) => t.id === id));
  if (tracks.some((t) => !t || !melodic(t))) throw Error('Choose an existing melodic track and its doubles.');
  const src = tracks[0].notes,
    end = 4 * score.bars;
  const to = bars.flatMap((row, i) => row.map((t) => 4 * i + t));
  if (to.length !== src.length || to.some((t, i) => i && t <= to[i - 1]))
    throw Error('Supply one increasing onset per existing note, in beats from each bar start.');
  for (const t of tracks) {
    if (t.notes.length !== src.length || t.notes.some((n, i) => n[0] !== src[i][0]))
      throw Error('Doubles must share written attacks with the lead.');
  }
  for (const t of tracks) {
    const old = t.notes;
    const starts = old.map((n, i) => onset(t, [to[i], ...n.slice(1)], score.bpm));
    t.notes = old.map((note, i) => {
      const gap = (old[i + 1] ? onset(t, old[i + 1], score.bpm) : end) - onset(t, note, score.bpm);
      const next = (starts[i + 1] ?? end) - starts[i];
      if (!(gap > 0 && next > 0)) throw Error('Check swing and offsets. Attacks must stay ordered.');
      return [to[i], note[1] * (next / gap), ...note.slice(2)];
    });
  }
}
