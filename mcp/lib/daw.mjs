import { shortSaw } from '../intelligence/short-saw.mjs';
import { dawTiming, placeNotes } from '../intelligence/taal.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { workflow } from '../intelligence/workflow.mjs';
import { z } from 'zod';
import midi from '@tonejs/midi';
import * as Scale from '@tonaljs/scale';
import * as Note from '@tonaljs/note';
import { assertSlug, PROJECTS_DIR, STUDIO_ROOT, saveProject } from './projects.mjs';
import { compare, validateTiming, glideShapes } from '../../performance.js';
import { instruments } from '../../rack.js';

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const bpm = z.number().min(30).max(260);
const bars = z.number().int().min(1).max(4);
const amount = z.number().min(0).max(1);
export const driveFields = {
  distortion: amount.optional(),
  shape: z.enum(['soft', 'clip', 'asymmetric', 'fold']).optional(),
  splitHz: z.number().min(30).max(6000).optional(),
  tailDrive: amount.optional(),
  oversample: z.boolean().optional(),
};
const spectrumOf = (most) => z
  .array(
    z.union([
      z.tuple([z.number().positive().max(64), z.number().min(-2).max(2)]),
      z.tuple([z.number().positive().max(64), z.number().min(-2).max(2), z.number().finite()]),
    ]),
  )
  .min(1)
  .max(most);
const spectrum = spectrumOf(32);
// A bright chord needs the overtones of every note in it.
const chordSpectrum = spectrumOf(96);
const patch = z
  .object({
    instrument: z.enum(instruments),
    stepTrace: z.boolean().optional().describe('Draw flat pitches joined vertically across rests. Leaves audio gates unchanged.'),
    gainDb: z.number().min(-60).max(3).default(-10),
    drive: amount.default(0.5),
    ...driveFields,
    movement: amount.default(0.5),
    delay: amount.default(0),
    delayBeats: z.number().min(0.125).max(2).optional(),
    partials: spectrum.optional(),
    // A key's overtones can change register even when the articulation stays fixed.
    partialsByNote: z.record(z.string().regex(/^(?:[0-9]|[1-9][0-9]|1[01][0-9]|12[0-7])$/), chordSpectrum)
      .refine(bank => Object.keys(bank).length <= 32, 'Use up to 32 pitch zones').optional(),
    automation: z
      .array(z.tuple([z.number().nonnegative().max(60), z.number().min(0).max(2)]))
      .min(1)
      .max(256)
      .refine(
        (points) => points[0]?.[0] === 0 && points.every(([t], i) => !i || t > points[i - 1][0]),
        'Increasing seconds from zero',
      )
      .optional(),
    levelCurve: z
      .array(z.tuple([z.number().nonnegative().max(60), z.number().min(0).max(2)]))
      .min(1)
      .max(64)
      .refine(
        (points) => points[0]?.[0] === 0 && points.every(([t], i) => !i || t > points[i - 1][0]),
        'Start at zero and increase time.',
      )
      .optional(),
    pan: z.number().min(-1).max(1).optional(),
    room: amount.optional(),
    rebound: amount.optional().describe('Kick only. Impact, sustained fundamental and distorted return.'),
    duck: amount.optional(),
    attackMs: z.number().min(0.1).max(200).optional(),
    releaseMs: z.number().min(1).max(500).optional(),
    cutoff: z.number().min(60).max(20000).optional(),
    decay: z.number().min(0).max(40).optional(),
  })
  .strict();
// Unset saturates the mix, true only turns it down, 'knee' leaves all but the loudest peaks untouched.
const output = z.union([z.boolean(), z.literal('knee')]).optional();
export const rackToneSchema = z
  .object({
    // Timed recordings can stop partway through a bar.
    bars: z.number().min(0.03125).max(32),
    wrap: z.boolean().optional(),
    linear: output,
    rack: z
      .array(
        patch.extend({
          id: slug.optional(),
          retrigger: z.array(z.number().gt(0).lt(1)).max(127)
            .refine(xs => xs.every((x,i) => !i || x > xs[i-1]), 'Order articulation points').optional(),
          directHz: z.boolean().optional(),
          graphSweep: z.boolean().optional(),
          velocities: z.array(z.number().int().min(1).max(127)).min(1).max(128),
        }),
      )
      .min(1)
      .max(8),
  })
  .strict();

