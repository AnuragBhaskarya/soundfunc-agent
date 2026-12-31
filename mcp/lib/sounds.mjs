import { instrumentRef, labVoice, expression, displacement } from './instruments.mjs';
// Pitch gestures live on the score. Waveforms and spatial returns live in mix.js.
import { z } from 'zod';
import { SPACES } from '../../mix.js';

const on = z.array(z.number().int().min(0).max(63)).nonempty().optional()
  .describe('Increasing absolute step indices of attacks to color. Omit for every note.');
const gesture = (kind, params = {}) => z.object({ kind: z.literal(kind), on, ...params }).strict();
const amount = (max, value) => z.number().positive().max(max).default(value);
export const leadVoice = z.discriminatedUnion('kind', [
  gesture('lab', { instrument: instrumentRef }),
  gesture('bell', { depth: amount(4, 2.2), cycles: z.number().int().min(10).max(90).default(70) }),
  gesture('vibrato', { depth: amount(.45, .22), hz: z.number().min(1).max(12).default(5) }),
  gesture('scoop', { depth: amount(12, 5) }),
  gesture('glass', { depth: amount(5, 2.8) }),
  gesture('orbit', {
    depth: amount(9, 3),
    period: z.enum(['half','beat','pair']).default('beat'),
    shape: z.enum(['mirror','coil','swell']).default('mirror'),
    phase: z.number().min(0).max(1).default(0),
  }),
  gesture('cowbell'),
  gesture('octave'),
  gesture('siren', { depth: amount(12, 7) }),
  gesture('fall', { depth: amount(16, 12) }),
]);
export const replyVoice = z.literal('telephone').describe('Original four-bar interleaved role 3 only. Use sf_sound_library.example.');
export const bassVoice = z.union([z.enum(['bounce', 'sub', 'tekk', 'steel', 'rubber', 'growl', 'pulse', 'undertow']), labVoice]);
export const percussionVoice = z.union([z.enum(['snare', 'rim', 'clap', 'tick']), labVoice]);
export const spaceSchema = z.object({
  kind: z.enum(Object.keys(SPACES)), wet: z.number().positive().max(.65).default(.25),
}).strict();
export const rhythmSchema = z.array(z.string().regex(/^[0-4]{16}$/, 'Use exactly 16 digits 0..4 per bar')).min(1).max(4);

export const DEFAULT_ROLES = ['1133331122333333', '1133331122333333', '1133331122333333', '1133331122334444'];
export const defaultBass = style => ({ hardtekk: 'tekk', metal: 'steel' }[style] ?? 'bounce');

