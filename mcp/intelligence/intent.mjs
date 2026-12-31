import { z } from 'zod';
import { rackSchema } from './performance.mjs';
import { instrument } from '../lib/instruments.mjs';

const dial = z.number().min(0).max(1);
export const intentFields = {
  engine: z.enum(['formula', 'rack']).optional(),
  rack: rackSchema
    .optional()
    .describe('Native controls. hits in eighths. false disables a lane. Use instead of formula sounds.'),
  complexity: dial.optional().describe('0 sparse, 1 busy. Independent of kick energy.'),
  maxNotes: z.number().int().min(1).max(12).optional().describe('Distinct lead pitches, excluding bends.'),
  bounce: dial.optional(),
  variation: dial.optional(),
  novelty: dial.optional(),
  motionDepth: z.number().positive().max(9).optional(),
  motionPeriod: z.enum(['half', 'beat', 'pair']).optional(),
  motion: z
    .enum(['notes', 'mirror', 'coil', 'swell'])
    .optional()
    .describe(
      'For originals omit motion. Use legato in mood for connected notes. Curves are for preserved melodies.',
    ),
  bassMode: z.enum(['pulse', 'undertow', 'tekk', 'steel', 'sub', 'bounce', 'growl', 'rubber']).optional(),
  design: z
    .object({
      role: z.enum(['lead', 'bass', 'percussion']),
      attack: z.number().min(-24).max(24),
      decay: z.number().positive().max(150).default(12),
      ripple: z.number().min(0).max(8).default(1),
      cycles: z.number().positive().max(180).default(5),
    })
    .strict()
    .optional()
    .describe('Inline pitch envelope in semitones, time in lead steps or eighths.'),
};

export function designVoice(input) {
  const { role, attack, decay, ripple, cycles } = input;
  const terms = [];
  if (attack) terms.push({ amount: attack, decay });
  if (ripple) terms.push({ amount: ripple, decay: decay / 3, cycles });
  if (!terms.length) throw new Error('Give the instrument a nonzero attack or ripple');
  const spec = instrument.parse({
    id: 'custom-' + role,
    role,
    terms,
    ...(role === 'percussion' && { pitch: 17, duration: 0.24 }),
    rules: {
      cue: 'Allow the attack to settle before the next hit.',
      avoid: 'Overlap with a second transient.',
    },
  });
  return { instrument: spec };
}

export function normalizeGenre(b) {
  let key = b.genre
    .toLowerCase()
    .trim()
    .replace(/[-_ ]+/g, ' ');
  if (key.startsWith('slow ')) {
    b.mood = ('slow ' + b.mood).trim();
    key = key.slice(5);
  }
  const style = {
    'hard tekk': 'hardtekk',
    'drift phonk': 'drift',
    'hard wave': 'hardwave',
    'murder phonk': 'phonk',
    'dark modern phonk': 'phonk',
    'modern phonk': 'phonk',
    'dark phonk': 'phonk',
    'dark hardtekk': 'hardtekk',
    electronic: 'hardwave',
  };
  b.genre = Object.hasOwn(style, key) ? style[key] : key;
  if (key === 'murder phonk' || (b.genre === 'phonk' && /murder/i.test(b.mood))) b.direction = 'murder';
  else if (b.genre === 'phonk' && (/modern|dark/.test(key) || /slow|modern|atmospheric/i.test(b.mood)))
    b.direction = 'modern';
  else if (b.genre === 'hardtekk' && (/dark/.test(key) || /dark|slow/i.test(b.mood)))
    b.direction = 'pressure';
  if (key.startsWith('dark ') && !/\bdark\b/i.test(b.mood)) b.mood = ('dark ' + b.mood).trim();
  return b;
}

// Named controls always win. Energy drives the drums, leaving a spare hook
// possible over a high-energy drop. Reference traits are optional soft priors.
export function intent(b, p, influences) {
  const wants = (re) => re.test(b.mood.toLowerCase());
  const simple = wants(/\b(simple|minimal|few notes|sparse|pure)\b/);
  const hypnotic = wants(/\b(hypnotic|looping|trance|repetitive)\b/);
  const ref = influences.find((r) => r.continuous);
  const moving = b.motionDepth || b.motionPeriod || b.orbit;
  const motion = b.motion ?? (moving ? 'mirror' : 'notes');
  if (motion === 'notes' && (b.motionDepth || b.motionPeriod || b.orbit))
    throw new Error('Use a curve for motion settings');
  const complexity =
    b.complexity ?? (simple ? 0.16 : wants(/busy|complex|dense/) ? 0.82 : motion !== 'notes' ? 0.12 : 0.39);
  const variation = b.variation ?? (hypnotic ? 0.22 : wants(/evolving|surpris/) ? 0.83 : 0.52);
  const bounce = b.bounce ?? (wants(/bounc|syncopat|swing/) ? 0.92 : (p.bounce ?? 0.53));
  const novelty = b.novelty ?? (wants(/unique|original|unusual|fresh/) ? 0.95 : 0.54);
  const maxNotes = b.maxNotes ?? (motion !== 'notes' ? 2 : 2 + Math.round(4 * complexity));
  const density = 0.23 + complexity * 0.53 + (p.density - 0.55) * 0.47;
  return {
    motion,
    connected: motion === 'notes' && wants(/continuous|legato|connected/),
    complexity,
    variation,
    bounce,
    novelty,
    maxNotes,
    density,
    depth: b.motionDepth ?? (ref ? Math.max(1, Math.min(6, Math.round(ref.span * 2) / 4)) : undefined),
  };
}