const notes = z
  .array(z.array(z.number().finite()).min(4).max(6))
  .min(1)
  .max(128)
  .describe(
    'Ordered [beat, length in beats, MIDI pitch, velocity 1–127, optional offset ms, optional bend in semitones]. Beats start at zero.',
  );
const track = patch.extend({
  connected: z.boolean().optional().describe('Keep touching pitch curves joined while retriggering the sound. Bend to each following note.'),
  orbit: z
    .object({
      kind: z.literal('orbit'),
      shape: z.enum(['mirror', 'swell', 'coil']),
      period: z.enum(['half', 'beat', 'pair']),
      phase: amount,
      depth: z.number().positive().max(9),
    })
    .strict()
    .optional(),
  id: slug,
  notes,
  legato: z.boolean().optional().describe('Glide through touching notes as one held note, like a mono synth. Only a gap starts a new attack.'),
  glide: z.enum(glideShapes).optional(),
  drift: z
    .object({ from: z.number().min(0).lt(1), bend: z.number().min(-48).max(48) })
    .strict()
    .optional(),
  vibratoRise: z.number().min(0.005).max(5).optional(),
  swingMs: z.number().min(-50).max(80).optional(),
  scoop: z.number().min(-24).max(24).optional(),
  snapMs: z.number().min(2).max(400).optional(),
  arc: z.number().min(-12).max(12).optional(),
  vibrato: z.number().min(0).max(5).optional(),
  rate: z.number().min(0.1).max(40).optional(),
  sweep: z.number().min(0).max(2).optional(),
});
export const scoreSchema = z
  .object({ bpm, bars, linear: output, tracks: z.array(track).min(1).max(8) })
  .strict();
export const dawSchema = z
  .object({
    from: z.union([
      z.literal('demo'),
      z.object({ take: z.string().uuid() }).strict(),
      z.object({ project: slug, part: slug.optional() }).strict(),
      z.object({ file: z.string().min(1) }).strict(),
      z
        .object({
          midi: z.string().min(1),
          instruments: z.array(patch.shape.instrument).min(1).max(8),
          bars: bars.optional(),
        })
        .strict(),
      scoreSchema,
    ]),
    bpm: bpm.optional(),
    edit: track
      .partial()
      .required({ id: true })
      .extend({
        note: z
          .tuple([z.number().int().min(0).max(127), notes.element])
          .optional()
          .describe('Replace one [zero-based index, event] without sending all the notes.'),
      })
      .optional()
      .describe(
        'Fork a track by ID or add one with instrument and notes. Pitch depths in semitones, rate in Hz, cutoff in Hz.',
      ),
    shortSaw: z.object({
      kick: slug, roots: z.array(z.number().min(20).max(48)).min(1).max(4),
      id: slug.optional(), minVelocity: z.number().int().min(1).max(127).optional(),
    }).strict().optional().describe('Add short distorted raw saw replies to a kick track. One MIDI root per bar.'),
    taal: z.object({
      track: slug,
      doubles: z.array(slug).max(7).optional(),
      bars: z.array(z.array(z.number().min(0).lt(4)).max(128)).min(1).max(4),
    }).strict().optional().describe('Timing-only edit. One ordered list of beat offsets [0,4) per bar. Keep the note count.'),
    removeTrack: slug.optional(),
    preview: z.boolean().optional(),
    inspect: z.boolean().optional(),
    verify: z.boolean().optional(),
    save: z
      .object({ id: slug, title: z.string().trim().min(1).max(100), introTake: z.string().uuid().optional() })
      .strict()
      .optional(),
  })
  .strict();

