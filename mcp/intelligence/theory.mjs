// Pitch arithmetic is in MIDI. Only the recipe boundary accepts Soundfunc offsets.
import { parseNoteToken, semiToNote } from '../lib/composer.mjs';

export const modes = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  harmonic_minor: [0, 2, 3, 5, 7, 8, 11],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  minor_pentatonic: [0, 3, 5, 7, 10],
  whole_tone: [0, 2, 4, 6, 8, 10],
};
export const mod = (n, d = 12) => ((n % d) + d) % d;
export const name = (m) => semiToNote(m - 53);
export const tokens = (v) => (typeof v === 'string' ? v.trim().split(/\s+/) : v);
export function midi(t) {
  const p = parseNoteToken(t);
  if (p.kind !== 'note') throw new Error('Expected a pitched note: ' + t);
  return 53 + p.semi;
}
export function scale(key) {
  const [root, mode, ...rest] = key.trim().toLowerCase().split(/\s+/);
  if (rest.length || !Object.hasOwn(modes, mode) || !/^([a-g])([#b♯♭]?)$/.test(root))
    throw new Error('Use a key like D harmonic_minor or A dorian');
  const steps = modes[mode],
    tonic = 60 + mod(midi(root + '4'));
  const pitch = (i) => tonic + steps[mod(i, steps.length)] + 12 * Math.floor(i / steps.length);
  // Stack diatonic thirds in heptatonic modes. For symmetric and pentatonic
  // scales use a nearby third and fifth from the scale instead.
  const chord = (i) =>
    steps.length === 7 ? [i, i + 2, i + 4].map(pitch) : [0, 4, 7].map((d) => nearest(steps, pitch(i) + d));
  return { pitch, chord, tonic, steps: steps.map((n) => n + tonic), mode };
  function nearest(pool, target) {
    return closest(
      pool.map((n) => n + tonic),
      target,
    );
  }
}
export function closest(pitches, target) {
  return pitches
    .map((p) => p + 12 * Math.round((target - p) / 12))
    .sort((a, b) => Math.abs(a - target) - Math.abs(b - target))[0];
}
// Compare inversions in the same register, keeping adjacent voices apart.
export function voiceLead(triad, last = [53, 57, 60]) {
  const options = [];
  for (let i = 0; i < 3; i++) {
    const v = triad.slice(i).concat(triad.slice(0, i).map((p) => p + 12));
    for (let b = closest([v[0]], last[0]) - 12; b <= last[0] + 12; b += 12)
      options.push(v.map((p) => b + p - v[0]));
  }
  const cost = (v) => v.reduce((s, p, i) => s + (p - last[i]) ** 2, 0);
  return options.sort((a, b) => cost(a) - cost(b))[0];
}
export function events(part) {
  if (![1, 2, 3, 4].includes(part.bars)) throw new Error('Expected 1–4 bars');
  if (part.roll && (!Number.isInteger(part.roll.length) || part.roll.length < 1))
    throw new Error('Invalid roll length');
  if (part.roll) {
    const out = [];
    for (let base = 0; base < part.bars * 16; base += part.roll.length)
      for (const [t, d, p] of part.roll.notes) out.push([base + t, p, d]);
    return out.sort((a, b) => a[0] - b[0]);
  }
  const cell = tokens(part.melody),
    out = [],
    width = part.subdiv === '16th' ? 1 : 2;
  for (let t = 0; t < 16 * part.bars; t += width) {
    const v = parseNoteToken(cell[(t / width) % cell.length]);
    if (v.kind === 'note') out.push([t, 53 + v.semi, width]);
    if (v.kind === 'hold' && out.length) out.at(-1)[2] += width;
  }
  return out;
}
export function inferKey(notes) {
  const weights = new Float64Array(12);
  for (const [i, [t, p, d]] of notes.entries())
    weights[mod(Math.round(p))] +=
      Math.sqrt(d) *
      (1 + (t % 4 === 0 ? 0.4 : 0) + (i === 0 ? 0.6 : 0) + (i === notes.length - 1 ? 0.35 : 0));
  const options = [];
  for (let root = 0; root < 12; root++)
    for (const [mode, steps] of Object.entries(modes).slice(0, 7)) {
      const score = steps.reduce(
        (s, p) => s + weights[mod(p + root)] * (p === 0 ? 1.4 : p === 7 ? 1.13 : 1),
        0,
      );
      options.push({ score, key: name(60 + root).slice(0, -1) + ' ' + mode });
    }
  return options
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
    .map((v) => v.key);
}
// Compare sequences of pitch intervals and inter-onset distances. Use a
// set so a short cell repeated many times cannot swamp the comparison.
export function signature(notes) {
  const result = [];
  for (let i = 1; i < notes.length; i++)
    result.push([notes[i][0] - notes[i - 1][0], notes[i][1] - notes[i - 1][1]].join('/'));
  return [
    ...new Set(
      result
        .map((v, i) => result.slice(i, i + Math.min(3, result.length)).join(','))
        .slice(0, Math.max(1, result.length - 2)),
    ),
  ];
}
export function similarity(a, b) {
  const other = b instanceof Set ? b : new Set(b);
  if (!a.length || !other.size) return 0;
  let matches = 0;
  for (const x of a) if (other.has(x)) matches++;
  return (2 * matches) / (a.length + other.size);
}
export function phrase(part) {
  const notes = events(part),
    pitches = notes.map((n) => n[1]);
  if (!notes.length) return { attacks: 0 };
  const gaps = notes.map(([t, , d], i) => (notes[i + 1]?.[0] ?? part.bars * 16) - t - d);
  const offbeats = notes.filter(([t]) => t % 4).length;
  return {
    attacks: notes.length,
    offbeats,
    range: [name(Math.min(...pitches)), name(Math.max(...pitches))],
    longestRest16: Math.max(notes[0][0], ...gaps),
    leaps: notes.filter(([, p], i) => i && Math.abs(p - pitches[i - 1]) > 10).length,
  };
}
