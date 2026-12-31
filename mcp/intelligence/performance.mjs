// Project a written phrase onto monophonic rack lanes. All planning times are
// eighths. Only this boundary converts them to DAW beats and milliseconds.
import { z } from 'zod';
import { scoreSchema, driveFields } from '../lib/daw.mjs';
import { validateTiming } from '../../performance.js';
import { events, midi } from './theory.mjs';

const unit = z.number().min(0).max(1);
const hits = z.array(z.number().min(0).lt(32)).nonempty().max(128);
const lane = z
  .object({
    gainDb: z.number().min(-60).max(3).optional(),
    drive: unit.optional(),
    ...driveFields,
    releaseMs: z.number().min(1).max(500).optional(),
    decay: z.number().min(0).max(40).optional(),
    movement: unit.optional(),
    duck: unit.optional(),
    cutoff: z.number().min(60).max(20000).optional(),
    vibrato: z.number().min(0).max(5).optional(),
    rate: z.number().min(0.1).max(40).optional(),
    offset: unit.max(0.95).optional().describe('Fraction of the gap before attack'),
    transpose: z.number().min(-12).max(24).optional(),
    gate: unit.positive().optional(),
    hits: hits.optional(),
  })
  .strict();
const optional = (s) => z.union([z.literal(false), s]).optional();
export const rackSchema = z
  .object({
    lead: z.enum(['reed', 'cowbell', 'bell', 'pluck', 'gliss', 'rawSaw']).optional(),
    expression: z
      .object({
        glide: z.enum(['smooth', 'late', 'early', 'linear']).optional(),
        connect: unit.optional(),
        arc: z.number().min(-12).max(12).optional(),
        scoop: z.number().min(-24).max(24).optional(),
        snapMs: z.number().min(2).max(400).optional(),
        vibrato: z.number().min(0).max(5).optional(),
        vibratoRise: z.number().min(0.005).max(5).optional(),
        rate: z.number().min(0.1).max(40).optional(),
        cutoff: lane.shape.cutoff,
        gainDb: lane.shape.gainDb,
        drive: lane.shape.drive,
        ...driveFields,
      })
      .strict()
      .optional(),
    support: z.enum(['pluck', 'bell', 'reed', 'gliss', 'rawSaw', 'cowbell']).optional(),
    delay: unit.optional(),
    swingMs: z.number().min(-50).max(80).optional(),
    kick: optional(lane.extend({ sweep: z.number().min(0).max(2).optional(), rebound: unit.optional() })),
    sub: optional(lane),
    saw: optional(lane),
    bass: optional(lane.extend({ instrument: z.enum(['808', 'reese', 'reverseBass']).optional() })),
    backbeat: z.enum(['rim', 'clap']).optional(),
  })
  .strict();

