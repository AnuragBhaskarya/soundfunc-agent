import { events, mod, name, midi } from './theory.mjs';

const pick = (a, rng) => a[Math.floor(rng() * a.length)];
const ordered = (a) => [...a].sort((a, b) => a - b);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Rotating the attack sequence makes the same count yield both
// downbeat and pickup figures. Reserve a pocket for the half-time backbeat.
function rhythm(width, count, offset, mode, b, rng) {
  const slots = new Set();
  const phonk = b.styleBase === 'phonk';
  const reserve = phonk ? width / 2 : -1;
  function add(t) {
    t = mod(t, width);
    while (slots.has(t) || t === reserve) t = (t + 1) % width;
    slots.add(t);
  }
  if (mode === 'echo') {
    const distance = Math.max(1, Math.round((width * 3) / 16));
    for (let i = 0; i < count; i++) add(offset + (Math.floor(i / 2) * width) / 2 + (i % 2) * distance);
  } else if (mode === 'pickup') {
    add(offset);
    add(offset + Math.round(width * 0.375));
    if (count > 2) add(width - 1);
    while (slots.size < count) add(Math.floor(rng() * width));
  } else {
    for (let i = 0; i < count; i++) add(offset + Math.floor((i * width) / count));
  }
  return ordered(slots);
}

// Each cell has an anchor and a defining interval. The return is recognisable
// even when the answer changes its last pitch, timing, or length.
export function composeHook(b, p, art, rng, index) {
  const { density, complexity, bounce, maxNotes, variation, motion } = art;
  const width = b.subdiv === '16th' ? 16 : 8;
  const form = ['echo', 'pickup', 'rotation', 'pedal'][index % 4];
  const count = clamp(Math.round(8 * density + rng() * 1.8 - 0.9), 2, width === 8 ? 6 : 8);
  const delay = rng() < (p.delay ?? 0.16 + 0.65 * bounce);
  const offset = delay ? pick(width === 16 ? [1, 2, 3] : [1, 1, 2], rng) : 0;
  let hits = rhythm(width, count, offset, form, b, rng);
  if (art.phrasing && width === 16 && index % 3 !== 2) {
    // Weighted sampling without replacement. Retain some unfamiliar rhythms.
    hits = ordered(
      art.phrasing.accent
        .map((weight, t) => ({ t, cost: -Math.log(1 - rng()) / (0.12 + weight) }))
        .filter((e) => b.styleBase !== 'phonk' || e.t !== 8)
        .sort((a, c) => a.cost - c.cost)
        .slice(0, count)
        .map((e) => e.t),
    );
  }
  const fifth = p.scale.steps.length === 5 ? 3 : 4;
  const anchor = pick([0, 0, 2, fifth], rng);
  // A neighbour pulls back to the anchor. A leap is answered by a
  // step in the other direction. Work in scale degrees, including the low side.
  const color = p.wide
    ? anchor === fifth
      ? 0
      : fifth
    : pick(
        [anchor + 1, anchor - 1, 2, fifth, -2].filter((d) => d !== anchor),
        rng,
      );
  const resolution = Math.abs(color - anchor) > 1 ? color + Math.sign(anchor - color) : anchor;
  const degrees = [anchor, color, resolution, 0, 2, -1, fifth, 1, -2];
  const palette = [...new Set(degrees)].slice(0, maxNotes).map((d) => name(p.scale.pitch(d)));
  const [home, contrast = home, reply = contrast] = palette;
  const resolved = palette.includes(name(p.scale.pitch(resolution))) ? name(p.scale.pitch(resolution)) : home;
  const contour = pick(
    [
      [home, contrast, resolved, reply],
      [home, home, contrast, resolved],
      [home, contrast, reply, contrast],
    ],
    rng,
  );
  const cell = hits.map((_, i) =>
    i === 1 && count === 2 ? contrast : i < 4 ? contour[i] : pick(palette, rng),
  );
  const change = pick(
    motion === 'notes' ? ['length', 'answer', 'anticipate', 'gap'] : ['answer', 'anticipate', 'gap'],
    rng,
  );
  const landing = pick([home, contrast, reply], rng);
  const melody = [];
  for (let bar = 0; bar < b.bars; bar++) {
    let row = hits.map((t, i) => [t, cell[i]]);
    let hold = motion !== 'notes' ? width / 2 : form === 'pedal' ? width / 4 : 1;
    if (art.phrasing && width === 16 && form !== 'pedal')
      hold = Math.max(1, Math.round(art.phrasing.gate + rng() - 0.5));
    const answer = variation > 0 && bar > 0 && (bar === b.bars - 1 || (bar % 2 && rng() < variation));
    if (answer) {
      const end = row.at(-1);
      if (change === 'gap' && count > 2) row.pop();
      else if (
        change === 'anticipate' &&
        end[0] - row.at(-2)[0] > 1 &&
        !(b.styleBase === 'phonk' && end[0] - 1 === width / 2)
      )
        end[0]--;
      else if (change === 'length') hold = width / 2;
      else end[1] = landing === end[1] ? (end[1] === home ? contrast : home) : landing;
    }
    // Preserve the accented call and let its answer breathe across two bars.
    if (b.native && variation && bar % 2 && index % 3 === 0 && row.length > 1) {
      row = row.slice(0, Math.max(2, row.length - 1));
      const first = row[0][0],
        last = row.at(-1);
      if (last[0] < width - 2 && last[0] + 1 !== width / 2) last[0]++;
      last[1] = bar === b.bars - 1 ? home : contrast;
      if (last[0] > first + 1) hold = Math.max(2, hold);
    }
    if (bar === 2 && b.bars === 4 && rng() < variation) {
      // Keep the opening rhythm as a cue and invert only the response.
      row = row.map(([t, n], j) => [t, j === 0 ? n : n === home ? contrast : home]);
      if (row.length > 3 && complexity < 0.45) row.splice(1, 1);
    }
    // A long answering articulation should leave space before the
    // loop restarts. Keep a final breath even on a one-pitch hook.
    const notes = Array(width).fill('R');
    for (const [i, [t, n]] of row.entries()) {
      notes[t] = n;
      const gap = (row[i + 1]?.[0] ?? width) - t;
      const length =
        motion !== 'notes' || art.connected
          ? gap
          : Math.min(
              gap,
              hold,
              bar === b.bars - 1 && i === row.length - 1 && variation > 0 ? Math.max(1, gap - 1) : gap,
            );
      for (let j = 1; j < length; j++) notes[t + j] = '=';
    }
    melody.push(...notes);
  }
  return { melody, form };
}

