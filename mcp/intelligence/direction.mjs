import { readFileSync } from 'node:fs';
import { events } from './theory.mjs';
const principles = JSON.parse(readFileSync(new URL('../../knowledge/production.json', import.meta.url)));
export function direction(b) {
  const text = (b.mood ?? '').toLowerCase(),
    murder = b.direction === 'murder',
    pulse = b.genre === 'hardtekk' || /vibrat|puls|tekk/.test(text);
  const heavy = ['phonk', 'hardtekk', 'drill', 'drift', 'hardwave', 'house', 'metal'].includes(b.genre);
  const grit = murder || /distort|saw|grit|raw|abrasive/.test(text);
  const space = /atmospher|haunt|spacious|sparse/.test(text) || b.direction === 'modern';
  const conditions = {
    any: true,
    space,
    murder,
    pulse,
    grit,
    heavy,
    build: b.arrangement?.includes('build'),
  };
  const guidance = ['phrase', 'groove', 'texture', 'form'].flatMap((stage) =>
    principles.filter((r) => r.stage === stage && conditions[r.when]).slice(0, stage === 'texture' ? 2 : 1),
  );
  return { space, murder, pulse, grit, distorted: grit || ['hardtekk', 'phonk'].includes(b.genre), guidance };
}
const clamp = (x) => Math.max(0, Math.min(1, x));
// Pick controls from the time available for the sound to develop. Preserve
// explicit settings even when a deliberate collision is implied.
export function orchestrate(p, b, plan, rng) {
  const notes = events(p),
    r = b.rack ?? {},
    build = p.label === 'build',
    exposed = !p.bass;
  const long = notes.reduce((v, n) => v + n[2], 0) / notes.length >= 3;
  const lead = r.lead ?? b.voice;
  const base = {
    lead,
    ...(r.support && { support: r.support }),
    ...(r.expression
      ? { expression: r.expression }
      : b.art.connected && !b.lockedLead && long
        ? {
            expression: {
              connect: build ? 0.45 : 0.87,
              glide: 'late',
              scoop: -0.35,
              snapMs: 26,
              vibrato: 0.075,
              vibratoRise: 0.26,
              rate: 5.4,
            },
          }
        : {}),
    delay: r.delay ?? (plan.space ? 0.23 : long ? 0.09 : 0.13),
    swingMs: r.swingMs ?? Math.round(b.art.bounce * 13),
    backbeat: r.backbeat ?? (plan.murder || lead === 'bell' || lead === 'cowbell' ? 'rim' : 'clap'),
  };
  if (exposed) return base;
  const stop = p.bass.end ?? p.bars * 8,
    h = p.bass.hits;
  const occupied = new Set(notes.map(([t]) => t / 2));
  const velocity = b.energy;
  const choose = (role, values) => {
    if (r[role] === false) return false;
    const lane = { ...values, ...r[role] };
    if (build && lane.hits) lane.hits = lane.hits.filter((t) => t < stop);
    if (!lane.hits?.length && lane.hits) return false;
    return lane;
  };
  const kicks = h.filter(
    (t, i) =>
      t % 8 === 0 ||
      (plan.pulse && t % 2 === 0) ||
      (!occupied.has(t) && rng() < 0.6 + velocity * 0.4) ||
      i === 1,
  );
  const tail = ((h.reduce((v, t, i) => v + Math.min(4, (h[i + 1] ?? stop) - t), 0) / h.length) * 30) / b.bpm;
  const rate = Math.min(24, Math.max(4, (plan.pulse ? 3 : 2) / tail));
  const learn = (key, base, axis) => {
    const pairs = b.preferences.filter((x) => (!x.axis || x.axis === axis) && Number.isFinite(x.traits[key]));
    const delta = pairs.reduce((s, x, i) => s + (x.sign * (x.traits[key] - base)) / Math.sqrt(i + 1), 0);
    return Number(clamp(base + 0.22 * Math.tanh(delta)).toFixed(3));
  };
  const amount = learn('grit', clamp(0.42 + 0.44 * velocity + (plan.grit ? 0.17 : 0)), 'texture');
  const saw =
    !build && (plan.grit || r.saw)
      ? choose('saw', {
          drive: amount,
          ...(plan.grit && {
            shape: plan.murder ? 'clip' : 'asymmetric',
            distortion: 0.27,
            tailDrive: 0.52,
            oversample: true,
          }),
          movement: 0.85,
          cutoff: plan.murder ? 2100 : 1290,
          duck: 0.1,
          gate: 0.82,
          gainDb: -12,
        })
      : false;
  const bass =
    r.bass !== undefined || !saw || plan.murder
      ? choose('bass', {
          instrument: b.body,
          drive: amount,
          movement: 0.79,
          duck: 0.58,
          vibrato: plan.pulse ? 1.35 : 0.26,
          rate,
          gate: plan.murder ? 0.91 : 0.78,
          gainDb: build ? -18 : saw ? -16 : -10,
        })
      : false;
  const sub = choose('sub', {
    ...(plan.distorted && { distortion: 0.82 }),
    drive: plan.distorted ? 0.89 : 0.16,
    movement: 0.18,
    duck: 0.69,
    gate: build ? 0.52 : Math.max(0.1, learn('subGate', 0.9, 'impact')),
    gainDb: build ? -18 : bass ? -14 : -10,
    cutoff: plan.distorted ? 780 : 115,
  });
  const kick = choose('kick', {
    gainDb: build ? -10 : -5,
    drive: learn('kickDrive', amount, 'impact'),
    movement: plan.pulse ? 0.96 : 0.55,
    sweep: plan.murder ? 1.38 : 1,
    gate: Math.max(0.15, learn('kickGate', plan.pulse ? 0.82 : 0.44, 'impact')),
    hits: kicks,
    vibrato: plan.pulse ? 0.78 : 0,
    rate,
  });
  return { ...base, kick, sub, bass, saw };
}

