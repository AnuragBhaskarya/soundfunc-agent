import { checkSignal } from '../intelligence/acoustics.mjs';
import { performanceFor } from '../intelligence/performance.mjs';
import { compare as comparePerformance } from '../../performance.js';
import { audit, compareCatalog, mixCheck, fingerprints } from '../intelligence/assessment.mjs';
import { events, signature } from '../intelligence/theory.mjs';
import { record } from '../intelligence/memory.mjs';
// Validate processed audio without exporting media or returning formulas to the model.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { composeFormula } from './composer.mjs';
import { composeRoll } from './roll.mjs';
import { catalog, findSound, soundSlot } from './catalog.mjs';
import { recipeSchema, resolveParts } from './recipe.mjs';
import { assertSlug, PROJECTS_DIR, saveProject } from './projects.mjs';

const split = (v) => (typeof v === 'string' ? v.trim().split(/\s+/) : v);
const words = (s) => s.replaceAll('-', ' ').replace(/\b\w/g, (c) => c.toUpperCase());

// Style is the engine mode. Genre is an optional starting arrangement, applied
// before an agent's choice of patch, rhythm, register and phrasing.
function arrangement(genre, bars) {
  const repeat = (hits) => Array.from({ length: bars }, (_, i) => hits.map((h) => 8 * i + h)).flat();
  const bass = (voice, hits, sustain) => ({ voice, hits, cycle: 8, sustain });
  switch (genre) {
    case undefined:
    case 'melody':
      return { style: 'dreamcore' };
    case 'dreamcore':
      return {
        style: 'dreamcore',
        wave: 'warm',
        pluck: 0.7,
        duty: 0.82,
        space: { kind: 'chamber', wet: 0.14 },
      };
    case 'backroom':
      return { style: 'backroom', pluck: 0.5, duty: 0.76 };
    case 'phonk':
      return {
        style: 'rage_heavy_808',
        lead: { kind: 'bell' },
        pluck: 1.8,
        duty: 0.63,
        bass: bass('bounce', [0, 3, 6], 0.88),
        snares: repeat([4]),
      };
    case 'drill':
      return {
        style: 'rage_heavy_808',
        bass: bass('sub', [0, 3.5, 5.5], 0.83),
        snares: repeat([4]),
        hats: repeat([0, 1, 2.5, 5, 7, 7.5]),
        duty: 0.67,
      };
    case 'hardtekk':
      return {
        style: 'hardtekk',
        bass: bass('tekk', [0, 2, 4, 6], 0.74),
        hats: repeat([1, 3, 5, 7]),
        duty: 0.6,
      };
    case 'metal':
      return { style: 'metal', bass: bass('steel', [0, 2, 3.5, 4, 6], 0.67), duty: 0.55 };
    case 'house':
      return {
        style: 'rage_heavy_808',
        bass: bass('bounce', [0, 2, 4, 6], 0.52),
        wave: 'warm',
        snares: repeat([2, 6]),
        percussion: 'clap',
        hats: repeat([1, 3, 5, 7]),
      };
    default:
      throw new Error('Unknown genre ' + genre + '. Use a style and explicit rhythm for other genres.');
  }
}

