// A bounded pitch vocabulary. No user expression, path or executable code is interpolated.
import { z } from 'zod';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { STUDIO_ROOT } from './projects.mjs';

const bank = path.join(STUDIO_ROOT, 'instruments');
const name = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
const range = z.number().min(30).max(260);
const text = z.string().trim().min(1).max(300);
const term = z.object({
  amount: z.number().min(-36).max(36).refine(n => Math.abs(n) >= .001),
  decay: z.number().min(.001).max(150).optional(),
  cycles: z.number().min(.001).max(200).optional(),
  squared: z.boolean().optional(),
  power: z.number().int().min(1).max(5).optional(),
}).strict().refine(t => !t.squared || t.cycles, 'squared needs cycles');
const rules = z.object({
  cue: text, avoid: text,
  styles: z.array(z.enum(['dreamcore','backroom','rage_heavy_808','hardtekk','metal'])).nonempty().optional(),
  bpm: z.tuple([range, range]).optional(),
  maxHits: z.number().int().min(1).max(64).optional(),
  minGap: z.number().positive().max(32).optional(),
}).strict();
export const instrument = z.object({
  id: name, role: z.enum(['lead','bass','percussion']),
  terms: z.array(term).min(1).max(6), rules,
  pitch: z.number().min(-15).max(45).optional(),
  duration: z.number().min(.03).max(1).optional(),
}).strict().superRefine((v, ctx) => {
  const issue = message => ctx.addIssue({code:'custom',message});
  if (v.rules.bpm && v.rules.bpm[0] > v.rules.bpm[1]) issue('BPM minimum exceeds maximum');
  if (v.role === 'percussion' ? v.pitch == null || !v.duration : v.pitch != null || v.duration != null)
    issue('Only percussion requires pitch and duration');
  if (v.role !== 'lead' && v.terms.some(t => t.power)) issue('power requires bounded lead phase');
  if (v.terms.reduce((sum,t) => sum + Math.abs(t.amount),0) > 48) issue('Combined term depth exceeds 48');
});
export const instrumentRef = z.union([name, instrument]);
export const labVoice = z.object({ instrument: instrumentRef }).strict();

export async function loadInstrument(ref, role, dir = bank) {
  const value = instrumentRef.parse(ref);
  const spec = typeof value === 'string'
    ? instrument.parse(JSON.parse(await readFile(path.join(dir, value + '.json'), 'utf8')))
    : value;
  if (typeof value === 'string' && spec.id !== value) throw new Error('Instrument file and id disagree');
  if (role && spec.role !== role) throw new Error(`${spec.id} is for ${spec.role}, not ${role}`);
  return spec;
}
export async function listInstruments(dir = bank) {
  const files = await readdir(dir).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
  return Promise.all(files.filter(f => f.endsWith('.json')).sort().map(f => loadInstrument(f.slice(0,-5), null, dir)));
}
export async function registerInstrument(value, dir = bank) {
  const spec = instrument.parse(value);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, spec.id + '.json');
  await writeFile(file, JSON.stringify(spec, null, 2) + '\n', { flag: 'wx' });
  return file;
}

// All placement constraints use eighths over the whole pass, including the loop seam.
export function checkPlacement({ id, rules }, style, bpm, length, hits) {
  const fail = reason => { throw new Error(`${id}: ${reason}. ${rules.cue}`); };
  if (['arc','interleaved'].includes(style)) fail('unsupported style ' + style);
  if (!hits.length || hits.length > (rules.maxHits ?? Infinity)) fail('invalid hit count ' + hits.length);
  if (rules.minGap && hits.some((h,i) => (hits[i+1] ?? length + hits[0]) - h < rules.minGap))
    fail('minimum gap is ' + rules.minGap + ' eighths');
}
export function expression(spec, clock) {
  return '(' + spec.terms.map(t => {
    const factors = [t.amount < 0 ? '(−' + -t.amount + ')' : String(t.amount)];
    if (t.cycles) factors.push(`sin(${2*t.cycles} · π · ${clock})` + (t.squared ? '^2' : ''));
    if (t.decay) factors.push(`exp(−${t.decay} · ${clock})`);
    if (t.power) factors.push(clock + '^' + t.power);
    return factors.join(' · ');
  }).join(' + ') + ')';
}
export function displacement(spec, t) {
  return spec.terms.reduce((sum, term) => {
    const osc = term.cycles ? Math.sin(2*Math.PI*term.cycles*t) : 1;
    return sum + term.amount * (term.squared ? osc*osc : osc) *
      Math.exp(-(term.decay ?? 0)*t) * t**(term.power ?? 0);
  }, 0);
}