export function groove(b, p, part, harmony, art, rng) {
  const notes = events(part);
  const attacks = new Set(notes.map(([t]) => t));
  const hits = [],
    roots = [],
    snares = [],
    hats = [];
  const genre = b.styleBase,
    hard = genre === 'hardtekk',
    phonk = genre === 'phonk';
  const kickPlan = b.native
    ? null
    : pick(
        [
          [0, 3, 6],
          [0, 2.5, 5.5],
          [0, 3.5, 6.5],
          [0, 1.5, 5],
        ],
        rng,
      );
  const fill =
    hard && b.energy > 0.7
      ? pick([3.5, 5.5, 7.5, 7.5].filter((t) => !attacks.has((b.bars - 1) * 16 + t * 2)).concat(7.5), rng)
      : 7.5;
  const snare = pick([false, true, false], rng);
  const skip = pick([1, 3, 5, 7], rng);
  for (let i = 0; i < b.bars; i++) {
    const last = i === b.bars - 1;
    const space = (t) => !attacks.has(i * 16 + 2 * t);
    let rhythm = [...p.accents];
    if (phonk || genre === 'drill') {
      if (phonk && kickPlan) rhythm = [...kickPlan];
      if (b.native) {
        // Space the response around exposed notes and the next downbeat.
        const pocket = (lo, hi, target) =>
          Array.from({ length: 1 + 2 * (hi - lo) }, (_, j) => lo + j / 2)
            .map((t) => [
              t,
              rng() +
                0.48 * Number(space(t)) -
                0.21 * Math.abs(target - t) +
                art.bounce * 0.3 * Number(t % 1 !== 0),
            ])
            .sort((a, c) => c[1] - a[1])[0][0];
        // Anchor the response in the preceding bar. Variation controls
        // whether the bass answers a new gap or repeats its own accent.
        const prior = hits.filter((t) => t >= (i - 1) * 8).map((t) => t - (i - 1) * 8);
        const answer = (lo, hi, j) => {
          const old = prior[j];
          if (old >= lo && old <= hi && rng() > art.variation) return old;
          return pocket(lo, hi, old ?? (lo + hi) / 2);
        };
        rhythm = [0, answer(1, 3.5, 1), answer(4.5, 7, 2)];
      }
      // Search the lead gaps near the answer, keeping the pickup and
      // downbeat fixed. A syncopated hit must not swallow beat three.
      const gaps = [2, 2.5, 3, 3.5, 4.5, 5, 5.5].filter((t) => t <= rhythm[2] - 1 && space(t));
      if (!b.native && gaps.length && (!space(rhythm[1]) || rng() < art.bounce * 0.6))
        rhythm[1] = pick(gaps, rng);
      if (last && b.energy < 0.55) rhythm.pop();
      if (phonk) {
        snares.push(i * 8 + 4);
        if (snare && i % 2) snares.push(i * 8 + 7);
      }
    }
    if (b.native && hard && i % 2 && rng() < art.variation) {
      // A delayed response leaves the bar's anchor intact.
      const open = rhythm.filter((t) => t > 0 && t < 7 && space(t + 0.5) && !rhythm.includes(t + 0.5));
      if (open.length) rhythm[rhythm.indexOf(pick(open, rng))] += 0.5;
    }
    if (last && b.energy > 0.7) rhythm.push(fill);
    if (phonk || hard) {
      for (const t of [1, 3, 5, 7]) {
        if ((t === skip && i % 2 === 0) || snares.includes(i * 8 + t)) continue;
        if (space(t) || (b.energy > 0.64 && rng() < 0.48)) hats.push(i * 8 + t);
      }
      if (last && b.energy > 0.62 && !rhythm.includes(7.5)) hats.push(i * 8 + 7.5);
    }
    for (const t of ordered(new Set(rhythm))) {
      hits.push(i * 8 + t);
      const root = harmony[i].root;
      const next = harmony[(i + 1) % b.bars].root;
      roots.push(t >= 7 || (hard && t === 6 && space(t) && rng() < 0.4) ? next : root);
    }
  }
  return {
    bass: {
      hits,
      roots,
      cycle: b.bars * 8,
      sustain: hard ? 0.82 + 0.09 * art.bounce : 0.87 - 0.17 * b.energy,
    },
    ...(snares.length && { snares }),
    ...(hats.length && { hats }),
  };
}