export function performanceFor(p, bpm) {
  const r = p.rack,
    tracks = [],
    end = p.bars * 8,
    build = p.label === 'build',
    intro = ['intro', 'break'].includes(p.label);
  const boundary = build ? (p.bass?.end ?? end - 2) : end;
  if (boundary <= 0 || boundary > end) throw Error('Build release outside the phrase');
  const low = p.bass;
  if (
    p.roll ||
    p.tone ||
    p.space ||
    p.wave ||
    p.percussion ||
    p.hatVoice ||
    (p.lead && p.lead.kind !== 'orbit')
  )
    throw Error('Use rack controls for native voices, or omit rack for formula patches');
  if (low && !['kick', 'sub', 'bass', 'saw'].some((k) => r[k] !== undefined))
    throw Error('Specify kick, sub, bass or saw on the native rack');
  if (!low && ['kick', 'sub', 'bass', 'saw'].some((k) => r[k]))
    throw Error('Supply bass hits and roots to schedule the requested rack lanes');
  if (low?.note != null && low.roots) throw Error('Supply bass.note or bass.roots');
  if (
    low &&
    (low.cycle !== end ||
      !low.hits?.length ||
      (!low.note && ![1, low.hits.length].includes(low.roots?.length)) ||
      low.voice)
  )
    throw Error(
      'Rack needs full-phrase bass hits and one root or one per hit. Choose the voice in rack.bass',
    );
  const notes = events(p),
    shift = (p.tuningCents ?? 0) / 100;
  const add = (id, instrument, notes, opts) => {
    if (notes.length) tracks.push({ id, instrument, notes, ...opts });
  };
  const lead = r.lead ?? 'reed';
  const delay = build ? 0 : (r.delay ?? 0.15);
  if (!notes.length) throw Error('Native melody needs at least one attack');
  // Lift toward the written release without accelerating the clock.
  const lift = (t) => (build ? 0.56 + (0.44 * t) / boundary : 1);
  const phrase = (ev, duty) =>
    ev.flatMap(([t, n, d], i) => {
      const len = Math.min(d * duty, 2 * boundary - t);
      if (len <= 0) return [];
      const accent = t % 8 === 0 || !i || ev[i - 1][0] + ev[i - 1][2] + 2 <= t;
      return [[t / 4, len / 4, n + shift, Math.round(lift(t / 2) * (accent ? 115 : i % 2 ? 81 : 98))]];
    });
  const { connect, ...expression } = r.expression ?? {};
  const call = phrase(notes, p.duty ?? 0.88);
  // Bend toward the next articulated pitch, never across a written rest.
  if (connect) {
    expression.glide ??= 'late';
    for (let i = 0; i + 1 < call.length; i++) {
      const [at, pitch, held] = notes[i];
      const [next, target] = notes[i + 1];
      if (next === at + held && held >= 2 && pitch !== target && Math.abs(target - pitch) <= 7)
        call[i].push(0, +((target - pitch) * connect).toFixed(3));
    }
  }
  if (p.glide) {
    const from = p.glide.fromStep / (p.bars * (p.subdiv === '16th' ? 16 : 8));
    if (from >= 1) throw Error('Glide must start within the phrase');
    expression.drift = { from, bend: p.glide.bend };
  }
  add('lead', lead, call, {
    gainDb: intro ? -10 : -9,
    drive: lead === 'rawSaw' ? 0.77 : 0.32,
    movement: 0.64,
    delay,
    duck: 0.24,
    cutoff: intro ? 1600 : 5400,
    releaseMs: 24,
    ...expression,
    ...(p.lead ? { orbit: p.lead } : {}),
  });
  if (p.support)
    add('support', r.support ?? 'pluck', phrase(events({ ...p, melody: p.support.notes }), p.support.duty), {
      gainDb: -16,
      delay: delay * 0.6,
    });
  if (low) {
    const stop = low.end ?? boundary;
    if (
      stop > boundary ||
      stop <= low.hits.at(-1) ||
      low.hits.some((t, i) => t < 0 || (i && t <= low.hits[i - 1]))
    )
      throw Error('Order bass hits before the section release');
    const root = (t) => {
      const index = Math.max(
        0,
        low.hits.findLastIndex((h) => h <= t),
      );
      const n = midi(low.note ?? low.roots[index] ?? low.roots[0]);
      return n + shift;
    };
    for (const id of ['kick', 'sub', 'bass', 'saw']) {
      const config = r[id];
      if (config === false || !config) continue;
      const {
        hits: times = low.hits,
        gate = low.sustain ?? 0.8,
        offset: delayFraction,
        transpose = 0,
        ...voice
      } = config;
      const notes = times.map((t, i) => {
        if (t >= stop || (i && times[i - 1] >= t))
          throw Error(id + ' hits must increase before ' + stop + ' eighths');
        const gap = (times[i + 1] ?? stop) - t;
        const attack = id === 'kick' ? 0 : id === 'saw' ? 0.32 : Math.min(0.09, bpm * 0.00055);
        const offset = delayFraction == null ? Math.min(gap * 0.3, attack) : gap * delayFraction;
        const duration = Math.min((gap - offset) * gate, id === 'kick' && !voice.rebound ? 1.65 : gap);
        const pitch = root(t) + transpose + (id === 'saw' ? 12 : 0);
        const velocity = t % 8 === 0 ? 125 : t % 2 === 0 ? 109 : 91;
        return [(t + offset) / 2, duration / 2, pitch, Math.round(velocity * lift(t))];
      });
      add(id, { kick: 'kick', sub: 'sub', bass: '808', saw: 'rawSaw' }[id], notes, voice);
    }
  }
  for (const [id, ts] of [
    ['backbeat', p.snares],
    ['hat', p.hats],
  ]) {
    const hat = id === 'hat';
    if (ts?.length)
      add(
        id,
        hat ? 'hat' : (r.backbeat ?? 'clap'),
        ts.map((t, i) => [
          t / 2,
          Math.min(hat ? 0.09 : 0.22, ((ts[i + 1] ?? boundary) - t) * 0.35),
          hat ? 89 : 55,
          Math.round(lift(t) * (hat ? (i % 2 ? 62 : 90) : 110)),
        ]),
        { gainDb: hat ? -18 : -10, ...(hat ? { swingMs: r.swingMs ?? 0 } : {}) },
      );
  }
  const score = scoreSchema.parse({ bars: p.bars, bpm, tracks, linear: true });
  validateTiming(score);
  return score;
}
