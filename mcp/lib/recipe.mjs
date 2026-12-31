import { rackSchema } from '../intelligence/performance.mjs';
import { rollSchema, toneSchema } from './roll.mjs';
import { replyVoice, percussionVoice, bassVoice, leadVoice, rhythmSchema, spaceSchema } from './sounds.mjs';
import { z } from 'zod';
import { STUDIO_WAVES } from '../../mix.js';

const token = z.union([z.string(), z.number(), z.null()]);
export const glideSchema = z.object({
  fromStep: z.number().int().nonnegative(), bend: z.number().min(-48).max(48),
}).strict();
const phrase = {
  glide: glideSchema.optional(),
  roll: rollSchema.optional(),
  bars: z.number().int().min(1).max(4).optional(),
  subdiv: z.enum(['8th', '16th']).optional(),
  startSec: z.number().nonnegative().optional(),
  melody: z.array(token).min(2).max(64).optional(),
  tuningCents: z.number().min(-100).max(100).optional(),
  duty: z.number().positive().max(1).optional(),
  pluck: z.number().min(0).max(12).optional(),
};
export const styles = z.enum(['dreamcore', 'rage_heavy_808', 'interleaved', 'hardtekk', 'metal', 'backroom', 'arc']);
export const waveform = z.enum(STUDIO_WAVES.map(w => w.id));
export const bassPattern = z.object({
  voice: bassVoice.optional(),
  roots: z.array(z.union([z.string(), z.number()])).nonempty().optional(),
  note: z.union([z.string(), z.number()]).optional(),
  cycle: z.number().int().min(1).max(32).optional().describe('Length in eighths. Use 32 for four independent bars.'),
  hits: z.array(z.number()).nonempty().optional().describe('Increasing eighth offsets. Use .5 for sixteenths.'),
  end: z.number().positive().max(32).optional().describe("Hard release in eighths within the bass cycle"),
  sustain: z.number().positive().max(1).optional(),
}).strict();

export const accompaniment = {
  support: z.object({ notes: z.array(token).min(2).max(64), duty: z.number().positive().max(1) }).strict().optional(),
  hatVoice: percussionVoice.optional(),
  hats: z.array(z.number()).nonempty().optional(),
};
export const recipeSchema = z.object({
  ...phrase,
  id: z.string(), title: z.string().min(1), bpm: z.number().min(30).max(260),
  artist: z.string().optional(), source: z.string().optional(), key: z.string().optional(),
  evidence: z.unknown().optional(),
  parts: z.array(z.object({
    ...phrase, ...accompaniment, rack:rackSchema.optional(), leadFrom: z.string().min(1).optional(),
    id: z.string(), label: z.string().min(1), style: z.union([styles,z.literal('rack')]), wave: waveform.optional(), tone: toneSchema.optional(),
    reply: replyVoice.optional(), percussion: percussionVoice.optional(),
    lead: leadVoice.optional(), rhythm: rhythmSchema.optional(), space: spaceSchema.optional(),
    bass: bassPattern.optional(), snares: z.array(z.number()).optional(),
  }).strict()).nonempty(),
}).strict();

// Verify the actual y2 gates instead of relying on the packed formula or a score.
export function checkKicks(plan, bars, attacks, maxShake) {
  if (plan.sustain === 1) throw new Error('Leave a gap between hard kicks (sustain < 1)');
  const expected = [];
  for (let start = 0; start < bars * 8; start += plan.cycle) {
    for (const hit of plan.hits) expected.push(start + hit);
  }
  if (maxShake < .8 || expected.length !== attacks.length ||
      expected.some((hit, i) => Math.abs(hit - attacks[i]) > .005)) {
    throw new Error(`Kick check failed. Expected [${expected}], got [${attacks}], shake ${maxShake}`);
  }
}

// A paired mix inherits the dry phrase once. Keeping the note grid in one
// place prevents a correction from changing only one half of the pair.
export function resolveParts(recipe) {
  const earlier = new Map();
  return recipe.parts.map(part => {
    if (earlier.has(part.id)) throw new Error(`Duplicate part id: ${part.id}`);
    let source = recipe;
    if (part.leadFrom) {
      source = earlier.get(part.leadFrom);
      if (!source) throw new Error(`${part.id}: leadFrom must name an earlier part`);
      for (const field of ['bars', 'subdiv', 'startSec', 'tuningCents', 'melody', 'roll', 'glide']) {
        if (part[field] !== undefined) throw new Error(`${part.id}: remove ${field} or leadFrom`);
      }
    }
    const resolved = { ...part };
    for (const key of Object.keys(phrase)) resolved[key] ??= source[key];
    if (!resolved.bars || !resolved.subdiv || (!!resolved.melody === !!resolved.roll)) {
      throw new Error(`${part.id}: supply bars, subdiv and melody or roll (choose one)`);
    }
    earlier.set(part.id, resolved);
    return resolved;
  });
}