function texture(part) {
  const rack = part.rack;
  const lead = rack?.lead ?? part.lead?.kind ?? part.sounds?.[0] ?? 'plain';
  const bass = rack?.bass?.instrument ?? part.bass?.voice ?? 'none';
  return {
    leadColor: lead,
    bassColor: typeof bass === 'string' ? bass : 'custom',
    ...(rack && {
      kickDensity: (rack.kick?.hits?.length ?? 0) / (8 * part.bars),
      kickDrive: rack.kick?.drive ?? 0,
      kickGate: rack.kick?.gate ?? 0,
      subGate: rack.sub?.gate ?? 0,
      grit: rack.saw?.drive ?? rack.bass?.drive ?? 0,
      delay: rack.delay ?? 0,
      rebound: (rack.kick?.vibrato ?? 0) / 5,
      sawLevel: rack.saw ? 1 : 0,
    }),
  };
}
export function features(part) {
  const notes = events(part);
  const pitches = new Set(notes.map((n) => n[1]));
  const perBar = Array.from({ length: part.bars }, () => []);
  let off = 0,
    held = 0,
    clash = 0;
  for (const [t, n, d] of notes) {
    if (t % 4) off++;
    held += d;
    perBar[Math.floor(t / 16)]?.push([t % 16, n, d]);
  }
  const first = perBar[0];
  let recall = 0,
    changed = 0;
  for (const row of perBar.slice(1)) {
    const common = first.filter(([t, n]) => row.some(([s, m]) => s === t && m === n)).length;
    recall += (2 * common) / Math.max(1, row.length + first.length);
    if (JSON.stringify(row) !== JSON.stringify(first)) changed++;
  }
  const cycle = part.bass?.cycle ?? part.bars * 8;
  const kicks = [];
  if (cycle > 0 && Number.isInteger(cycle))
    for (let start = 0; start < part.bars * 8; start += cycle)
      for (const h of part.bass?.hits ?? []) kicks.push(start + h);
  if (part.rack) kicks.splice(0, kicks.length, ...(part.rack.kick?.hits ?? []));
  for (const hit of kicks) if (notes.some(([t]) => t === hit * 2)) clash++;
  const frac = (n, d) => Number((n / Math.max(1, d)).toFixed(3));
  return {
    ...texture(part),
    pitches: pitches.size,
    density: frac(notes.length, 8 * part.bars),
    offbeat: frac(off, notes.length),
    silence: frac(Math.max(0, 16 * part.bars - held), 16 * part.bars),
    recall: frac(recall, part.bars - 1),
    variation: frac(changed, part.bars - 1),
    overlap: frac(clash, kicks.length),
    lowDensity: frac(kicks.length, part.bars * 8),
    lowSyncopation: frac(kicks.filter((t) => t % 2).length, kicks.length),
    lowTail: part.bass?.sustain ?? 0,
    hatDensity: frac(part.hats?.length ?? 0, part.bars * 8),
  };
}

