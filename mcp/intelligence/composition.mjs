import { timingBonus } from './taal.mjs';
import { phraseBeam, rankAudio } from './search.mjs';
import { direction, orchestrate, voiceFor, listening } from './direction.mjs';
import { translate } from '../../performance.js';
import { compileProgram, programText } from '../../program.js';
import { performanceFor } from './performance.mjs';
import { composeHook, groove, musicalScore } from './hooks.mjs';
import { intent, intentFields, normalizeGenre, designVoice } from './intent.mjs';
import { graphTraits, gridTraits } from './traits.mjs';
import { fingerprints } from './assessment.mjs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { assertSlug } from '../lib/projects.mjs';
import { resolveParts } from '../lib/recipe.mjs';
import { expandRecipe, review } from '../lib/produce.mjs';
import { checkPlacement } from '../lib/instruments.mjs';
import { catalog, findSound, soundSlot } from '../lib/catalog.mjs';
import { knowledge, profile } from './knowledge.mjs';
import { history, lessonsFor, reference, corpus } from './memory.mjs';
import {
  name,
  mod,
  closest,
  events,
  phrase,
  signature,
  similarity,
  voiceLead,
  midi,
  tokens,
  inferKey,
} from './theory.mjs';

export const fields = ['melody', 'rhythm', 'bass', 'sound', 'support', 'tempo', 'drums'];
const field = z.enum(fields);
const source = z.string().min(1).max(150);
export const briefSchema = z
  .object({
    ...intentFields,
    id: z.string(),
    title: z.string().optional(),
    genre: z.string().default('melody'),
    mood: z.string().max(120).default(''),
    energy: z.number().min(0).max(1).default(0.55),
    seed: z.string().max(128).optional(),
    key: z.string().optional(),
    bpm: z.number().min(30).max(260).optional(),
    bars: z.number().int().min(1).max(4).optional(),
    sounds: z.array(z.string()).max(5).optional(),
    harmony: z.boolean().optional(),
    buildGap: z
      .number()
      .min(0.5)
      .max(2)
      .multipleOf(0.5)
      .optional()
      .describe('Release before a drop, in beats'),
    arrangement: z
      .array(z.enum(['intro', 'hook', 'build', 'drop', 'break', 'return']))
      .nonempty()
      .max(6)
      .optional(),
    subdiv: z.enum(['8th', '16th']).optional(),
    pulse: z.enum(['steady','free']).optional().describe('Weight exposed timing more strongly or skip pulse ranking.'),
    motif: z.string().max(128).optional(),
    inspire: z.array(source).max(4).optional(),
    source: source.optional(),
    sourceEdits: z.record(z.unknown()).optional(),
    keep: z.array(field).optional(),
    donors: z.record(field, source).optional(),
    count: z.number().int().min(1).max(3).default(3),
  })
  .strict(
    'Unknown brief field. Use arrangement for sections, rack for native roles and maxNotes for pitch count.',
  );

function random(seed) {
  let x = createHash('sha256').update(seed).digest().readUInt32LE() || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}
const pick = (pool, rng) => pool[Math.floor(rng() * pool.length)];
const nearestBass = (p) => name(36 + mod(p));
// Respect all source onsets and ties. With a written motif, keep the first
// bar verbatim and touch only its response. A rhythm donor supplies no pitch.
function develop(p, b, grid, index, art) {
  const width = b.subdiv === '16th' ? 16 : 8;
  const seed = tokens(grid?.melody ?? b.motif);
  if (!grid && seed.length !== width) throw new Error('Motif must occupy one bar including rests');
  const sounding = (x) => !['R', 'REST', '-', '--', '00', null, '=', 'HOLD', 'TIE', '_'].includes(x);
  const first = seed.find(sounding);
  if (first == null) throw new Error('Motif needs a pitched attack');
  const degrees = [0, 1, 2, 4, -1, -2].slice(0, art.maxNotes);
  const form = ['answer', 'suspension', 'inversion', 'echo'][index % 4];
  const melody = [];
  for (let bar = 0; bar < b.bars; bar++) {
    const row = Array.from({ length: width }, (_, i) => seed[(bar * width + i) % seed.length]);
    const last = row.findLastIndex(sounding);
    let n = 0;
    for (const [i, tok] of row.entries()) {
      if (!sounding(tok) || (!grid && !bar)) {
        melody.push(tok);
        continue;
      }
      if (grid) {
        const degree =
          degrees[
            (n++ * (1 + (index % 3)) + Math.floor(index / 3) + (bar % 2 && i === last ? 1 : 0)) %
              degrees.length
          ];
        melody.push(name(p.scale.pitch(degree)));
      } else if (art.variation === 0 || form === 'echo') {
        melody.push(tok);
      } else if (bar === b.bars - 1 && i === last) {
        melody.push(name(closest([p.scale.pitch(form === 'suspension' ? 1 : 0)], midi(tok))));
      } else if (bar === b.bars - 2 && form === 'inversion') {
        melody.push(name(closest(p.scale.steps, 2 * midi(first) - midi(tok))));
      } else melody.push(tok);
    }
  }
  return { form, melody };
}

