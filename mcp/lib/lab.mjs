import { z } from 'zod';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { instrument, registerInstrument } from './instruments.mjs';
import { recipeSchema, resolveParts } from './recipe.mjs';
import { composeFormula } from './composer.mjs';
import { inspectFormula, renderMedia } from './renderer.mjs';
import { renderAudition } from './audition.mjs';
import { STUDIO_ROOT } from './projects.mjs';

export const experimentSchema = z.object({
  control: recipeSchema.shape.parts.element,
  bpm: recipeSchema.shape.bpm,
  candidates: z.array(instrument).min(1).max(6),
  on: z.array(z.number().int().nonnegative()).nonempty().optional(),
  decision: z.object({
    id: z.string(), trial: z.string().regex(/^[a-f0-9]{64}$/),
    reason: z.string().trim().min(1).max(500),
  }).strict().optional(),
}).strict();

function patch(role, ref, base, on) {
  if (role === 'lead') return { lead: { kind:'lab', instrument:ref, on } };
  if (role === 'bass') return { bass: { ...base.bass, voice: { instrument:ref } } };
  return { percussion: { instrument:ref } };
}

// A decision is tied to the score, every candidate, their actual equations and audio.
// The registration pass re-renders so editing a proposal invalidates the old decision.
export async function runLab(input, root = STUDIO_ROOT) {
  const { decision, ...trialInput } = experimentSchema.parse(input);
  const { control, bpm, candidates, on } = trialInput;
  const role = candidates[0].role;
  const ids = ['control', 'audition-matched', ...candidates.map(c => c.id)];
  if (new Set(ids).size !== ids.length || candidates.some(c => c.role !== role))
    throw new Error('Use distinct candidate IDs and one shared role');
  if (on && role !== 'lead') throw new Error('Only lead trials accept on');
  if (control.roll) throw new Error('Use a melody grid in lab trials. Compare polyphonic rolls with build --audition');
  if (!control.wave) throw new Error('Set control.wave to keep processing fixed');
  if (role === 'bass' && (!control.bass?.hits || !control.bass.sustain))
    throw new Error('Fix bass hits and sustain in the control');
  const [base] = resolveParts({parts:[{ ...control, id:'control' }]});
  const hash = createHash('sha256').update(JSON.stringify(trialInput));
  const dir = path.join(root, '.data', 'lab', hash.copy().digest('hex'));
  const reports = [], formulas = [];
  const audio = new Set();
  for (const spec of [null, ...candidates]) {
    const id = spec?.id ?? 'control';
    const part = { ...base, ...(spec && patch(role,spec,base,on)), bpm };
    const mix = await composeFormula(part);
    const { code, unit, bars, space } = mix;
    const options = { code, unit, bars, space, wave:base.wave };
    const check = await inspectFormula(options);
    const { rms, peak } = check.audioStats;
    if (!rms || !(peak < 1) || Object.values(check.warnings).some(Boolean))
      throw new Error(`${id} failed audio checks: ${JSON.stringify(check.warnings)}`);
    const outPath = path.join(dir, id + '.wav');
    const { seconds } = await renderMedia({ ...options, outPath, format:'wav' });
    const digest = createHash('sha256').update(await readFile(outPath)).digest('hex');
    if (audio.has(digest)) throw new Error(id + ' sounds identical to an earlier take');
    audio.add(digest);
    hash.update(code).update(digest);
    reports.push({ id, code, unit, seconds, rms, peak, outPath, observedAttacks:check.bassAttacks });
    formulas.push(mix);
  }
  const trial = hash.digest('hex');
  const audition = renderAudition(dir, reports, formulas);
  const report = { trial, audition, reports };
  const file = path.join(dir, 'trial.json');
  if (!decision) {
    await writeFile(file, JSON.stringify({ ...report, ...trialInput }, null, 2));
    return report;
  }
  if (trial !== decision.trial || JSON.parse(await readFile(file,'utf8')).trial !== trial)
    throw new Error('Trial changed. Audition the new comparison first');
  const selected = candidates.find(c => c.id === decision.id);
  if (!selected) throw new Error('Choose a candidate ID from this trial');
  const registered = await registerInstrument(selected, path.join(root,'instruments'));
  await writeFile(path.join(dir, selected.id + '-decision.json'), JSON.stringify(decision,null,2));
  return { ...report, registered, patch:patch(role,selected.id,base,on) };
}
