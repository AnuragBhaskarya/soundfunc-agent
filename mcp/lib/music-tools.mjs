import { directorTools } from '../intelligence/director.mjs';
import { createDaw, dawSchema } from './daw.mjs';
import { createTimed, recreateSchema } from '../intelligence/recreate.mjs';
import { workflow, recovery } from '../intelligence/workflow.mjs';
import { z } from 'zod';
import { sketchSchema, sketch } from './analysis.mjs';
import { lookup } from './catalog.mjs';
import { listInstruments } from './instruments.mjs';
import { soundLibrary } from './sounds.mjs';
import { produce, assess } from './produce.mjs';
import { ideas, briefSchema } from '../intelligence/composition.mjs';
import { feedback, feedbackSchema } from '../intelligence/memory.mjs';
import { knowledge } from '../intelligence/knowledge.mjs';

const concise = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
export function musicTools(server, compactDefault = false) {
  directorTools(server);
  const daw = createDaw();
  const strictTool = (name, description, schema, handler) =>
    server.registerTool(name, { description, inputSchema: schema.strict() }, handler);
  server.registerTool(
    'sf_daw',
    {
      description:
        'Edit a native performance. Start from demo, tracks, project, JSON file or mapped MIDI. Reuse {take}. edit by id, add with instrument + notes, or replace a note. Shape pitch via scoop, arc, vibrato and glide. Swing odd sixteenths with swingMs. Use taal for timing-only edits across linked voices. preview opens the main studio, inspect returns notes, verify compares graph playback, save creates a verified project.',
      inputSchema: dawSchema,
    },
    async (args) => concise(await daw(args)),
  );
  const takes = workflow('score');
  const cache = (value) => takes.save(value);
  function read(id) {
    if (id === undefined) return;
    const result = takes.get(id);
    if (!result) throw Error('Expired or consumed take. Reopen the original brief or source.');
    return result;
  }
  const voices = (p) =>
    p.rack
      ? [
          p.rack.lead,
          ...['kick', 'sub', 'bass', 'saw']
            .filter((k) => p.rack[k])
            .map((k) => p.rack[k].instrument ?? (k === 'saw' ? 'rawSaw' : k)),
        ]
      : p.sounds;
  async function checkpoint(id, operation, save = false) {
    const take = read(id);
    try {
      const result = await operation(take);
      if (id) {
        if (save) takes.delete(id);
        else takes.mark(id, result.parts.some((p) => p.needsReview) ? 'review' : 'checked');
      }
      return concise(result);
    } catch (e) {
      const detail = recovery(e);
      if (take) {
        detail.parts = take.recipe.parts.map((p) => p.id);
        detail.retry = { take: id, recipe: { parts: [{ id: detail.parts[0] }] } };
      }
      if (id) takes.mark(id, 'repair', detail);
      return { ...concise(detail), isError: true };
    }
  }
  server.tool(
    'sf_sound_library',
    'Use compact for names or query for one ID or label and its patch.',
    { compact: z.boolean().default(compactDefault), query: z.string().optional() },
    async ({ compact, query }) =>
      compact || query
        ? concise(await lookup(query))
        : concise({ ...soundLibrary(), instruments: await listInstruments() }),
  );
  strictTool(
    'sf_recreate',
    'First choice for short edits up to 30s. Use parts:2 for before/drop including pickups, cuts_sec for exact boundaries, save:true to finish in one call. Set complete_loop only if requested.',
    recreateSchema,
    async (args) => concise((await createTimed(args)).summary),
  );
  strictTool(
    'sf_sketch',
    'Equal-bar phrases only. For intro/drop use sf_recreate. Reuse take for fidelity or pass it as source to sf_ideas for a hybrid.',
    sketchSchema,
    async (args) => {
      const result = await sketch(args);
      return concise({ take: cache(result), ...result });
    },
  );
  server.tool(
    'sf_knowledge',
    'Retrieve matching theory, project lessons, preferences and optional sound shortlist.',
    {
      project: z.string().optional(),
      genre: z.string().optional(),
      key: z.string().optional(),
      mood: z.string().optional(),
      topic: z.string().optional(),
      bpm: z.number().optional(),
      role: z.enum(['lead', 'bass', 'drum', 'space', 'wave']).optional(),
    },
    async (args) => concise(await knowledge(args)),
  );
  server.registerTool(
    'sf_ideas',
    {
      description:
        'Original or hybrid. Give id, genre, mood and save:true for one project. Modern phonk, murder phonk and dark hardtekk plan native lanes automatically. Use rack:{saw:{}} to require saw. Omit guessed controls. source + keep preserves grid roles. For recording URLs or files use sf_recreate.',
      inputSchema: briefSchema.extend({
        save: z.boolean().optional(),
        compact: z.boolean().default(compactDefault),
      }),
    },
    async ({ save, compact, ...args }) => {
      if (/^(https?:|\/)|\.(mp3|wav|flac|m4a|ogg)$/i.test(args.source ?? ''))
        throw Error('Use sf_recreate for a recording or sf_sketch first and pass its take as source.');
      const { advice, choices } = await ideas(save ? { ...args, count: 1 } : args, takes);
      if (save) return concise(await produce(choices[0].recipe));
      if (compact)
        return concise({
          bpm: choices[0].recipe.bpm,
          key: advice.key,
          next: 'sf_produce({take}) saves a choice. sf_assess({take}) checks an uncertainty.',
          focus: advice.guidance.map((g) => g.id),
          choices: choices.map(({ recipe, form, summary }) => {
            const p =
              recipe.parts.find((p) => p.label === 'drop') ??
              recipe.parts.find((p) => p.bass) ??
              recipe.parts[0];
            return {
              take: cache({ recipe }),
              bars: p.bars,
              motion: p.lead?.shape ?? 'notes',
              parts: recipe.parts.map((p) => p.id),
              form,
              part: p.id,
              sounds: voices(p) ?? [p.lead?.kind, p.bass?.voice].filter((v) => typeof v === 'string'),
              attacks: summary.attacks,
              ...(recipe.evidence.preserve && { kept: Object.keys(recipe.evidence.preserve) }),
              firstBar: p.melody.slice(0, p.subdiv === '16th' ? 16 : 8).join(' '),
              pitches: recipe.evidence.features.pitches,
            };
          }),
        });
      return concise({
        advice,
        bpm: choices[0].recipe.bpm,
        parts: choices[0].recipe.parts.map((p) => p.id),
        choices: choices.map((c) => {
          const p =
            c.recipe.parts.find((p) => p.label === 'drop' || p.label === 'hook') ??
            c.recipe.parts.find((p) => p.bass) ??
            c.recipe.parts[0];
          return {
            take: cache({ recipe: c.recipe }),
            form: c.form,
            hook: p.melody.join(' '),
            grid: p.subdiv,
            part: p.id,
            ...(p.support && { support: p.support.notes.flatMap((v, i) => (v === 'R' ? [] : [[i, v]])) }),
            sounds: voices(p) ?? [p.lead?.kind ?? (p.tone ? 'additive' : 'pluck'), p.wave],
            ...(c.recipe.evidence.preserve && { kept: Object.keys(c.recipe.evidence.preserve) }),
            bass: p.bass && [p.bass.hits, p.bass.note ?? p.bass.roots],
            ...(p.snares && { snares: p.snares }),
            ...(p.hats && { hats: p.hats }),
            ...c.summary,
          };
        }),
      });
    },
  );
  const editPart = z
    .object({
      id: z.string(),
      fix: z.record(z.union([z.string(), z.number()])).optional(),
      use: z.array(z.enum(['motion', 'tone', 'bass', 'support', 'drums'])).optional(),
    })
    .passthrough();
  const score = {
    recipe: z
      .object({ parts: z.array(editPart).optional() })
      .passthrough()
      .default({})
      .describe('Edit with parts:[{id,fix:{"0":"D4"}}]. Without take supply a full recipe.'),
    take: z.string().optional().describe('Use the handle from sf_ideas or sf_sketch.'),
  };
  strictTool(
    'sf_assess',
    'Check a take without saving. Edit with recipe:{parts:[{id,fix:{"0":"D4"}}]}. mix adds signal measurements.',
    z.object({ ...score, mix: z.boolean().default(false) }),
    async ({ recipe, take, mix }) =>
      checkpoint(take, async (source) => {
        const result = await assess(recipe, source, mix);
        return {
          ...result,
          next: result.parts.some((p) => p.needsReview)
            ? 'Explain the correction in recipe.evidence.reason or choose hybrid.'
            : 'sf_produce with the same take and edits.',
        };
      }),
  );
  strictTool(
    'sf_feedback',
    'Record explicit listener preference, correction or performance locally. Use prefer with part and overPart for phrasing, sound and over for patches.',
    feedbackSchema,
    async (args) => concise(await feedback(args, takes)),
  );
  strictTool(
    'sf_produce',
    'Validate and save a take or full recipe. Optional edits e.g. {parts:[{id:"part-1",use:["support"],fix:{"0":"D5"}}]}. Document source overrides in evidence.reason.',
    z.object({ ...score, replace: z.boolean().default(false) }),
    async ({ recipe, take, replace }) => checkpoint(take, (source) => produce(recipe, replace, source), true),
  );
}