export async function expandRecipe(input, loadedBank) {
  const recipe = structuredClone(input);
  assertSlug(recipe.id);
  recipe.title ??= words(recipe.id);
  if (recipe.melody != null) recipe.melody = split(recipe.melody);
  recipe.parts ??= [{ id: 'main' }];
  const bank = loadedBank ?? (recipe.parts.some((p) => p.sounds) ? await catalog() : []);
  const lengths = new Map();
  recipe.parts = recipe.parts.map((p) => {
    const { genre, sounds = [], ending, ...part } = p;
    assertSlug(part.id, 'part id');
    part.label ??= words(part.id);
    const bars = part.bars ?? lengths.get(part.leadFrom) ?? recipe.bars ?? 4;
    lengths.set(part.id, bars);
    if (![1, 2, 3, 4].includes(bars)) throw new Error('Use 1–4 bars per part');
    if (!part.leadFrom) {
      part.bars = bars;
      part.subdiv ??= recipe.subdiv ?? (part.roll || recipe.roll ? '16th' : '8th');
    }
    if (!Array.isArray(sounds)) throw new Error('Use an array of sound names');
    if (part.melody != null) part.melody = split(part.melody);
    if (ending != null) {
      const cell = part.melody ?? recipe.melody;
      const count = bars * (part.subdiv === '16th' ? 16 : 8);
      const notes = split(ending);
      if (part.leadFrom || !cell?.length || count % cell.length || !notes.length || notes.length > count)
        throw new Error('Apply ending to a repeating melody before linking any mixes');
      part.melody = Array.from({ length: count }, (_, i) => cell[i % cell.length]);
      part.melody.splice(-notes.length, notes.length, ...notes);
    }
    if (genre && part.style) throw new Error('Choose genre or style');
    if (
      part.rack &&
      genre &&
      !['melody', 'phonk', 'hardtekk', 'metal', 'house', 'drill', 'dreamcore', 'backroom'].includes(genre)
    )
      throw Error('Use sf_ideas for style names or pass rack without genre');
    if (part.rack && part.style && part.style !== 'rack') throw Error('Use style rack with native controls');
    if (part.style === 'rack' && !part.rack) throw Error('Supply native rack controls for style rack');
    if (part.rack && sounds.length) throw Error('Choose rack or formula sounds, not both');
    const defaults = part.rack ? { style: 'rack' } : arrangement(genre, bars);
    const roles = new Set();
    for (const sound of sounds) {
      const row = findSound(bank, sound);
      const { patch, id } = row,
        role = soundSlot(row);
      if (!patch) throw new Error(id + ' is a complete pattern. Use catalog ' + id + ' for its score.');
      if (roles.has(role)) throw new Error('Use one sound per role in a part: ' + role);
      roles.add(role);
      if (role === 'Hat') {
        defaults.hatVoice = patch.percussion;
        if (!part.hats)
          defaults.hats = Array.from({ length: bars }, (_, i) => [1, 3, 5, 7].map((h) => 8 * i + h)).flat();
      } else if (role === 'Bass') {
        // A demo note is not evidence of the harmonic root for a new score.
        defaults.bass = { ...patch.bass };
        delete defaults.bass.note;
        if (!genre) defaults.style = 'rage_heavy_808';
      } else {
        const wave = defaults.wave;
        Object.assign(defaults, patch);
        if (id === 'pluck') delete defaults.lead;
        if (roles.has('Wave') && role !== 'Wave') defaults.wave = wave;
        if (role === 'Drum' && !part.snares) {
          const cycle = patch.snares.at(-1) < 8 ? 8 : 16;
          defaults.snares = Array.from({ length: Math.ceil((bars * 8) / cycle) }, (_, i) =>
            patch.snares.map((h) => i * cycle + h),
          )
            .flat()
            .filter((h) => h < bars * 8);
        }
      }
    }
    const resolved = { ...defaults, ...part };
    if (defaults.bass) resolved.bass = { ...defaults.bass, ...part.bass };
    if (roles.has('Wave') && (part.tone || part.roll || recipe.roll))
      throw new Error('An additive patch owns its waveform');
    if (
      roles.has('Lead') &&
      !roles.has('Wave') &&
      !part.wave &&
      ['tekk', 'steel'].includes(resolved.bass?.voice)
    )
      delete resolved.wave;
    if (!part.wave && !roles.has('Wave') && ['pulse', 'undertow'].includes(resolved.bass?.voice)) {
      resolved.wave = resolved.bass.voice + (resolved.lead?.kind === 'cowbell' ? '-bell' : '');
    }
    if (!part.wave && !roles.has('Wave') && resolved.lead?.kind === 'cowbell' && !resolved.wave)
      resolved.wave = 'cowbell';
    return resolved;
  });
  return recipeSchema.parse(recipe);
}