// Fit a chord under each bar. Give accented or held pitches more weight
// than short passing tones and favor small movements of the inner voice.
function harmonize(part, scale, pedal) {
  const notes = events(part);
  let last, previous;
  const progression = [];
  for (let i = 0; i < part.bars; i++) {
    const slice = notes.filter(([t]) => Math.floor(t / 16) === i);
    const choices = scale.steps.map((_, degree) => {
      const triad = scale.chord(degree),
        voicing = voiceLead(triad, last);
      const fits = slice.reduce(
        (sum, [t, p, d]) =>
          sum + (triad.some((q) => mod(p - q) === 0) ? 1 : 0) * (t % 4 === 0 ? 2 : 1) * Math.sqrt(d),
        0,
      );
      const distance = last ? voicing.reduce((s, n, j) => s + Math.abs(n - last[j]), 0) : 0;
      const score =
        fits + (!i && !degree ? 2 : 0) - (previous === degree ? (pedal ? -1 : 1.6) : 0) - 0.12 * distance;
      return { score, degree, voicing, root: nearestBass(triad[0]) };
    });
    const best = choices.sort((a, b) => b.score - a.score)[0];
    last = best.voicing;
    previous = best.degree;
    progression.push(best);
  }
  return progression;
}
function accompaniment(b, p, part, harmony, rng, art) {
  const rhythm = b.heavy ? groove(b, p, part, harmony, art, rng) : {};
  if (!b.harmony) return rhythm;
  const width = part.subdiv === '16th' ? 16 : 8,
    notes = events(part);
  const voices = Array(width * b.bars).fill('R');
  for (let i = 0; i < b.bars; i++) {
    const { voicing } = harmony[i];
    const here = notes.filter(([t]) => Math.floor(t / 16) === i);
    const open = [0, 4, 8, 12].filter((t) => !here.some(([s, , d]) => s <= 16 * i + t && s + d > 16 * i + t));
    // Answer the exposed melody in a gap or a consonant lower inversion.
    const t = pick(open.length ? open : [0, 8], rng);
    const lead = here.find(([s, , d]) => s <= 16 * i + t && s + d > 16 * i + t)?.[1];
    const tone =
      voicing.find((n) => lead === undefined || [3, 4, 7, 8, 9].includes(mod(lead - n))) ?? voicing[1];
    voices[i * width + (t * width) / 16] = name(tone);
  }
  return { ...rhythm, support: { notes: voices, duty: 0.84 } };
}
function arrange(b, base) {
  if (!b.arrangement) return [base];
  return b.arrangement.map((role, i) => {
    const id = role + '-' + (i + 1);
    const part = { ...base, id, label: role };
    // Keep the gap on the written subdivision. Let the last drum answer
    // finish before it, even at fast tempos and with swung hats.
    const gap = 2 * (b.buildGap ?? (b.native && b.art.variation > 0.75 ? (b.energy > 0.65 ? 0.5 : 1.5) : 1));
    const stop = b.bars * 8 - gap;
    const width = part.subdiv === '16th' ? 16 : 8;
    if (['intro', 'break'].includes(role)) {
      delete part.bass;
      delete part.snares;
      delete part.hats;
      delete part.percussion;
      part.genre = 'melody';
      delete part.hatVoice;
      part.sounds = base.sounds.filter((id) => !b.rhythmPatches.has(id));
      delete part.support;
    }
    if (['intro', 'break', 'build', 'return'].includes(role)) {
      const cut =
        role === 'intro' ? width / 2 : role === 'build' ? (gap * width) / 8 : role === 'return' ? 1 : 0;
      const melody = tokens(base.melody);
      part.melody = melody.map((t, j) =>
        j >= melody.length - cut || (role === 'break' && j % width >= width / 2) ? 'R' : t,
      );
      // A break can cut a tie that crosses a bar line.
      for (let j = 1; j < part.melody.length; j++)
        if (part.melody[j - 1] === 'R' && ['=', 'HOLD', 'TIE', '_'].includes(part.melody[j]))
          part.melody[j] = 'R';
      if (!events(part).length) part.melody = melody;
      if (part.lead?.on) {
        const on = part.lead.on.filter((i) => part.melody[i] !== 'R');
        if (on.length) part.lead = { ...part.lead, on };
        else delete part.lead;
      }
      // A removed ornament must not fall back to colouring every attack.
      if (base.lead?.on && !part.lead) part.sounds = part.sounds.filter((id) => id !== base.lead.kind);
      if (role === 'build' && part.bass) {
        if (part.hats) part.hats = part.hats.filter((t) => t < stop);
        if (b.native && b.energy > 0.45) {
          const occupied = new Set(events(part).map(([t]) => t / 2));
          const roll = new Set(part.hats ?? []);
          for (let t = stop - 0.5; t >= Math.max(0, stop - 4); t -= stop - t >= 2 ? 1 : 0.5)
            if ((!occupied.has(t) || b.energy > 0.8) && !part.snares?.includes(t)) roll.add(t);
          part.hats = [...roll].sort((a, c) => a - c);
        }
        if (!part.hats?.length) {
          delete part.hats;
          part.sounds = part.sounds.filter((id) => !['tick', 'sizzle'].includes(id));
        }
        if (part.snares) part.snares = part.snares.filter((t) => t < stop);
        const count = part.bass.hits.filter((t) => t < stop).length;
        part.bass = {
          ...part.bass,
          end: stop,
          hits: part.bass.hits.slice(0, count),
          roots: part.bass.roots.slice(0, count),
        };
        delete part.support;
      }
    }
    return part;
  });
}
const soundKeys = ['lead', 'wave', 'duty', 'pluck', 'space', 'tone'];
async function importPart(ref, takes, edits) {
  const [id, partId, ...extra] = ref.split('/');
  if (extra.length) throw new Error('Use source/part');
  const take = takes?.get(id);
  if (edits && !take) throw new Error('sourceEdits applies to a sketch take');
  const recipe = take ? await expandRecipe(edits ? review(take, edits) : take.recipe) : await reference(id);
  const part = resolveParts(recipe).find((p) => !partId || p.id === partId);
  if (!part || !part.melody) throw new Error('Select an existing grid melody in ' + ref);
  const cues = take?.cues?.[part.id];
  const selected = { ...part, bpm: recipe.bpm };
  if (!selected.bass && cues?.bass) selected.bass = cues.bass;
  if (!selected.support && cues?.support) selected.support = cues.support;
  if (cues?.drums) Object.assign(selected, cues.drums);
  if (!selected.tone && cues?.tone) selected.tone = cues.tone;
  return { part: selected, label: recipe.id + '/' + part.id };
}
function copy(target, src, keys) {
  for (const key of keys) if (src[key] !== undefined) target[key] = structuredClone(src[key]);
}
function compare(a, b) {
  return b.score - a.score;
}
export async function ideas(input, takes) {
  const b = normalizeGenre(briefSchema.parse(input));
  assertSlug(b.id);
  if (b.buildGap && !b.arrangement?.includes('build')) throw Error('Choose a build section for buildGap.');
  const rows = await history(),
    bank = await corpus(rows);
  const imports = new Map();
  const get = async (ref) => {
    if (!imports.has(ref))
      imports.set(ref, await importPart(ref, takes, ref === b.source ? b.sourceEdits : undefined));
    return imports.get(ref);
  };
  const primary = b.source && (await get(b.source));
  if (!primary && b.keep?.length) throw new Error('keep requires a source');
  const origins = {},
    locked = {};
  for (const k of b.keep ?? (primary ? ['melody', 'tempo'] : [])) {
    locked[k] = primary.part;
    origins[k] = primary.label;
  }
  for (const [k, v] of Object.entries(b.donors ?? {})) {
    const donor = await get(v);
    locked[k] = donor.part;
    origins[k] = donor.label;
  }
  if (locked.melody && locked.rhythm && locked.melody !== locked.rhythm)
    throw new Error('Melody includes timing. Keep rhythm alone to rewrite pitches.');
  const fixed = locked.melody ?? locked.rhythm;
  if (b.motif && fixed) throw new Error('A fixed melody or rhythm already supplies the motif');
  if (fixed && b.subdiv && fixed.subdiv !== b.subdiv)
    throw new Error('Preserve source subdivision for melody or rhythm');
  if (fixed?.style === 'interleaved')
    throw new Error('An interleaved role pattern hides part of its grid. Use a sketch of the audible lead.');
  if (locked.sound && ['interleaved', 'arc', 'backroom'].includes(locked.sound.style))
    throw new Error(
      'Use a transferable lead patch or a tone sketch for a style with built-in pitch movement.',
    );
  if (locked.drums && !locked.drums.snares?.length && !locked.drums.hats?.length)
    throw new Error('No drum lanes in donor');
  if (b.arrangement && Object.keys(locked).length)
    throw new Error('Choose one transformation per preserved phrase. Arrange original hooks separately.');
  if (locked.tempo && b.bpm && b.bpm !== locked.tempo.bpm) throw new Error('Release tempo to change BPM');
  b.bars ??= fixed?.bars ?? primary?.part.bars ?? 4;
  for (const [key, part] of Object.entries(locked)) {
    if (!['tempo', 'sound'].includes(key) && part.bars !== b.bars)
      throw new Error('Match bar counts for ' + key);
    if (['bass', 'support'].includes(key) && !part[key])
      throw new Error('No measured ' + key + ' in ' + origins[key]);
  }
  b.key ??= fixed && locked.melody ? inferKey(events(fixed))[0] : undefined;
  const p = profile(b);

  // Soft inspiration uses aggregate rhythmic and interval traits, never the
  // donor pitch sequence. Exact transfers must go through locked roles.
  const influences = [];
  for (const ref of b.inspire ?? []) {
    try {
      const { part, label } = await get(ref);
      influences.push(gridTraits(part, label));
    } catch (e) {
      if (e.code !== 'NO_RECIPE') throw e;
      influences.push(await graphTraits(...ref.split('/')));
    }
  }
  if (influences.length) {
    const avg = (k) => influences.reduce((v, r) => v + r[k], 0) / influences.length;
    p.density = (p.density + Math.min(1, avg('density'))) / 2;
    p.delay = 0.12 + 0.65 * avg('delayed');
    p.wide = avg('wide') > 0.35;
  }
  b.bpm ??= locked.tempo?.bpm ?? p.bpm;
  b.heavy = !!p.bass;
  if ((locked.bass || locked.drums) && !b.heavy) throw new Error('Choose a layered genre for bass or drums');
  if (locked.sound?.tone && b.heavy) throw new Error('Additive sound requires a plain melody');

  b.styleBase = p.base ?? b.genre;

  const { weights, preferences, taste } = lessonsFor(rows, b);
  // A listener can move defaults gradually. Do not override explicit controls.
  for (const { traits, sign, axis } of preferences) {
    if (!axis || axis === 'texture') {
      const id = traits.leadColor;
      if (id) weights.set(id, (weights.get(id) ?? 0) + 0.35 * sign);
    }
  }
  const rng = random(b.seed ?? b.id),
    sounds = await catalog();
  const requested = [...(b.sounds ?? []), ...(b.bassMode ? [b.bassMode] : [])].map((s) =>
    findSound(sounds, s),
  );
  const slots = new Set(requested.map(soundSlot));
  b.orbit = requested.some((r) => r.id === 'orbit');
  b.explicitLead = slots.has('Lead') || locked.sound || b.design?.role === 'lead';
  if (
    locked.melody?.lead?.kind !== 'orbit' &&
    ((b.motion && b.motion !== 'notes') ||
      b.motionDepth ||
      b.motionPeriod ||
      requested.some((r) => ['siren', 'orbit'].includes(r.id)))
  )
    throw Error(
      'Use pitched notes for originals. For a connected phrase use mood "legato" and ties in the motif.',
    );
  const art = intent(b, p, influences);
  const plan = direction(b);
  if (
    !fixed &&
    !b.motif &&
    !influences.length &&
    ['hardtekk', 'phonk', 'melody'].includes(b.genre) &&
    art.motion === 'notes'
  ) {
    const rolls = bank
      .filter((e) => e.project === 'liberando-melodias' && e.articulation)
      .map((e) => e.articulation);
    if (rolls.length) {
      const accent = Array.from(
        { length: 16 },
        (_, i) => rolls.reduce((s, r) => s + r.accent[i], 0) / rolls.length,
      );
      const gate = rolls.reduce((s, r) => s + r.gate, 0) / rolls.length;
      art.phrasing = { accent, gate };
      if (
        b.complexity === undefined &&
        !/sparse|simple|minimal|few notes|pure|busy|dense|complex/i.test(b.mood)
      )
        art.density = (art.density + Math.min(0.95, accent.reduce((s, n) => s + n, 0) / 8)) / 2;
    }
  }
  if (['sound', 'bass', 'drums'].some((k) => locked[k]?.rack))
    throw Error(
      'For native backing edits open sf_daw with project and part. Use keep melody or rhythm to recompose.',
    );

  const formula = !!(
    b.sounds?.length ||
    b.design ||
    b.bassMode ||
    locked.sound ||
    locked.drums ||
    locked.bass
  );
  const native =
    b.engine === 'rack' ||
    !!b.rack ||
    (!formula && (b.direction || b.genre === 'hardtekk') && b.engine !== 'formula');
  if (native && (formula || b.engine === 'formula'))
    throw Error(
      'Choose rack controls or formula sounds, bassMode, design and locked backing. Keep melody or rhythm for a rack hybrid.',
    );
  if (native && !b.heavy && ['kick', 'sub', 'bass', 'saw'].some((k) => b.rack?.[k]))
    throw Error('Choose a layered genre for low rack lanes');
  if (native)
    for (const lane of ['kick', 'sub', 'bass', 'saw']) {
      const hits = b.rack?.[lane]?.hits;
      if (hits?.some((t, i) => t >= b.bars * 8 || (i && t <= hits[i - 1])))
        throw Error(lane + ' hits must increase within ' + b.bars * 8 + ' eighths');
    }
  if (plan.space && b.complexity === undefined && !/busy|dense|complex/i.test(b.mood)) art.density *= 0.8;
  b.art = art;
  b.preferences = preferences;
  b.native = !!native;
  b.lockedLead = !!locked.melody;
  const advice = await knowledge({ ...b, key: p.key, project: primary?.label.split('/')[0] }, rows);
  if (locked.melody?.lead?.kind === 'orbit') art.motion = locked.melody.lead.shape;

  const custom = b.design && designVoice(b.design);
  const designRole = { lead: 'Lead', bass: 'Bass', percussion: 'Drum' }[b.design?.role];
  if (designRole && slots.has(designRole)) throw new Error('Choose design or named patch for ' + designRole);
  if (designRole) slots.add(designRole);
  if (!native && art.motion !== 'notes' && !slots.has('Lead') && locked.melody?.lead?.kind !== 'orbit') {
    requested.push(findSound(sounds, 'orbit'));
    slots.add('Lead');
  }
  if (
    !native &&
    art.motion !== 'notes' &&
    locked.melody?.lead?.kind !== 'orbit' &&
    !requested.some((r) => r.id === 'orbit')
  )
    throw new Error('Continuous motion needs the orbit lead');
  if (
    (locked.sound && designRole === 'Lead') ||
    (locked.bass && designRole === 'Bass') ||
    (locked.drums && designRole === 'Drum')
  )
    throw new Error('Release the donor role before designing it');
  if (!b.heavy && ['Drum', 'Bass'].includes(designRole))
    throw new Error('Choose a layered genre for that design');
  b.rhythmPatches = new Set(sounds.filter((r) => ['Drum', 'Bass'].includes(r.role)).map((r) => r.id));
  const style =
    {
      phonk: 'rage_heavy_808',
      drill: 'rage_heavy_808',
      house: 'rage_heavy_808',
      hardtekk: 'hardtekk',
      metal: 'metal',
      backroom: 'backroom',
    }[b.styleBase] ?? 'dreamcore';
  // BPM and familiar genres affect ranking. Only real synthesis limits prevent placement.
  function familiar(r) {
    const { bpm, styles } = r.rules ?? {};
    return (!bpm || (b.bpm >= bpm[0] && b.bpm <= bpm[1])) && (!styles || styles.includes(style));
  }
  if (locked.sound && requested.some((r) => ['Lead', 'Wave', 'Space'].includes(r.role)))
    throw new Error('Use a sound donor or named lead patches');
  if (requested.some((r) => !r.patch))
    throw new Error('Choose individual instrument patches, not a complete pattern');
  if (requested.some((r) => ['Drum', 'Bass'].includes(r.role)) && !b.heavy)
    throw new Error('Use a layered genre for bass or drums');
  if (requested.some((r) => (r.role === 'Drum' && locked.drums) || (r.role === 'Bass' && locked.bass)))
    throw new Error('Release the corresponding locked layer before selecting a different sound');
  if (new Set(requested.map(soundSlot)).size !== requested.length)
    throw new Error('Choose one named patch per role');
  if (!b.source && b.sourceEdits) throw new Error('sourceEdits needs a sketch');
  if (b.source && !Object.keys(locked).length)
    throw new Error('Choose a role to keep or use inspire for loose influences');
  if (
    [locked.bass, locked.melody, locked.support]
      .filter(Boolean)
      .some((part, _, a) => (part.tuningCents ?? 0) !== (a[0].tuningCents ?? 0))
  )
    throw new Error('Locked pitched voices must share tuning');

  const byId = new Map(sounds.map((r) => [r.id, r]));
  // Registered instruments can join a style without editing its preset list.
  // Check their actual onsets, including the gap across the loop boundary.
  function fits(row, part, notes) {
    if (!row.rules) return true;
    const hits = {
      Lead: notes.map(([t]) => t / 2),
      Bass: part.bass?.hits,
      Drum: part.snares,
      Hat: part.hats,
    }[soundSlot(row)];
    if (!hits) return false;
    try {
      checkPlacement(row, style, b.bpm, b.bars * 8, hits);
      return true;
    } catch {
      return false;
    }
  }
  const preferred = (pool, notes, part) => {
    const role = soundSlot(byId.get(pool[0]));
    const additions = sounds.filter((r) => r.rules && soundSlot(r) === role && !pool.includes(r.id));
    return [...pool, ...additions.map((r) => r.id)]
      .filter((id) => fits(byId.get(id), part, notes))
      .map((id) => {
        const exposed = notes.length <= 3 * b.bars;
        const fit =
          (id === 'cowbell' && b.styleBase === 'phonk' ? 0.22 : 0) +
          (['glass', 'vibrato', 'felt-keys'].includes(id) && exposed ? 0.18 : 0) +
          (['pulse', 'undertow'].includes(id) ? 0.2 + 0.22 * b.energy : 0);
        return {
          id,
          score:
            rng() +
            fit -
            (familiar(byId.get(id)) ? 0 : 0.28) +
            (p.color?.includes(id) ? 0.16 : 0) +
            Math.tanh(weights.get(id) ?? 0),
        };
      })
      .sort(compare)[0].id;
  };
  const candidates = [];
  let badPlacement;
  const grid =
    fixed?.subdiv ??
    b.subdiv ??
    locked.support?.subdiv ??
    (b.motif
      ? tokens(b.motif).length === 16
        ? '16th'
        : '8th'
      : art.phrasing || ['phonk', 'drill'].includes(b.styleBase)
        ? '16th'
        : '8th');
  b.subdiv = grid;
  if (
    locked.melody?.lead?.kind === 'orbit' &&
    ((b.motion && b.motion !== art.motion) ||
      b.motionDepth ||
      b.motionPeriod ||
      slots.has('Lead') ||
      (locked.sound && locked.sound !== locked.melody))
  )
    throw new Error('An orbit melody owns its continuous curve. Keep rhythm to change it.');
  const patterns = bank.filter((r) => r.project !== b.id).map((r) => new Set(r.pattern));
  const beam = native && !b.motif && !fixed ? phraseBeam(b, p, art, rng, patterns) : null;
  for (let i = 0; i < (beam?.length ?? (locked.melody ? 10 : 24)); i++) {
    const { form, melody } = locked.melody
      ? { form: 'revoice', melody: tokens(fixed.melody) }
      : b.motif || fixed
        ? develop(p, b, locked.rhythm, i, art)
        : (beam?.[i] ?? composeHook(b, p, art, rng, i));
    let part = { id: 'main', genre: b.styleBase, bars: b.bars, subdiv: grid, melody };
    const notes = events(part);
    if (!notes.length) throw new Error('No attacks in selected phrase');
    if (b.maxNotes && new Set(notes.map((n) => n[1])).size > b.maxNotes) continue;
    const harmony = harmonize(part, p.scale, plan.space && i % 2 === 0);
    if (native) for (const chord of harmony) chord.root = name(30 + mod(midi(chord.root) - 30));
    Object.assign(part, accompaniment(b, p, part, harmony, rng, art));
    const invalid = requested.find(
      (row) =>
        row.rules &&
        (['Lead', 'Bass'].includes(row.role) ||
          (part.snares && soundSlot(row) === 'Drum') ||
          (part.hats && soundSlot(row) === 'Hat')) &&
        !fits(row, part, notes),
    );
    if (invalid) {
      badPlacement = invalid.id;
      continue;
    }
    const patches = [...requested];
    if (native) {
      b.voice = b.rack?.lead ?? voiceFor(notes, plan, weights, rng, art);
      b.body = plan.murder
        ? '808'
        : pick(plan.space ? ['reese', '808', 'reverseBass'] : ['808', '808', 'reese'], rng);
      part.sounds = [];
      if (art.motion !== 'notes')
        part.lead =
          locked.melody?.lead?.kind === 'orbit'
            ? structuredClone(locked.melody.lead)
            : {
                kind: 'orbit',
                shape: art.motion,
                depth: art.depth ?? pick([2, 3, 5], rng),
                period: b.motionPeriod ?? pick(['beat', 'pair'], rng),
                phase: pick([0, 0.25, 0.5], rng),
              };
    } else {
      if (!locked.sound && !slots.has('Lead'))
        patches.push(
          byId.get(locked.melody?.lead?.kind === 'orbit' ? 'orbit' : preferred(p.leads, notes, part)),
        );
      if (p.bass && !locked.bass && !slots.has('Bass'))
        patches.push(byId.get(preferred(p.bass, notes, part)));
      if (part.snares && !locked.drums && !slots.has('Drum'))
        patches.push(byId.get(preferred(['snare', 'clap', 'rim', 'paper-crack'], notes, part)));
      if (part.hats && !locked.drums && !slots.has('Hat'))
        patches.push(byId.get(preferred(['tick', 'sizzle'], notes, part)));
      part.sounds = patches.map((r) => r.id);
      const lead = patches.find((r) => r.role === 'Lead');
      if (lead?.id === 'orbit') {
        part.lead =
          locked.melody?.lead?.kind === 'orbit'
            ? structuredClone(locked.melody.lead)
            : {
                kind: 'orbit',
                shape: art.motion === 'notes' ? 'mirror' : art.motion,
                depth: art.depth ?? pick([2, 3, 4, 5], rng),
                period: b.motionPeriod ?? pick(['beat', 'beat', 'pair'], rng),
                phase: pick([0, 0.25, 0.5], rng),
              };
      } else if (['fall', 'siren', 'octave'].includes(lead?.id)) {
        const target = notes.filter(([t, , d], j) => (notes[j + 1]?.[0] ?? b.bars * 16) - t - d >= 1);
        part.lead = {
          ...lead.patch.lead,
          on: [(target.at(-1) ?? notes.at(-1))[0] / (grid === '16th' ? 1 : 2)],
        };
      }
    }
    if (custom) {
      if (designRole === 'Lead') {
        part.lead = { kind: 'lab', ...custom };
        part.pluck = 0;
      }
      if (designRole === 'Bass') part.bass.voice = custom;
      if (designRole === 'Drum') {
        part.percussion = custom;
        part.snares ??= Array.from({ length: b.bars }, (_, i) => 8 * i + 4);
      }
    }
    if (!native && !locked.sound && !slots.has('Space') && b.genre === 'hardwave')
      part.space = { kind: 'chamber', wet: 0.17 };
    if (locked.bass || locked.support) part.tuningCents = (locked.bass ?? locked.support).tuningCents ?? 0;
    if (locked.melody) copy(part, fixed, ['tuningCents', 'glide']);
    if (!native && part.genre === 'backroom' && !locked.sound && !patches.some((r) => r.role === 'Wave'))
      part.wave = 'room';
    if (locked.sound || locked.drums) {
      // Materialize the genre first so that a missing donor hat or lead
      // cannot fall through to an unrelated default during expansion.
      const dry = await expandRecipe({ id: b.id, bpm: b.bpm, parts: [part] }, sounds);
      const resolved = dry.parts[0];
      if (locked.sound) for (const key of soundKeys) delete resolved[key];
      if (locked.drums) for (const key of ['snares', 'hats', 'hatVoice', 'percussion']) delete resolved[key];
      part = resolved;
    }
    if (locked.support) {
      if (grid !== locked.support.subdiv) throw new Error('Support needs the same subdivision');
      copy(part, locked.support, ['support']);
    }
    if (locked.bass) {
      if (!locked.bass.bass.hits) throw new Error('Choose a bass donor with explicit hit times.');
      part.bass = structuredClone(locked.bass.bass);
      part.bass.cycle ??= b.bars === 4 && !part.bass.hits.some((h) => h >= 16) ? 16 : b.bars * 8;
      part.bass.voice ??= { hardtekk: 'tekk', metal: 'steel' }[locked.bass.style] ?? 'bounce';
      part.bass.sustain ??= part.bass.voice === 'steel' ? 0.68 : part.bass.voice === 'tekk' ? 0.86 : 0.95;
    }
    if (locked.drums) copy(part, locked.drums, ['snares', 'hats', 'hatVoice', 'percussion']);
    if (locked.sound) {
      copy(part, locked.sound, soundKeys);
      part.duty ??=
        { hardtekk: 0.62, metal: 0.55 }[locked.sound.style] ??
        (locked.sound.style === 'dreamcore' || locked.sound.subdiv === '16th' ? 0.88 : 0.84);
      part.pluck ??= locked.sound.subdiv === '16th' ? 1.4 : 2.2;
      if (part.tone && b.genre !== 'melody') throw new Error('Use genre melody for additive sound');
      if (!part.tone)
        part.wave ??=
          locked.sound.style === 'hardtekk' ? 'tekk' : locked.sound.style === 'metal' ? 'steel' : 'raw';
    }
    const sections = arrange(b, part);
    if (native) {
      // Plan the low phrasing once so a return can recall the same groove.
      const full = orchestrate(part, b, plan, rng);
      for (const section of sections) {
        section.rack =
          section.bass && section.label !== 'build'
            ? structuredClone(full)
            : orchestrate(section, b, plan, rng);
        if (section.label === 'hook' && b.arrangement.includes('drop')) {
          if (!b.rack?.saw) section.rack.saw = false;
          if (section.rack.bass && b.rack?.bass?.gainDb == null)
            section.rack.bass.gainDb = Math.max(-60, section.rack.bass.gainDb - 3);
        }
        if (section.label === 'return' && section.rack.kick?.hits?.length > 2 && !b.rack?.kick?.hits)
          section.rack.kick.hits = section.rack.kick.hits.slice(0, -1);
        section.duty =
          art.connected || art.motion !== 'notes' ? 0.99 : plan.murder ? 0.59 : plan.space ? 0.93 : 0.78;
      }
    }
    const listeningReport = listening(sections);
    const pattern = signature(notes),
      summary = phrase(part);
    const nearest =
      locked.melody || b.motif ? 0 : patterns.reduce((v, r) => Math.max(v, similarity(pattern, r)), 0);
    const fit = harmony.reduce((s, c) => s + c.score, 0) / notes.length;
    const focal = sections.find((p) => p.label === 'drop') ?? sections.find((p) => p.bass) ?? sections[0];
    const { score, features } = musicalScore(focal, art, phrase(focal), fit, nearest, preferences);
    const instrumentFit = native ? 0.16 * Math.tanh(weights.get(focal.rack.lead) ?? 0) : 0;
    const mode = Object.keys(locked).length ? 'hybrid' : 'original';
    const evidence = {
      mode,
      genre: b.genre,
      mood: b.mood,
      intent: art,
      ...(b.maxNotes && { pitchLimit: b.maxNotes }),
      direction: b.direction,
      engine: native ? 'rack' : 'formula',
      decisions: plan.guidance.map((g) => g.id),
      ...(requested.some((r) => !familiar(r)) && {
        unusualPlacement: requested.filter((r) => !familiar(r)).map((r) => r.id),
      }),
      listening: listeningReport,
      features,
      seed: b.seed ?? b.id,
      ...(b.heavy && {
        accompaniment: locked.bass ? 'preserved bass' : 'composed from lead gaps and bar harmony',
      }),
      form: locked.melody ? 'revoice' : form,
      ...(influences.length && { inspiredBy: influences.map((r) => r.label) }),
      ...(mode === 'hybrid' && {
        preserve: origins,
        arranged: ['melody', 'support', 'bass', 'sound', 'drums'].filter(
          (k) => !locked[k] && (k === 'sound' || (k === 'drums' && b.heavy) || part[k]),
        ),
      }),
    };
    const recipe = {
      id: b.id,
      title: b.title,
      bpm: b.bpm,
      bars: b.bars,
      key: p.key,
      evidence,
      parts: sections,
    };
    candidates.push({
      recipe,
      score:
        score +
        taste.score(features) +
        instrumentFit +
        listeningReport.score +
        (mode === 'original' ? timingBonus(sections, b) : 0) +
        patches.reduce((s, r) => s + 0.12 * Math.tanh(weights.get(r.id) ?? 0), 0),
      pattern,
      summary,
      roots: harmony.map((h) => h.root),
      form: evidence.form,
    });
  }
  const choices = [];
  const shortlist = [];
  const limit = native ? 6 : b.count;
  while (shortlist.length < limit && candidates.length) {
    const chosen = candidates.sort(compare).shift();
    if (shortlist.some((c) => JSON.stringify(c.recipe.parts) === JSON.stringify(chosen.recipe.parts)))
      continue;
    if (native) {
      try {
        for (const section of chosen.recipe.parts) {
          const graph = translate(performanceFor(section, b.bpm));
          compileProgram(programText(graph.display, graph.defs));
        }
      } catch (e) {
        badPlacement = e.message;
        continue;
      }
    }
    shortlist.push(chosen);
    for (const other of candidates) {
      other.score -=
        similarity(other.pattern, chosen.pattern) +
        0.6 * (other.form === chosen.form) +
        0.35 * (other.recipe.evidence.features.leadColor === chosen.recipe.evidence.features.leadColor);
    }
  }
  const ranked = native ? rankAudio(shortlist, b, Object.keys(locked).length > 0) : shortlist;
  choices.push(...ranked.slice(0, b.count));
  for (const { recipe } of choices)
    recipe.evidence.search = {
      phrases: beam ? 64 : locked.melody ? 10 : 24,
      arranged: beam?.length ?? (locked.melody ? 10 : 24),
      shortlist: shortlist.length,
      auditioned: native ? ranked.length : 0,
    };
  for (const { recipe } of choices)
    if (recipe.evidence.mode === 'hybrid') {
      const normalized = await expandRecipe(recipe, sounds);
      const [result] = resolveParts(normalized);
      for (const key of ['melody', 'rhythm']) {
        if (!locked[key]) continue;
        const compareEvents = (part) =>
          events(part).map(([t, p, d]) => (key === 'rhythm' ? [t, d] : [t, p, d]));
        if (JSON.stringify(compareEvents(result)) !== JSON.stringify(compareEvents(locked[key])))
          throw new Error('Could not preserve ' + key);
      }
      recipe.evidence.locks = fingerprints(normalized, Object.keys(locked));
    }
  if (!choices.length && badPlacement)
    throw new Error(native ? badPlacement : 'No compatible hit spacing for ' + badPlacement);
  if (!choices.length) throw new Error('No hook satisfies maxNotes with the requested source or motif');

  return {
    advice,
    choices: choices.map(({ recipe, summary, form, roots }) => ({ recipe, summary, form, roots })),
  };
}
