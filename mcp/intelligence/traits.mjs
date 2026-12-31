import { Engine, build, audible, ymaxOf } from '../../engine.js';
import { programText } from '../../program.js';
import { getProject } from '../lib/projects.mjs';
import { events } from './theory.mjs';

// Only sample explicitly named references. A graph need not have a MIDI
// transcription. Measure motion in semitones before any pitch quantisation.
export async function graphTraits(id, partId) {
  const project = await getProject(id);
  const part = project.parts.find((p) => !partId || p.id === partId);
  if (!part) throw new Error('No part ' + partId + ' in ' + id);
  const e = new Engine();
  const b = await build(e, null, programText(part.display, part.defs), { unit: part.unit });
  try {
    const ys = e.eval(
      b.h,
      Float64Array.from({ length: 1024 }, (_, i) => (i + 0.5) / 64 - 8),
    );
    const valid = (y) => audible(y, ymaxOf(b.view));
    const active = ys.filter(valid);
    if (!active.length) throw new Error('Choose a reference with an audible lead');
    let starts = 0,
      moving = 0,
      jumps = 0;
    for (let i = 0; i < ys.length; i++) {
      if (!valid(ys[i])) continue;
      if (!i || !valid(ys[i - 1])) {
        starts++;
        continue;
      }
      const d = Math.abs(ys[i] - ys[i - 1]) * 7.79;
      if (d > 0.012 && d < 0.9) moving++;
      if (d > 0.9) starts++;
      if (d >= 5) jumps++;
    }
    const bars = Math.max(1, Math.round((16 * part.unit * (project.bpm ?? 120)) / 240));
    return {
      label: id + '/' + part.id,
      continuous: moving / active.length > 0.38,
      span: +((Math.max(...active) - Math.min(...active)) * 7.79).toFixed(2),
      density: Math.min(1, starts / (bars * 8)),
      wide: jumps / Math.max(1, starts),
      delayed: Number(!valid(ys[0])),
      silence: 1 - active.length / ys.length,
    };
  } finally {
    e.release(b.h);
  }
}

export function gridTraits(part, label) {
  const notes = events(part);
  if (!notes.length) throw new Error('No attacks in ' + label);
  const jumps = notes.slice(1).map(([, n], i) => Math.abs(n - notes[i][1]));
  return {
    label,
    density: notes.length / (8 * part.bars),
    delayed: Number(notes[0][0] > 0),
    wide: jumps.filter((n) => n >= 5).length / Math.max(1, jumps.length),
    continuous: part.lead?.kind === 'orbit',
    span: (part.lead?.depth ?? 0) * 2,
  };
}