export async function compileRecipe(recipe, signals) {
  const parts = [];
  for (const p of resolveParts(recipe)) {
    try {
      if (
        ['rage_heavy_808', 'hardtekk', 'metal'].includes(p.style) &&
        !p.bass?.roots?.length &&
        p.bass?.note == null
      )
        throw new Error('Choose bass.note or bass.roots for this phrase');
      if (p.tone && (p.style !== 'dreamcore' || p.roll || p.wave))
        throw new Error('Use tone with a plain melody and no wave override');
      if (p.rack) {
        const { part, graph } = await comparePerformance(performanceFor(p, recipe.bpm));
        if (signals) signals.push(checkSignal(graph, p.bars));
        parts.push({ ...part, id: p.id, label: p.label });
        continue;
      }
      const compose = p.roll ? composeRoll : composeFormula;
      const mix = await compose({ ...p, bpm: recipe.bpm, verifyGates: true });
      if (mix.warnings.length)
        throw new Error(mix.warnings.join(' ') + ' Choose the intended playable octave explicitly.');
      const tone = p.tone ?? mix.tone;
      parts.push({
        id: p.id,
        label: p.label,
        unit: mix.unit,
        display: mix.display,
        defs: mix.defs,
        ...(tone && { tone }),
        ...(p.space && { space: p.space }),
        ...(p.wave || mix.wave !== 'raw' ? { wave: p.wave ?? mix.wave } : {}),
      });
      if (signals) signals.push(await mixCheck(parts.at(-1), p.bars));
    } catch (error) {
      throw new Error(p.id + ' — ' + error.message);
    }
  }
  return parts;
}

