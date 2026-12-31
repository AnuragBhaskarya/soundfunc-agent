import { phraseTiming } from './taal.mjs';
import { createHash } from 'node:crypto';
import { Engine, build } from '../../engine.js';
import { programText } from '../../program.js';
import { checkSignal } from './acoustics.mjs';
import { studioLoop } from '../../mix.js';
import { resolveParts } from '../lib/recipe.mjs';
import { events, mod, midi, phrase, signature, similarity, scale } from './theory.mjs';
import { listening, direction } from './direction.mjs';
import { features } from './hooks.mjs';
import { corpus, history } from './memory.mjs';

const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);
const layers = {
  melody: (p) => [
    p.bars,
    events(p),
    p.tuningCents ?? 0,
    p.glide,
    p.roll,
    p.style === 'interleaved' ? (p.rhythm ?? 'switch') : null,
    ...(p.lead?.kind === 'orbit' ? [p.lead] : []),
  ],
  rhythm: (p) => [p.bars, events(p).map(([t, , d]) => [t, d])],
  bass: (p) => [p.bars, p.bass, p.tuningCents ?? 0],
  drums: (p) => [p.bars, p.snares, p.percussion, p.hats, ...(p.hatVoice ? [p.hatVoice] : [])],
  support: (p) => [p.bars, p.subdiv, p.support, p.tuningCents ?? 0],
  sound: (p) => [
    p.lead,
    p.wave,
    p.duty,
    p.pluck,
    p.space,
    p.tone,
    ...(p.rack ? [p.rack.lead, p.rack.delay] : []),
  ],
  tempo: (_, recipe) => recipe.bpm,
};
// Lock only requested roles. Store fingerprints with the editable recipe so
// reopening it later still catches accidental changes, even across sessions.
export function fingerprints(recipe, fields) {
  const parts = resolveParts(recipe);
  return Object.fromEntries(
    fields.map((k) => {
      if (!Object.hasOwn(layers, k)) throw new Error('Unknown preserved role ' + k);
      return [k, digest(parts.map((p) => layers[k](p, recipe)))];
    }),
  );
}
function changes(a, b) {
  const first = new Map(a.map(([t, ...v]) => [t, v])),
    second = new Map(b.map(([t, ...v]) => [t, v]));
  return [...new Set([...first.keys(), ...second.keys()])]
    .sort((x, y) => x - y)
    .filter((t) => JSON.stringify(first.get(t)) !== JSON.stringify(second.get(t)));
}
function lowEvents(bass, bars) {
  const result = [];
  if (!bass?.hits) return result;
  if (bass.cycle != null && (!Number.isInteger(bass.cycle) || bass.cycle < 1))
    throw new Error('Invalid bass cycle');
  for (let i = 0; i < bars * 8; i += bass.cycle ?? bars * 8)
    bass.hits.forEach((t, k) =>
      result.push([2 * (t + i), midi(bass.note ?? bass.roots?.[k] ?? bass.roots?.[0])]),
    );
  return result;
}
function fidelity(p, ref, cue, bpm, sourceBpm) {
  const diff = {};
  const changed = changes(events(ref), events(p));
  if (changed.length) diff.changed16 = changed;
  if (bpm !== sourceBpm) diff.bpm = [sourceBpm, bpm];
  if (p.bars !== ref.bars) diff.length = [ref.bars, p.bars];
  if (p.startSec !== ref.startSec) diff.start = [ref.startSec, p.startSec];
  if ((p.tuningCents ?? 0) !== (ref.tuningCents ?? 0)) diff.tuning = p.tuningCents ?? 0;
  if (cue.motion && !p.glide) diff.inspectBend = cue.motion.glide.bend;
  if (p.glide) diff.glide = p.glide;
  if (cue.octavePairs) diff.checkOctaves = cue.octavePairs;
  if (cue.bass || p.bass) {
    const low = changes(lowEvents(cue.bass, ref.bars), lowEvents(p.bass, p.bars));
    if (low.length) diff.bass16 = low;
  }
  if (cue.support || p.support) {
    const voice = (part, support) => (support ? events({ ...part, melody: support.notes }) : []);
    const delta = changes(voice(ref, cue.support), voice(p, p.support));
    if (delta.length) diff.secondary16 = delta;
  }
  for (const k of ['snares', 'hats']) {
    if (JSON.stringify(p[k] ?? []) !== JSON.stringify(cue.drums?.[k] ?? [])) {
      diff[k + '16'] = (cue.drums?.[k] ?? []).map((n) => n * 2);
      if (p[k]?.length) diff.arrangedPercussion = true;
    }
  }
  if (p.style === 'interleaved') diff.arrangedPercussion = true;
  return diff;
}
export function audit(recipe, take) {
  const e = recipe.evidence ?? {};
  const mode = take?.cues ? 'recreation' : (take?.recipe.evidence?.mode ?? e.mode ?? 'original');
  const locks = take?.recipe.evidence?.locks ?? e.locks;
  if (mode === 'hybrid' && !locks)
    throw new Error('Hybrid requires a reviewed source. Generate ideas with source or donors.');
  if (locks) {
    const actual = fingerprints(recipe, Object.keys(locks));
    for (const [k, v] of Object.entries(locks))
      if (actual[k] !== v)
        throw new Error('Preserved ' + k + ' changed. Release that role in the brief first.');
  }
  if (!take && mode === 'recreation' && e.reviewed) {
    const now = fingerprints(recipe, Object.keys(e.reviewed));
    const changed = Object.keys(now).filter((k) => now[k] !== e.reviewed[k]);
    if (changed.length)
      throw new Error(
        'Reviewed ' + changed.join(', ') + ' changed. Reopen the sketch or explicitly remove stale evidence.',
      );
  }
  const parts = resolveParts(recipe);
  const report = { mode, bpm: recipe.bpm, parts: [] };
  if (mode !== 'recreation') {
    report.listening = listening(parts);
    report.guidance = direction({
      genre: e.genre,
      mood: e.mood,
      direction: e.direction,
      arrangement: parts.map((p) => p.label),
    }).guidance.map((g) => g.why);
  }
  for (const p of parts) {
    const notes = events(p);
    if (!notes.length && !p.bass) throw new Error(p.id + ' is silent');
    const hints = [];
    const stats = phrase(p);
    const item = { id: p.id, ...stats, bars: p.bars, motion: p.lead?.shape ?? 'notes' };
    if (notes.length && !p.roll) item.taal = phraseTiming(p);
    if (p.rack)
      item.lanes = [
        p.rack.lead,
        ...['kick', 'sub', 'bass', 'saw']
          .filter((k) => p.rack[k])
          .map((k) => p.rack[k].instrument ?? (k === 'saw' ? 'rawSaw' : k)),
        ...(p.snares?.length ? [p.rack.backbeat] : []),
        ...(p.hats?.length ? ['hat'] : []),
        ...(p.support ? [p.rack.support ?? 'pluck'] : []),
      ];
    if (take?.cues) {
      const ref = take.recipe.parts.find((x) => x.id === p.id);
      if (!ref) throw new Error('No reference for ' + p.id);
      const cue = take.cues[p.id] ?? {};
      item.fidelity = fidelity(p, { ...take.recipe, ...ref }, cue, recipe.bpm, take.recipe.bpm);
      // Typed corrections and explicitly selected measured alternatives are
      // review decisions. Wholesale rewrites need an explanation or a hybrid.
      const d = item.fidelity;
      const resolved = take.decisions?.[p.id] ?? {};
      if (!p.bass && d.bass16?.length)
        hints.push('Measured low attacks omitted. Select bass to include them.');
      if (d.snares16 || d.hats16) hints.push('Review measured percussion with use ["bass","drums"].');
      if (
        !(typeof e.reason === 'string' && e.reason.trim()) &&
        ((d.changed16 && !resolved.motion && !resolved.fix) ||
          (d.tuning !== undefined && !resolved.motion) ||
          d.bpm ||
          d.length ||
          d.start ||
          d.arrangedPercussion ||
          (p.bass && (!cue.bass || d.bass16)) ||
          (p.support && (!cue.support || d.secondary16)) ||
          (p.glide && !resolved.motion))
      ) {
        hints.push('Explain the source correction in evidence.reason or use hybrid.');
        item.needsReview = true;
      }
    } else if (mode === 'recreation') {
      item.previousComparison =
        e.comparison?.[p.id] ?? 'No active sketch. Reopen the source take for a fresh comparison.';
    } else {
      const f = features(p);
      item.phrasing = f;
      if (p.bars > 1 && f.recall < 0.3) hints.push('Repeat the opening attacks before varying the landing.');
      if (p.bars > 2 && f.variation === 0 && p.lead?.kind !== 'orbit')
        hints.push('Every bar repeats. Try a shorter last answer if the loop needs a turn.');
      if (p.bass && f.overlap > 0.7)
        hints.push('Most kicks coincide with the lead. Try delaying the answer.');
      if (stats.leaps > 2) hints.push('Wide jumps recur. Check for unintended octave changes.');
      if (stats.attacks && new Set(notes.map((x) => x[1])).size === 1)
        hints.push('Single pitch. Let the rhythm or tone carry the hook.');
      if (recipe.key) {
        let key;
        try {
          key = scale(recipe.key);
        } catch {
          /* free-form keys from older projects */
        }
        if (key) {
          const outside = notes.filter(([t, p]) => t % 4 === 0 && !key.steps.some((v) => mod(v - p) === 0));
          if (outside.length) item.chromaticAccents16 = outside.map((n) => n[0]);
        }
      }
      const bass = lowEvents(p.bass, p.bars);
      const clashes = bass.filter(([t, b]) =>
        notes.some(([s, n, d]) => t >= s && t < s + d && [1, 11].includes(mod(n - b))),
      );
      if (clashes.length) item.bassTension16 = clashes.map((n) => n[0]);
      if (p.support) {
        const shared = events({ ...p, melody: p.support.notes }).filter(([t, n, d]) =>
          notes.some(([s, m, l]) => t < s + l && s < t + d && Math.abs(m - n) <= 1),
        );
        if (shared.length) item.closeVoices16 = shared.map((n) => n[0]);
      }
      if (p.bass?.sustain > 0.9 && p.bass?.hits?.length > p.bars * 4)
        hints.push('Dense sustained bass may obscure the lead.');
    }
    if (hints.length) item.listenFor = hints;
    report.parts.push(item);
  }
  return report;
}
export async function compareCatalog(recipe, report) {
  if (report.mode === 'recreation' || recipe.evidence?.preserve?.melody) return;
  const bank = await corpus(await history());
  for (const [i, p] of resolveParts(recipe).entries()) {
    const pattern = signature(events(p));
    if (!pattern.length) continue;
    let best = 0.54;
    for (const r of bank)
      if (r.project !== recipe.id) {
        const n = similarity(pattern, r.pattern);
        if (n > best) {
          best = n;
          report.parts[i].similar = [r.project, Number(n.toFixed(2))];
        }
      }
  }
}
// Check the actual processed samples, including
// processor and space, without encoding a preview or importing the renderer.
export async function mixCheck(compiled, bars) {
  const engine = new Engine();
  const { unit, wave = 'raw', space, tone, display, defs } = compiled;
  const b = await build(engine, null, programText(display, defs), { unit });
  try {
    const { data } = studioLoop(engine, b.h, unit, b.view, wave, bars, space, tone);
    return checkSignal(data, bars);
  } finally {
    engine.release(b.h);
  }
}