export function soundLibrary() {
  const lead = (id, cue, avoid, wave, duty, pluck) => ({
    id, cue, avoid, patch: { lead: leadVoice.parse({ kind: id }), duty, pluck, wave },
  });
  const bass = (id, cue, avoid, hits, sustain) => ({
    id, cue, avoid, patch: { style: 'rage_heavy_808', bass: { voice: id, note: 'E2', cycle: 8, hits, sustain } },
  });
  const drum = (id, cue, avoid, snares) => ({ id, cue, avoid, patch: { percussion: id, snares } });
  return {
    workflow: 'Choose a role and read cue and avoid. Use sounds ID SLUG for a complete recipe. Pass code, unit, bars, wave and space together to inspection and rendering.',
    leads: [
      { id: 'pluck', cue: 'Expose the dry contour first.', avoid: 'Large chirps obscure tuning.', patch: { pluck: 1.1, duty: .8 } },
      lead('bell', 'Bright phonk stabs in short gaps.', 'Dense rolls with another bright attack.', 'raw', .64, 4),
      lead('cowbell', 'Tuned twin resonances for clipped phonk answers.', 'Long ties blur the next strike.', 'cowbell', .78, .8),
      lead('orbit', 'Alternating pitch curve over a held anchor.', 'Rapid staccato masks the reversal.', 'triangle', .99, 0),
      lead('vibrato', 'Let a long upper note waver over a still bass.', 'Fast repeated notes hide the motion.', 'warm', .92, .4),
      lead('scoop', 'Bend into a high answer from below.', 'Low registers near the 50 Hz limit.', 'saw', .84, 0),
      lead('glass', 'Two decaying ripples on sparse music-box notes.', 'Busy hats in the same register.', 'sine', .75, 1),
      lead('octave', 'Jump up midway through a pickup.', 'Gates of .5 or less cut off the jump.', 'square', .81, .6),
      lead('siren', 'Arch up and back on one exposed call.', 'Repeating on every beat of a full mix.', 'organ', .94, 0),
      lead('fall', 'Pitch down into the silence before a reset.', 'Ties or a second attack immediately after the fall.', 'warm', .95, 0),
    ],
    bass: [
      bass('bounce', '808 dive under clipped notes.', 'Matching every melody attack.', [0,3,6], .92),
      bass('sub', 'Round sustained answer under a high call.', 'Dense low leads.', [0,4], .88),
      bass('tekk', 'Fast quarter-note kick with a short gap.', 'Full sustain joins the attacks.', [0,2,4,6], .86),
      bass('pulse', 'Hardtekk kick with a vibrating gated tail.', 'Crowding a pickup with long tails.', [0,2,4,6], .85),
      bass('undertow', 'Deep rolling sub with a slower rebound.', 'Another sustained sub in the same space.', [0,2,4,6], .91),
      bass('steel', 'Metallic attack with a sixteenth pickup.', 'Too many consecutive doubles.', [0,2,3.5,4,6], .68),
      bass('rubber', 'An elastic second pitch bump on a syncopated line.', 'Fast rolls truncate the rebound.', [0,3,5.5], .83),
      bass('growl', 'Rasp on a long downbeat under a sparse hook.', 'Another busy low voice.', [0,4,6], .78),
    ],
    percussion: [
      drum('snare', 'Beat three in a half-time groove.', 'Stacking with a second backbeat.', [4,12]),
      drum('rim', 'Dry high tick answering a short phrase.', 'Covering a high melody attack.', [3,7,11,15]),
      drum('clap', 'Three short bursts on an exposed backbeat.', 'Crowding the next sixteenth.', [4,12]),
      drum('tick', 'Short hat pickups just ahead of a downbeat.', 'Uniform rolls throughout.', [1,3,5,7,9,11,13,15,15.5]),
    ],
    spaces: Object.keys(SPACES).map(kind => ({ id: kind, space: spaceSchema.parse({ kind }) })),
    rules: [
      'Telephone is an interleaved chord reply only. Copy example intact. Never put telephone in lead.',
      'Lead.on uses absolute step indices across the entire phrase. Omit it for all notes. Arc owns its pitch function.',
      'Layered styles accept bass and percussion. Snares contains the hit offsets for the chosen percussion in eighths over the whole pass.',
      'Space adds a high-passed return. Wave overrides processing for the whole mix.',
      'Interleaved uses bass.note only. Rhythm uses one 16-digit row per bar. 0 rest, 1 kick, 2 snare, 3 pitched reply, 4 hat.',
    ],
    example: {
      style: 'interleaved', bpm: 129, bars: 4, subdiv: '8th', duty: .8, tuningCents: 41,
      melody: ['G4', 'F#4', 'D4', 'D4'].flatMap(n => Array(8).fill(n)),
      reply: 'telephone', bass: { note: 'E2' }, rhythm: [...DEFAULT_ROLES],
    },
  };
}

// Role 3 borrows time from the drums. Its chord root changes once per bar.
// Keep this separate from the freely assignable lead voices.
export function telephoneReply({ style, bars, subdiv, rhythm, lead, space, duty, pluck, pitches, holds, root, defs }) {
  if (style !== 'interleaved' || bars !== 4 || subdiv !== '8th' || lead || space ||
      duty !== .8 || pluck || (rhythm && rhythm.join('') !== DEFAULT_ROLES.join(''))) {
    throw new Error('Telephone requires the original four-bar interleaved pattern, eighths, duty .8, no lead, pluck or space. Use sounds telephone');
  }
  for (let i = 0; i < 32; i++) {
    if (holds[i % pitches.length] || pitches[i % pitches.length] == null ||
        pitches[i % pitches.length] !== pitches[(i - i % 8) % pitches.length]) {
      throw new Error('Telephone needs one repeated chord root per bar. Use sounds telephone');
    }
  }
  defs.push(['ring', 'mod(floor(24 · x), 3)'], ['a', '(x > −4) · (x < 0)']);
  return `${root} + 4 · (ring > 0.5) + (3 + a) · (ring > 1.5)`;
}

