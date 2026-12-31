import { z } from 'zod';
import { assertSlug } from './projects.mjs';
import { recipeSchema } from './recipe.mjs';
import { DEFAULT_ROLES } from './sounds.mjs';
import { parseNoteToken } from './composer.mjs';

export const hookSchema = z.object({
  id: z.string(), title: z.string().min(1),
  bpm: z.number().min(40).max(240).default(150),
  subdiv: z.enum(['8th','16th']).default('8th'),
  melody: z.array(z.string()).min(2).max(64),
  root: z.string().default('E2').describe('Root for layered mixes. Signal always uses E2.'),
  anchors: z.array(z.number().int().nonnegative()).default([])
    .describe('Zero-based attacks in the written cell that must survive at least once in Signal.'),
}).strict();

// Keep the original Signal switch intact. Quantize the *report* to the lead
// grid, without moving the attacks to make a metric look better.
export function arrangeHook(input) {
  const { id, title, bpm, subdiv, melody, root, anchors } = hookSchema.parse(input);
  assertSlug(id);
  const slots = subdiv === '16th' ? 64 : 32;
  const stride = 64 / slots;
  if (slots % melody.length) throw new Error('Use a cell length that divides ' + slots);
  const cell = melody.map(note => parseNoteToken(note));
  if (parseNoteToken(root).kind !== 'note') throw new Error('Give the layered bass a pitch');
  for (const [i,note] of cell.entries()) {
    if (note.kind === 'hold' && (!i || cell[i-1].kind === 'rest')) throw new Error('Unattached hold at ' + i);
  }
  const roles = DEFAULT_ROLES.join('');
  const heard = [], masked = [], kicks = [];
  for (let i = 0; i < slots; i++) {
    const role = roles[i * stride];
    if (role === '1' && (i * stride) % 2 === 0) kicks.push(i / (2 / stride));
    if (cell[i % cell.length].kind === 'note') (role === '3' ? heard : masked).push(i);
  }
  if (!heard.length) throw new Error('Signal masks every attack. Place a reply on role 3.');
  const survives = new Set(heard.map(i => i % cell.length));
  const lost = cell.flatMap((n,i) => n.kind === 'note' && !survives.has(i) ? [i] : []);
  for (const i of anchors) {
    if (cell[i]?.kind !== 'note') throw new Error('Anchor ' + i + ' needs a note attack in the cell');
    if (!survives.has(i)) throw new Error('Signal masks anchor ' + i + '. Move it to a reply or use a layered mix.');
  }
  const warnings = [];
  if (lost.length) warnings.push('Signal removes these cell attacks on every pass: ' + lost.join(', '));
  if (new Set(cell.filter(n => n.kind === 'note').map(n => n.semi)).size < 2)
    warnings.push('One pitch. Listen for a distinctive rhythm or add a pitched answer.');
  if (bpm < 145) warnings.push('The hardtekk pass shares this slower tempo. Compare a faster build.');
  const recipe = recipeSchema.parse({
    id, title, artist: 'soundfunc', source: 'Original hook study', bpm, bars: 4, subdiv, melody,
    evidence: { anchors, signal: { heard, masked, lost, kickEighths: kicks }, warnings },
    parts: [
      { id: 'pure', label: '01 · Pure melody', style: 'dreamcore', wave: 'warm', duty: .84, pluck: 2.2 },
      { id: 'signal', label: '02 · Signal bass', style: 'interleaved', leadFrom: 'pure',
        wave: 'raw', rhythm: [...DEFAULT_ROLES], bass: { note: 'E2' } },
      { id: 'bounce', label: '03 · Heavy 808', style: 'rage_heavy_808', leadFrom: 'pure',
        wave: 'warm', bass: { note: root, cycle: 16, hits: [0,3,6,9,12], sustain: .95 } },
      { id: 'tekk', label: '04 · Hardtekk', style: 'hardtekk', leadFrom: 'pure',
        duty: .62, bass: { note: root, voice: 'tekk', cycle: 8, hits: [0,2,4,6], sustain: .76 },
        percussion: 'rim', snares: [2,6,10,14,18,22,26,30], hats: [1,5,9,13,15,17,21,25,29,31,31.5] },
    ],
  });
  return recipe;
}