// Both transports use the same evidence, decisions and verification. Reads
// do not consume a take. Never let an optional history failure undo a save.
function resolveInput(input, take) {
  if (!take) return { input };
  const decisions = {};
  for (const p of input.parts ?? []) {
    decisions[p.id] = {
      motion: p.use?.includes('motion'),
      fix: !!Object.keys(p.fix ?? {}).length && !p.melody && !p.ending,
    };
  }
  return { input: review(take, input), take: { ...take, decisions } };
}
async function prepare(input, take) {
  if (!take && !input.id)
    throw Error('Use sf_ideas for a brief or supply a take or a complete recipe with id');
  if (!take && !input.parts && !input.melody && !input.roll)
    throw Error('Use sf_ideas for a brief. A finished score needs events.');
  if (take && input.evidence && ['reviewed', 'comparison'].some((k) => k in input.evidence))
    throw Error('Measured evidence is generated by the source workflow');

  const edit = resolveInput(input, take);
  const recipe = await expandRecipe(edit.input);
  const report = audit(recipe, edit.take);
  const limit = take?.recipe.evidence?.pitchLimit;
  if (limit && report.parts.some((p) => p.phrasing?.pitches > limit))
    throw Error('Reopen sf_ideas with a larger maxNotes or keep the requested pitch budget');
  return { recipe, report };
}
// An intentional silence is a release, not an infinite gain improvement.
function transitions(parts, signals) {
  const delta = (a, b) => (a && b ? +(20 * Math.log10(b / a)).toFixed(2) : null);
  return parts.flatMap((p, i) => {
    if (!i || p.label !== 'drop') return [];
    const before = signals[i - 1],
      after = signals[i];
    return [
      {
        from: parts[i - 1].id,
        to: p.id,
        gapBeats:
          parts[i - 1].bass?.end == null ? undefined : (parts[i - 1].bars * 8 - parts[i - 1].bass.end) / 2,
        entryDb: delta(before.lastBeatRms, after.firstBeatRms),
        lowChangeDb: delta(before.lowRms, after.lowRms),
      },
    ];
  });
}
export async function assess(input, take, mix = false) {
  const { recipe, report } = await prepare(input, take);
  const signals = mix ? [] : undefined;
  await compileRecipe(recipe, signals);
  await compareCatalog(recipe, report);
  if (signals) {
    report.parts.forEach((p, i) => {
      p.audio = signals[i];
    });
    report.transitions = transitions(recipe.parts, signals);
  }
  return report;
}
async function remember(row) {
  try {
    await record(row);
  } catch {
    console.error('Soundfunc could not update local music history.');
  }
}
export async function produce(input, replace = false, take) {
  const identity = take?.recipe ?? input;
  const ctx = {
    project: input.id ?? identity.id,
    genre: identity.evidence?.genre ?? identity.parts?.[0]?.genre,
    mood: identity.evidence?.mood,
  };
  try {
    return await writeScore(input, replace, take, ctx);
  } catch (error) {
    if (!/exists\. Edit/.test(error.message) && typeof ctx.project === 'string') {
      const issue = /bass|kick/i.test(error.message)
        ? 'Check bass roots, hit spacing and register'
        : /preserved|source correction/i.test(error.message)
          ? 'Review source changes before saving'
          : /range|silent|octave/i.test(error.message)
            ? 'Check rests and pitch range'
            : 'Check recipe fields and patch placement';
      await remember({ ...ctx, outcome: 'failed', issue });
    }
    throw error;
  }
}
async function writeScore(input, replace, take, ctx) {
  const { recipe, report } = await prepare(input, take);
  if (recipe.evidence?.intent && report.listening) {
    recipe.evidence.listening = report.listening;
    recipe.evidence.features = (
      report.parts.find((p, i) => recipe.parts[i].label === 'drop') ??
      report.parts.find((p, i) => recipe.parts[i].bass) ??
      report.parts[0]
    ).phrasing;
  }
  if (report.mode === 'recreation' && !take?.cues) {
    const { reviewed, comparison } = recipe.evidence ?? {};
    if (
      !['melody', 'tempo', 'support', 'bass', 'drums'].every((key) => reviewed?.[key]) ||
      !recipe.parts.every((p) => comparison?.[p.id])
    )
      throw new Error(
        'Unverified recreation. Use sf_recreate for a timed edit or pass the sf_sketch take. A written reason is not source evidence.',
      );
  }
  if (report.parts.some((p) => p.needsReview))
    throw new Error('Explain the source correction in evidence.reason or use hybrid.');
  if (take?.cues) {
    if (take.recipe.parts.length !== recipe.parts.length)
      throw new Error('Preserve the requested section count.');
    recipe.evidence = {
      ...recipe.evidence,
      mode: 'recreation',
      comparison: Object.fromEntries(report.parts.map((p) => [p.id, p.fidelity])),
      reviewed: fingerprints(recipe, ['melody', 'tempo', 'support', 'bass', 'drums']),
    };
  }

  const { id, title, bpm, artist, source, key } = recipe;
  const dir = path.join(PROJECTS_DIR, id);
  if (!replace) {
    for (const name of ['recipe.json', 'project.json']) {
      try {
        await readFile(path.join(dir, name));
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      throw new Error(id + ' exists. Edit its full recipe and use replace to rebuild.');
    }
  }
  if (replace) {
    const existing = await readFile(path.join(dir, 'project.json'), 'utf8')
      .then(JSON.parse)
      .catch((e) => {
        if (e.code !== 'ENOENT') throw e;
      });
    const missing = existing?.parts.filter((p) => !recipe.parts.some((q) => q.id === p.id));
    if (missing?.length)
      throw Error(
        'Preserve existing parts in the replacement recipe: ' + missing.map((p) => p.id).join(', '),
      );
  }
  const signals = [];
  const parts = await compileRecipe(recipe, signals);
  if (recipe.evidence?.engine === 'rack') recipe.evidence.transitions = transitions(recipe.parts, signals);
  await saveProject({
    id,
    title,
    bpm,
    artist,
    source,
    key,
    parts,
    replace: true,
    recipe,
    createOnly: !replace,
  });
  for (const p of resolveParts(recipe)) {
    await remember({
      ...ctx,
      outcome: 'saved',
      part: p.id,
      mode: report.mode,
      pattern: signature(events(p)),
      ...(replace && { revision: true }),
    });
  }
  if (take?.cues && !recipe.evidence.reason) {
    for (const p of input.parts ?? [])
      if (p.fix) {
        const edits = Object.entries(p.fix)
          .slice(0, 10)
          .map(([i, n]) => i + '=' + n)
          .join(', ');
        await remember({
          ...ctx,
          part: p.id,
          outcome: 'correct',
          detail: ('Reviewed ' + p.id + ' steps ' + edits).slice(0, 400),
        });
      }
  }
  if (report.mode === 'recreation' && recipe.evidence?.reason)
    await remember({ ...ctx, outcome: 'correct', detail: String(recipe.evidence.reason).slice(0, 400) });
  return title;
}

// A source sketch stays immutable. The agent only needs to resend its choices.
// A failed compilation can be retried from the same evidence without decoding.
export function review({ recipe, cues }, { parts = [], ...changes }) {
  if (!Array.isArray(parts)) throw Error('Use recipe.parts as an array of {id,fix} edits');
  const result = structuredClone({ ...recipe, ...changes });
  if (recipe.evidence && Object.hasOwn(changes, 'evidence')) {
    if (!changes.evidence || typeof changes.evidence !== 'object' || Array.isArray(changes.evidence))
      throw Error('Retain take evidence. Supply an object with a reason.');
    if (['mode', 'locks', 'preserve', 'intent', 'pitchLimit', 'engine'].some((k) => k in changes.evidence))
      throw new Error('Select a new workflow or source to change preservation.');
    result.evidence = { ...recipe.evidence, ...changes.evidence };
  }
  const ids = new Set();
  for (const { id, use = [], fix = {}, ...edits } of parts) {
    const part = result.parts.find((p) => p.id === id);
    if (!part || ids.has(id)) throw new Error('Expected a unique sketch part id: ' + id);
    ids.add(id);
    const evidence = cues?.[id] ?? {};
    for (const choice of use) {
      if (!['tone', 'motion', 'bass', 'support', 'drums'].includes(choice) || !evidence[choice])
        throw new Error(id + ' has no such suggestion: ' + choice);
      const value = structuredClone(evidence[choice]);
      if (choice === 'drums' && !use.includes('bass'))
        throw new Error('Use measured drums together with bass');
      if (choice === 'motion' || choice === 'drums') Object.assign(part, value);
      else part[choice] = value;
      if (choice === 'bass' && !part.genre) part.style = 'rage_heavy_808';
    }
    if (edits.genre) delete part.style;
    if (edits.bass && part.bass) {
      if (edits.bass.note != null) delete part.bass.roots;
      if (edits.bass.roots) delete part.bass.note;
      edits.bass = { ...part.bass, ...edits.bass };
    }
    if (edits.rack && part.rack) {
      const merged = { ...part.rack, ...edits.rack };
      for (const k of ['kick', 'sub', 'bass', 'saw'])
        if (edits.rack[k]) merged[k] = { ...part.rack[k], ...edits.rack[k] };
      edits.rack = merged;
    }
    Object.assign(part, edits);
    if (Object.keys(fix).length) {
      const melody = [...split(part.melody ?? result.melody)];
      for (const [key, value] of Object.entries(fix)) {
        if (!/^\d+$/.test(key) || Number(key) >= melody.length) throw new Error('Invalid note index ' + key);
        melody[Number(key)] = value;
      }
      part.melody = melody;
    }
  }
  return result;
}