// All terms are bounded and represent preferences, never pass/fail tests.
export function musicalScore(part, art, summary, fit, nearest, preferences) {
  const f = features(part);
  const targetRest = art.motion === 'notes' ? 0.52 - 0.36 * art.complexity : 0.1;
  const identity = part.bars === 1 ? 0 : 0.84 * f.recall - 0.46 * Math.abs(f.variation - art.variation);
  const answer = part.bass?.hits?.length ? -0.46 * Math.abs(f.overlap - 0.2) : 0;
  const sparse = art.motion !== 'notes' || art.maxNotes === 1 || f.pitches > 1 ? 0 : -0.42;
  const distance = Math.abs(f.density - art.density) + 0.35 * Math.abs(f.silence - targetRest);
  const accent = 0.56 * Math.abs(f.offbeat - (0.24 + 0.6 * art.bounce));
  const seam = events(part);
  const loop = Math.abs(seam[0][1] - seam.at(-1)[1]);
  const axes = {
    hook: ['density', 'silence', 'recall', 'variation'],
    groove: ['offbeat', 'overlap', 'lowDensity', 'lowSyncopation', 'hatDensity', 'kickDensity'],
    texture: ['grit', 'delay', 'rebound', 'sawLevel'],
    impact: ['kickDrive', 'kickGate', 'subGate', 'grit', 'rebound'],
  };
  const taste = preferences.reduce((s, { sign, traits, axis }, i) => {
    const keys = [
      'density',
      'offbeat',
      'silence',
      'recall',
      'variation',
      'overlap',
      'lowDensity',
      'lowSyncopation',
      'lowTail',
      'hatDensity',
      'kickDensity',
      'grit',
      'delay',
      'rebound',
      'sawLevel',
      'kickDrive',
      'kickGate',
      'subGate',
    ].filter(
      (k) => (!axis || axes[axis]?.includes(k)) && Number.isFinite(traits[k]) && Number.isFinite(f[k]),
    );
    const diff = keys.reduce((v, k) => v + Math.abs(f[k] - traits[k]), 0) / Math.max(1, keys.length);
    const timbre =
      axis && axis !== 'texture'
        ? 0
        : ['leadColor', 'bassColor'].reduce((d, k) => d + (traits[k] && traits[k] !== f[k] ? 0.27 : 0), 0);
    return s - (sign * (diff + timbre)) / Math.sqrt(1 + Math.floor(i / 2));
  }, 0);
  // Keep sustained semitone rubs intentional. Brief approach tones
  // on weak beats are allowed, even in a very sparse hook.
  const friction = (part.bass?.hits ?? []).filter((h, i) => {
    const root = part.bass.note ?? part.bass.roots?.[i] ?? part.bass.roots?.[0];
    return root != null && notesAt(h * 2, root);
  });
  function notesAt(t, root) {
    return seam.some(([s, n, d]) => s <= t && s + d >= t + 2 && [1, 11].includes(mod(n - midi(root))));
  }
  const score =
    0.24 * Math.min(fit, 2) -
    0.11 * friction.length +
    identity +
    answer +
    sparse -
    1.4 * distance -
    accent -
    0.16 * summary.leaps -
    0.04 * Math.max(0, loop - 7) -
    art.novelty * nearest +
    0.32 * Math.tanh(taste);
  return { score, features: f };
}