// A written phrase. The upper neighbour hangs unresolved on the second
// pass, then answers on the tonic just before the kick drops out.
export function demo() {
  const [root, flat2, third, , fifth] = Scale.get('F#4 phrygian').notes.map((n) => Note.midi(n));
  const call = [
    [0, 0.76, fifth, 116, 0, -0.18],
    [1.5, 0.25, third, 85, 8],
    [1.875, 0.46, flat2, 111, -5],
    [2.75, 0.83, root, 102, 6],
  ];
  const lead = [
    ...call,
    [4, 0.62, fifth, 112],
    [5.5, 0.23, third, 81, 8],
    [5.875, 1.05, flat2, 117, -5, -0.38],
    ...call.map(([t, ...rest]) => [t + 8, ...rest]),
    [12, 0.37, fifth, 107],
    [12.75, 0.24, third, 87, 4],
    [13.5, 0.35, flat2, 99, 7],
    [13.98, 1.08, root, 121, 0, -0.5],
  ];
  const bass = root - 36;
  const kick = [0, 1, 2, 3, 4, 5, 6, 7, 7.5, 8, 9, 10, 11, 12, 13, 14, 14.5].map((at, i) => [
    at,
    at === 7 || at === 14 || !Number.isInteger(at) ? 0.38 : 0.91,
    bass + ([6, 7, 7.5, 13].includes(at) ? 1 : 0),
    [127, 105, 117, 108, 125, 105, 119, 112, 84, 127, 108, 120, 103, 126, 115, 120, 91][i],
  ]);
  return scoreSchema.parse({
    bpm: 174,
    bars: 4,
    tracks: [
      { id: 'signal', instrument: 'bell', gainDb: -8, drive: 0.43, movement: 0.74, delay: 0.21, notes: lead },
      { id: 'piston', instrument: 'kick', gainDb: -4.5, drive: 0.82, movement: 0.83, notes: kick },
      {
        id: 'backbeat',
        instrument: 'clap',
        gainDb: -6,
        notes: [2, 6, 10, 14].map((t) => [t, 0.52, 52, 111, 11]),
      },
      {
        id: 'air',
        instrument: 'hat',
        gainDb: -14,
        movement: 0.68,
        notes: [0.5, 1.5, 2.5, 3.25, 3.5, 4.5, 5.5, 6.5, 8.5, 9.5, 10.5, 11.25, 11.5, 12.5, 13.5].map((t) => [
          t,
          0.22,
          94,
          t % 1 === 0.25 ? 58 : t % 2 === 0.5 ? 102 : 82,
          t % 1 === 0.25 ? 0 : 7,
        ]),
      },
    ],
  });
}

export function importMidi(bytes, mapping, barCount) {
  const { header, tracks } = new midi.Midi(bytes);
  if (
    !header.ppq ||
    header.tempos.some((t) => t.ticks !== 0) ||
    header.tempos.length > 1 ||
    header.timeSignatures.some((t) => t.timeSignature.join('/') !== '4/4')
  )
    throw new Error('Use a single tempo at tick zero and 4/4 time.');
  const active = tracks.filter((t) => t.notes.length);
  if (active.length !== mapping.length) throw new Error('Map one instrument per nonempty MIDI track.');
  let beats = 0;
  const channels = active.map((t, i) => {
    if (t.pitchBends.length || Object.keys(t.controlChanges).length)
      throw new Error('MIDI bends and CC automation require manual conversion. Use note bends in the score.');
    const notes = t.notes.map((n) => {
      beats = Math.max(beats, (n.ticks + n.durationTicks) / header.ppq);
      return [n.ticks / header.ppq, n.durationTicks / header.ppq, n.midi, Math.round(n.velocity * 127)];
    });
    return { id: 'track-' + (i + 1), instrument: mapping[i], notes };
  });
  return scoreSchema.parse({
    bpm: header.tempos[0]?.bpm ?? 120,
    bars: barCount ?? Math.ceil(beats / 4),
    tracks: channels,
  });
}

async function readSource(from, takes) {
  if (from === 'demo') return demo();
  if (from.take) {
    if (!takes.has(from.take)) throw new Error('Expired DAW take. Reopen a saved performance.');
    return takes.get(from.take);
  }
  if (from.project) {
    const filename = path.join(PROJECTS_DIR, assertSlug(from.project), 'performance.json');
    const saved = await fs.readFile(filename, 'utf8').then(JSON.parse).catch((error) => {
      if (error.code !== 'ENOENT' || !from.part) throw error;
    });
    if (saved?.parts) {
      const part = saved.parts.find(p => p.id === (from.part ?? 'part-2'));
      if (!part) throw Error('Unknown performance part');
      return part.score;
    }
    if (!from.part) return saved;
    const { reference } = await import('../intelligence/memory.mjs');
    const { resolveParts } = await import('./recipe.mjs');
    const { performanceFor } = await import('../intelligence/performance.mjs');
    const recipe = await reference(from.project);
    const p = resolveParts(recipe).find((p) => p.id === from.part);
    if (!p?.rack) throw Error('Choose a native rack part from the recipe');
    return performanceFor(p, recipe.bpm);
  }
  if (from.file || from.midi) {
    const source = from.file ?? from.midi;
    if (!(from.file ? /\.json$/i : /\.midi?$/i).test(source))
      throw new Error('Expected a performance JSON or MIDI file.');
    const stat = await fs.stat(source);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Expected a file up to 1 MB.');
    const data = await fs.readFile(source);
    return from.file ? JSON.parse(data.toString()) : importMidi(data, from.instruments, from.bars);
  }
  return from;
}

