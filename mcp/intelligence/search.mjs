// Bounded, deterministic search. Only the shortlist reaches the oscillator bank.
import { SR } from '../../engine.js';
import { nativePitches, translate } from '../../performance.js';
import { mixRack } from '../../rack.js';
import { checkSignal, masking } from './acoustics.mjs';
import { performanceFor } from './performance.mjs';
import { events, signature, similarity } from './theory.mjs';
import { composeHook, features } from './hooks.mjs';

const focal = (parts) => parts.find((p) => p.label === 'drop') ?? parts.find((p) => p.bass) ?? parts[0];
const clamp = (x) => Math.max(0, Math.min(1, x));

// Keep two independent objectives alive. A memorable shape and an unusual
// rhythm can progress by different routes even when their average scores tie.
export function phraseBeam(b, p, art, rng, patterns) {
  const pool = [];
  function rank(hook) {
    const part = { ...hook, bars: b.bars, subdiv: b.subdiv };
    const ev = events(part),
      f = features(part),
      pattern = signature(ev);
    const jumps = ev.slice(1).map(([, n], i) => n - ev[i][1]);
    const returnAfterLeap = jumps.filter((v, i) => Math.abs(v) >= 5 && v * jumps[i + 1] < 0).length;
    const identity = f.recall - 0.45 * Math.abs(f.variation - art.variation);
    const surprise = 1 - patterns.reduce((v, r) => Math.max(v, similarity(pattern, r)), 0);
    const score =
      identity * 0.6 +
      surprise * 0.35 * art.novelty -
      Math.abs(f.density - art.density) -
      0.18 * Math.abs(f.offbeat - art.bounce) +
      (0.12 * returnAfterLeap) / Math.max(1, jumps.length);
    pool.push({ hook, pattern, score, surprise });
  }
  for (let i = 0; i < 52; i++) rank(composeHook(b, p, art, rng, i));
  const parents = pool.sort((a, c) => c.score - a.score).slice(0, 12);
  for (const { hook } of parents) {
    if (!art.variation || b.bars === 1) {
      rank(composeHook(b, p, art, rng, pool.length));
      continue;
    }
    // Revoice a response using the parent's own pitch set and accent grid.
    const melody = hook.melody.slice();
    const hits = melody.flatMap((v, i) => (v === '=' || v === 'R' ? [] : [i]));
    const answers = hits.filter((i) => i >= melody.length / 2);
    if (answers.length) {
      const at = answers[Math.floor(rng() * answers.length)];
      const colors = hits.map((i) => melody[i]).filter((v) => v !== melody[at]);
      if (colors.length) melody[at] = colors[Math.floor(rng() * colors.length)];
    }
    rank({ ...hook, melody });
  }
  const best = [];
  while (best.length < 12 && pool.length) {
    const unusual = best.length % 4 === 3;
    const merit = (c) => c.score + (unusual ? art.novelty * c.surprise : 0);
    pool.sort((a, c) => merit(c) - merit(a));
    const chosen = pool.shift();
    best.push(chosen.hook);
    for (const other of pool) other.score -= 0.4 * similarity(other.pattern, chosen.pattern);
  }
  return best;
}

export function audition(part, bpm) {
  const score = performanceFor(part, bpm);
  const frames = Math.round(Math.min(1.6, 240 / bpm) * SR);
  const lanes = nativePitches(score, frames);
  const lead = new Float32Array(frames),
    backing = new Float32Array(frames);
  const observe = (j, stem, duck, amount) => {
    const dest = j === 0 ? lead : backing;
    for (let i = 0; i < stem.length; i++) dest[i] += stem[i] * (1 - amount * duck[i]);
  };
  const bars = (frames * bpm) / (240 * SR);
  const { data } = mixRack(lanes, translate(score).tone.rack, bars, false, true, observe);
  if (data.every((x) => !x)) return null; // intentional pickup beyond the preview
  const stats = checkSignal(data, bars);
  return { ...stats, masking: masking(lead, backing) };
}

// No absolute loudness reward. Aesthetic terms are small, continuous priors.
function balance(s, heavy) {
  if (!s) return 0;
  return (
    -0.47 * clamp(((s.masking ?? 0) - 0.38) / 0.5) -
    0.2 * clamp((-12 - s.phoneDb) / 8) -
    0.12 * clamp((s.lowShare - 0.87) / 0.12) +
    (heavy ? 0.1 * clamp(s.lowShare / 0.35) : 0) +
    0.05 * clamp(s.crestDb / 12)
  );
}
export function rankAudio(candidates, b, locked) {
  const finalists = [];
  let failure;
  for (const c of candidates) {
    const main = focal(c.recipe.parts);
    let signal;
    try {
      signal = audition(main, b.bpm);
    } catch (e) {
      failure = e;
      continue;
    }
    c.score += balance(signal, !!main.bass);
    c.recipe.evidence.preview = signal;
    finalists.push(c);
    if (finalists.length === 3) break;
  }
  if (!finalists.length && failure) throw failure;
  finalists.sort((a, c) => c.score - a.score);
  const best = finalists[0];
  if (!best || locked) return finalists;
  const base = focal(best.recipe.parts),
    s = best.recipe.evidence.preview;
  if (!s) return finalists;
  const trial = structuredClone(base),
    r = trial.rack;
  const adjust = (id, key, value) => {
    if (!r[id] || b.rack?.[id]?.[key] != null) return false;
    r[id][key] = value;
    return true;
  };
  let reason;
  if (s.masking > 0.58) {
    if (adjust('saw', 'gainDb', r.saw?.gainDb - 2.5) || adjust('bass', 'gainDb', r.bass?.gainDb - 2))
      reason = 'unmask lead';
  } else if (s.phoneDb < -11 && adjust('sub', 'distortion', Math.min(1, (r.sub?.distortion ?? 0) + 0.12)))
    reason = 'retain audible bass harmonics';
  else if (s.lowShare > 0.86 && adjust('sub', 'gainDb', r.sub?.gainDb - 2))
    reason = 'restore midrange balance';
  if (reason) {
    const after = audition(trial, b.bpm);
    const delta = balance(after, true) - balance(s, true);
    if (after && delta > 0.001) {
      base.rack = r;
      best.recipe.evidence.preview = after;
      const metric =
        reason === 'unmask lead' ? 'masking' : reason === 'restore midrange balance' ? 'lowShare' : 'phoneDb';
      best.recipe.evidence.repair = { reason, metric, before: s[metric], after: after[metric] };
      best.recipe.evidence.features = features(base);
      best.score += delta;
    }
  }
  return finalists;
}