export function voiceFor(notes, plan, weights, rng, art) {
  const held = notes.filter((n) => n[2] >= 3).length / notes.length;
  const metal = plan.murder ? 0.62 : plan.space ? -0.12 : 0.14;
  const options = {
    reed: held * 0.22 + (plan.space ? 0.09 : 0),
    ...(art.motion !== 'notes' && { gliss: 0.6 }),
    pluck: 0.25 + (1 - held) * 0.18,
    bell: metal + 0.31,
    cowbell: metal,
    rawSaw: plan.grit && !plan.space ? 0.16 : -0.26,
  };
  return Object.entries(options)
    .map(([id, v]) => [id, v + 0.68 * rng() + 0.65 * Math.tanh(weights.get(id) ?? 0)])
    .sort((a, b) => b[1] - a[1])[0][0];
}

// Evaluate audible relationships across sections. All artistic terms are soft.
export function listening(parts) {
  const main = parts.find((p) => p.label === 'drop') ?? parts.find((p) => p.bass) ?? parts[0];
  const ev = events(main),
    first = ev.filter((n) => n[0] < 16);
  const shape = first.slice(1, 4).map((n, i) => [n[0] - first[i][0], n[1] - first[i][1]]);
  let returns = 0;
  for (let bar = 1; bar < main.bars; bar++) {
    const row = ev.filter((n) => Math.floor(n[0] / 16) === bar);
    returns += shape.filter(
      ([dt, dp], i) => row[i + 1] && row[i + 1][0] - row[i][0] === dt && row[i + 1][1] - row[i][1] === dp,
    ).length;
  }
  const recall = returns / Math.max(1, shape.length * (main.bars - 1));
  const kicks = main.rack?.kick === false ? [] : (main.rack?.kick?.hits ?? main.bass?.hits ?? []);
  const low = main.rack
    ? [
        ...new Set(
          ['sub', 'bass', 'saw'].flatMap((k) =>
            main.rack[k] ? (main.rack[k].hits ?? main.bass?.hits ?? []) : [],
          ),
        ),
      ]
    : (main.bass?.hits ?? []);
  const replies = low.filter((t) => !kicks.includes(t)).length;
  const build = parts.find((p) => p.label === 'build');
  const release = build?.bass?.end != null ? build.bars * 8 - build.bass.end : 0;
  const impact = release > 0 && parts[parts.indexOf(build) + 1] === main && kicks[0] === 0;
  const variety = new Set(parts.map((p) => JSON.stringify([events(p), p.bass?.hits, p.rack]))).size;
  const collision = kicks.filter((t) => ev.some((n) => n[0] === 2 * t)).length / Math.max(1, kicks.length);
  // A reply is easier to distinguish after a gap. Contrasting accents on
  // the same pitch also count. A repeated pedal can still win on groove.
  const breaths = ev.filter(([t], i) => i && t - ev[i - 1][0] - ev[i - 1][2] >= 2).length;
  const turns = ev.filter(
    ([, n], i) =>
      i > 1 && (n - ev[i - 1][1]) * (ev[i - 1][1] - ev[i - 2][1]) < 0 && Math.abs(n - ev[i - 1][1]) <= 3,
  ).length;
  const contrast = Math.min(1, (breaths + turns) / Math.max(1, main.bars));
  const score =
    0.17 * contrast +
    0.37 * recall +
    0.16 * Math.min(1, replies) +
    0.19 * Number(impact) +
    (0.12 * variety) / parts.length -
    0.19 * Math.max(0, collision - 0.55);
  return { recall, breaths, turns, lowReplies: replies, release, impact, collision, score };
}