export function createDaw() {
  const takes = workflow('daw');
  return async (args) => {
    const { from, bpm, edit, removeTrack, taal, shortSaw: saw, preview, inspect, verify, save } = dawSchema.parse(args);
    const score = scoreSchema.parse(await readSource(from, takes));
    if (bpm) score.bpm = bpm;
    if (removeTrack) {
      const i = score.tracks.findIndex((t) => t.id === removeTrack);
      if (i === -1 || score.tracks.length === 1 || edit?.id === removeTrack)
        throw new Error('Remove an existing, unedited track and leave one track in the score.');
      score.tracks.splice(i, 1);
    }
    if (edit) {
      const target = score.tracks.find((t) => t.id === edit.id);
      const { note, ...changes } = edit;
      if (!target) {
        if (!changes.notes || !changes.instrument || note)
          throw new Error('Unknown track ' + edit.id + '. Include notes and instrument to add it.');
        if (score.tracks.length === 8) throw new Error('At most eight tracks.');
        score.tracks.push(track.parse(changes));
      } else {
        if (note) {
          if (changes.notes || !target.notes[note[0]])
            throw new Error('Choose one existing note or replace the full notes array.');
          target.notes[note[0]] = note[1];
        }
        Object.assign(target, changes);
      }
    }
    if (saw) {
      if (taal || edit || removeTrack) throw Error('Fork shortSaw separately from other track edits.');
      if (score.tracks.length >= 8) throw Error('At most eight tracks.');
      validateTiming(score);
      score.tracks.push(track.parse(shortSaw(score, saw)));
    }
    if (taal) {
      if (edit || removeTrack || bpm !== undefined) throw Error('Fork timing separately from pitch, track or tempo edits.');
      placeNotes(score, taal);
    }
    validateTiming(score);
    const pulse = dawTiming(score, taal?.track);
    const checked = verify || save || preview ? await compare(score) : null;
    if (save) {
      const tag = (part, sc) => ({
        ...part,
        tone: { ...part.tone, rack: part.tone.rack.map((ch, i) => ({ ...ch, id: sc.tracks[i].id })) },
      });
      const { introTake, ...project } = save;
      let parts = [tag(checked.part, score)], performance = score;
      if (introTake) {
        const intro = scoreSchema.parse(await readSource({ take: introTake }, takes));
        if (intro.bpm !== score.bpm) throw Error('Intro and drop need the same project tempo');
        const first = await compare(intro);
        parts = [
          { ...tag(first.part, intro), id: 'part-1', label: 'Melody · Rise' },
          { ...tag(checked.part, score), id: 'part-2', label: 'Melody + Drop' },
        ];
        performance = { parts: parts.map(({ id }, i) => ({ id, score: i ? score : intro })) };
      }
      await saveProject({
        ...project,
        bpm: score.bpm,
        parts,
        performance,
        createOnly: true,
      });
    }
    const take = takes.save(score);
    if (preview) {
      const dir = path.join(STUDIO_ROOT, 'session-takes');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, take + '.json'), JSON.stringify(score), { flag: 'wx' });
    }

    return {
      take,
      ...(pulse && { taal: pulse }),
      bpm: score.bpm,
      bars: score.bars,
      tracks: score.tracks.map((t) => [t.id, t.instrument, t.notes.length]),
      ...(preview ? { preview: '/?take=' + take } : {}),
      ...(inspect ? { score } : {}),
      ...(checked ? { report: checked.report } : {}),
      ...(save ? { project: save.id } : {}),
    };
  };
}
