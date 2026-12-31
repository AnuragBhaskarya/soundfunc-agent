// One source for the picker, exact-name lookup and reusable recipe patches.
import { readFile } from 'node:fs/promises';
import { STUDIO_WAVES } from '../../mix.js';
import { Engine, build } from '../../engine.js';
import { programText, rawScore } from '../../program.js';
import { composeFormula } from './composer.mjs';
import { listInstruments } from './instruments.mjs';
import { CORE_PRESETS_FILE, saveProject } from './projects.mjs';
import { soundLibrary } from './sounds.mjs';

const names = {
  pluck: 'Dry key pluck',
  cowbell: 'Twin metal cowbell',
  orbit: 'Mirrored glide',
  pulse: 'Pulsing Hardtekk kick',
  undertow: 'Undertow sub kick',
  bell: 'Phonk cowbell stab',
  vibrato: 'Warm vibrato',
  scoop: 'Rising saw scoop',
  glass: 'Glass music box',
  octave: 'Chiptune octave jump',
  siren: 'Siren arch',
  fall: 'Tape pitch fall',
  bounce: 'Diving 808',
  sub: 'Round sub',
  tekk: 'Hardtekk kick',
  steel: 'Metal impact kick',
  rubber: 'Rubber rebound',
  growl: 'Motor growl',
  snare: 'Pitch snap snare',
  rim: 'Wood rim',
  clap: 'Triple burst clap',
  tick: 'Needle hi-hat',
  slap: 'Slapback echo',
  chamber: 'Short chamber reverb',
  hall: 'Long hall reverb',
  telephone: 'Telephone chord reply',
  'felt-keys': 'Felt piano flutter',
  'dust-thud': 'Dust thud kick',
  'paper-crack': 'Paper crack snare',
  sizzle: 'Sizzle hat spray',
};

export async function catalog() {
  const bank = soundLibrary();
  const rows = [];
  function add(role, item, name = names[item.id] ?? item.id.replaceAll('-', ' ')) {
    const label = role + ' · ' + name;
    if (rows.some((row) => row.id === item.id || row.label === label))
      throw new Error('Duplicate sound ' + item.id);
    rows.push({ ...item, role, label, name });
  }
  for (const row of bank.leads) add('Lead', row);
  for (const row of bank.bass) add('Bass', row);
  for (const row of bank.percussion) add('Drum', row);
  for (const { id, role, rules } of await listInstruments()) {
    const voice = { instrument: id };
    const patch =
      role === 'lead'
        ? { lead: { kind: 'lab', ...voice }, wave: 'warm', pluck: 0 }
        : role === 'bass'
          ? { bass: { voice, note: 'E2', cycle: 8, hits: [0, 1, 4, 5], sustain: 0.56 } }
          : { percussion: voice, snares: [2, 6] };
    add({ lead: 'Lead', bass: 'Bass', percussion: 'Drum' }[role], { id, rules, patch });
  }
  for (const { id, space } of bank.spaces) add('Space', { id, patch: { space } });
  add('Reply', { id: 'telephone', example: bank.example, cue: bank.rules[0] });
  for (const { id, label } of STUDIO_WAVES)
    add('Wave', { id: 'wave-' + id, patch: { wave: id } }, label.replace(' (default)', ''));
  for (const preset of JSON.parse(await readFile(CORE_PRESETS_FILE, 'utf8')))
    add('Pattern', { id: 'core-' + preset.id, preset }, preset.label);
  return rows;
}

export const soundSlot = r => ['tick', 'sizzle'].includes(r.id) ? 'Hat' : r.role;