// f is the phase of a score step. A tied continuation skips new attacks.
export function shapeLead({ lead, root, plucked, phase: f, unit, attack, bars, defs }) {
  if (!lead) return plucked;
  const d = lead.depth;
  switch (lead.kind) {
    case 'cowbell': return plucked;
    case 'orbit': {
      const rate = { half: 2, beat: 1, pair: .5 }[lead.period];
      defs.push(['orbitTime', `${bars * rate / 4} · (x + 8) + ${lead.phase}`],
        ['cycle', 'mod(orbitTime, 1)'], ['side', '1 − 2 · mod(floor(orbitTime / 2), 2)']);
      const curve = {
        mirror: 'sin(π · cycle / 2) · cos(π · cycle)',
        coil: 'sin(2 · π · cycle) · (1 − 0.65 · cycle)',
        swell: 'sin(π · cycle)^2',
      }[lead.shape];
      return `${root} + ${d} · side · ${curve}`;
    }
    case 'lab': return `${plucked} + ${attack}${expression(lead.instrument, f)}`;
    case 'bell': return `${plucked} + ${attack}${d} · sin(${2 * lead.cycles} · π · ${f}) · exp(−5 · ${f})`;
    case 'vibrato': return `${plucked} + ${d} · sin(${Number((2 * unit * lead.hz).toFixed(8))} · π · (x + 8))`;
    case 'scoop': return `${root} − ${attack}${d} · exp(−9 · ${f})`;
    case 'glass': return `${plucked} + ${attack}${d} · (sin(74 · π · ${f}) + 0.55 · sin(119 · π · ${f})) · exp(−6 · ${f})`;
    case 'octave': return `${plucked} + ${attack}12 · (${f} >= 0.5)`;
    case 'siren': return `${root} + ${attack}${d} · sin(π · ${f})^2`;
    case 'fall': return `${root} − ${attack}${d} · ${f}^3`;
  }
}

export const percussionPitch = {
  snare: 's < 0.32, 12 + 7 · exp(−16 · s) + 4 · sin(140 · π · s)',
  rim: 's < 0.105, 24 + 11 · exp(−60 · s) + 3 · sin(230 · π · s)',
  clap: 's < 0.36, piecewise(mod(s, 0.12) < 0.077, 10 + 8 · exp(−44 · mod(s, 0.12)) + 6 · sin(174 · π · s), 0/0)',
  tick: 's < 0.075, 38 + 5 · exp(−52 · s) + 5 · sin(390 · π · s)',
};
export function roleFormula(rows, bars) {
  if (rows.length !== bars) throw new Error('Interleaved rhythm needs one row per bar');
  // Eight digits per arm avoid precision loss. Absolute indexing includes x=-8.
  const chunks = rows.join('').match(/.{8}/g);
  const arms = chunks.slice(0, -1).map((row, i) => `${bars} · (x + 8) < ${8 * (i + 1)}, ${Number(row)}`);
  return `mod(floor(piecewise(${arms.join(', ')}, ${Number(chunks.at(-1))}) / 10^(7 − floor(mod(${bars} · (x + 8), 8)))), 10)`;
}

// Read back the engine's actual y values. A single quarter-step note label
// can land on an ornament or a snare instead of the written root.
export function checkVoice(engine, handle, {
  lead, reply, glide, bars, unit, rhythm, kick, pitches, holds, steps, duty, pluck, offset, style,
}) {
  const roles = style === 'interleaved' ? (rhythm ?? DEFAULT_ROLES).join('') : null;
  // Four probes per telephone pitch (including the gated tail), at least
  // twelve per step and enough to cover the 64-slot legacy switch.
  const probes = lead?.kind === 'lab' ? 800 : reply ? 48 : lead?.kind === 'bell' ? 4 * lead.cycles : lead?.kind === 'glass' ? 240 : 16;
  const xs = Float64Array.from({ length: steps * probes }, (_, i) => 16 * (i + .413) / (steps * probes) - 8);
  const y = engine.eval(handle, xs);
  let leadSamples = 0;
  const heard = new Set();
  for (const [i, x] of xs.entries()) {
    const position = (x + 8) / 16;
    const step = Math.floor(position * steps);
    const j = step % pitches.length;
    const f = position * steps - step;
    const v = position * bars * 8 % 1;
    const u = position * bars * 16 % 1;
    const role = roles ? roles[Math.floor(position * roles.length)] : '3';
    let expected = NaN;
    if (role === '1' && v < .8) expected = kick + (8 - kick) * Math.exp(-8 * v);
    if (role === '2' && v < .75) expected = 7 + 6 * Math.exp(-6 * v) + 2.5 * Math.sin(170 * Math.PI * v);
    if (role === '4' && u < .8) expected = 15 + 4 * Math.exp(-6 * u) + 2 * Math.sin(90 * Math.PI * u);
    if (role === '3' && pitches[j] !== null && (f < duty || holds[(j + 1) % pitches.length])) {
      leadSamples++;
      heard.add(step);
      expected = pitches[j] - offset;
      const voice = lead?.on && !lead.on.includes(step) ? null : lead;
      const kind = voice?.kind;
      if (reply) {
        const top = x > -4 && x < 0 ? 8 : 7;
        expected += [0, 4, top][Math.floor(f * 12) % 3];
      } else if (kind === 'orbit') {
        const time = position * 4 * bars * ({ half: 2, beat: 1, pair: .5 }[voice.period]) + voice.phase;
        const a = time % 1;
        const bend = voice.shape === 'mirror' ? Math.sin(Math.PI*a/2)*Math.cos(Math.PI*a)
          : voice.shape === 'coil' ? Math.sin(2*Math.PI*a)*(1-.65*a) : Math.sin(Math.PI*a)**2;
        expected += voice.depth * (-1)**Math.floor(time/2) * bend;
      } else if (!holds[j]) {
        if (kind === 'scoop') expected -= voice.depth * Math.exp(-9 * f);
        else if (kind === 'siren') expected += voice.depth * Math.sin(Math.PI * f) ** 2;
        else if (kind === 'fall') expected -= voice.depth * f ** 3;
        else expected += pluck * Math.exp(-18 * f);
        if (kind === 'lab') expected += displacement(voice.instrument, f);
        if (kind === 'bell') expected += voice.depth * Math.sin(2 * Math.PI * voice.cycles * f) * Math.exp(-5 * f);
        if (kind === 'octave' && f >= .5) expected += 12;
        if (kind === 'glass') expected += voice.depth * (Math.sin(74*Math.PI*f) + .55*Math.sin(119*Math.PI*f)) * Math.exp(-6*f);
      }
      if (kind === 'vibrato') expected += voice.depth * Math.sin(2 * Math.PI * voice.hz * unit * (x + 8));
      if (glide) expected += glide.bend * Math.max(0,position*steps-glide.fromStep)/(steps-glide.fromStep);
      if (style === 'backroom') expected += .12 * Math.sin(Math.PI * x / 4) + .04 * Math.sin(7 * Math.PI * x);
    }
    const actual = y[i] * 7.79;
    if (Number.isNaN(expected) ? !Number.isNaN(actual) : !(Math.abs(actual - expected) < .001)) {
      throw new Error(`Voice mismatch at step ${step}, phase ${f.toFixed(3)}, role ${role}: expected ${expected}, got ${actual}`);
    }
  }
  if (lead && !leadSamples) throw new Error('No audible lead slots. Check rests, duty and role 3 in rhythm');
  for (const step of lead?.on ?? []) {
    if (!heard.has(step)) throw new Error(`Step ${step} is masked by percussion or silence`);
  }
  return { probes: xs.length, leadSamples, ...(reply ? { replySteps: [...heard] } : {}) };
}