export function findSound(bank, query) {
  const raw = query.trim().toLowerCase();
  const aliases = new Map([
    ['808','bounce'], ['808 bass','bounce'], ['sub bass','sub'], ['cow bell','cowbell'],
    ['phonk cowbell','cowbell'], ['trig siren','orbit'], ['hi hat','tick'], ['hi-hat','tick'],
    ['hihat','tick'], ['hat','tick'], ['hardtekk','pulse'], ['heavy kick','pulse'],
  ]);
  const key = aliases.get(raw) ?? raw;
  const found = bank.find((r) => [r.id, r.name, r.label].some((s) => s.toLowerCase() === key));
  if (found) return found;
  const matches = bank.filter(r => key && r.name.toLowerCase().includes(key));
  if (matches.length === 1) return matches[0];
  const hint = matches.length ? 'Choose ' + matches.map(r => r.id).join(', ') : 'Use catalog for names.';
  throw new Error('Unknown sound "' + query + '". ' + hint);
}

export async function lookup(query) {
  const rows = await catalog();
  if (!query) return rows.map(({ id, label }) => [id, label]);
  return findSound(rows, query);
}

// A solo is a real formula with silent lanes removed. Preserve y2 on bass
// because the kick processors read that lane. Telephone stays in context.
export async function demo(row) {
  const { id, label, role, patch, rules } = row;
  if (row.preset) return { ...row.preset, id, label };
  const bass = role === 'Bass',
    drum = role === 'Drum';
  const bpm = Math.min(rules?.bpm?.[1] ?? 260, Math.max(150, rules?.bpm?.[0] ?? 30));
  const score = {
    bars: 4,
    bpm,
    subdiv: '8th',
    style: 'dreamcore',
    melody: ['E4', 'REST', 'E4', 'REST', 'E4', 'REST', 'E4', 'REST'],
    ...patch,
  };
  if (role === 'Space')
    Object.assign(score, {
      melody: ['E4', 'REST', 'REST', 'REST', 'B4', 'REST', 'REST', 'REST'],
      wave: 'warm',
      duty: 0.48,
    });
  if (role === 'Wave')
    Object.assign(score, { melody: ['E3', '=', 'REST', 'B3', 'E4', '=', 'G4', 'REST'], pluck: 0 });
  if (role === 'Reply') Object.assign(score, row.example);
  if (id === 'orbit') score.melody = ['E4', '=', '=', '=', '=', '=', '=', 'R'];
  if (role === 'Lead' && ['vibrato', 'felt-keys'].includes(id))
    score.melody = ['E4', '=', '=', 'REST', 'E4', '=', '=', 'REST'];
  if (role === 'Lead' && ['siren', 'fall'].includes(id)) score.melody = ['E4', 'REST', 'REST', 'REST'];
  if (bass || drum) {
    score.style = 'rage_heavy_808';
    if (drum) {
      score.bass = { note: 'E2' };
      const hits = id === 'rim' ? [0, 3, 6] : id === 'clap' ? [2, 6] : patch.snares;
      const cycle = hits.at(-1) < 8 ? 8 : 16;
      score.snares = Array.from({ length: 32 / cycle }, (_, i) => hits.map((h) => h + i * cycle)).flat();
    }
  }
  const mix = await composeFormula(score);
  let { display, defs } = mix;
  if (bass) {
    display = '0/0';
    defs = defs.filter(([n]) => ['y2', 'm', 't', 'B', 'z'].includes(n));
  } else if (drum) {
    display = defs.find(([n]) => n === 'y3')[1];
    defs = defs.filter(([n]) => n === 's' || n === 'p');
  }
  if (bass || drum) {
    const engine = new Engine();
    const built = await build(engine, null, programText(display, defs), { unit: mix.unit });
    engine.release(built.h);
  }
  return {
    id,
    label,
    ...rawScore(display, defs),
    unit: mix.unit,
    wave: score.wave ?? mix.wave,
    ...(mix.space && { space: mix.space }),
  };
}

export async function installLibrary() {
  const parts = [];
  for (const row of await catalog()) parts.push(await demo(row));
  const title = 'Sound Library';
  await saveProject({ id: 'sound-library', title, source: 'Soundfunc catalog', parts, replace: true });
  return title;
}
