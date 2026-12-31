// A small MCP surface over the same compiler as the specialist tools.
// No model-written evidence, paths to project files or arbitrary edit objects.
import { features } from './hooks.mjs';
import { listening } from './direction.mjs';
import { parseBrief } from './brief.mjs';
import { z } from 'zod';
import { ideas, briefSchema } from './composition.mjs';
import { workflow, recovery } from './workflow.mjs';
import { logStage, runStatus } from './index-store.mjs';
import { feedback, feedbackSchema } from './memory.mjs';
import { createTimed, recreateSchema } from './recreate.mjs';
import { assess, produce, review } from '../lib/produce.mjs';
import { mixCheck } from './assessment.mjs';
import { getProject } from '../lib/projects.mjs';
import { rackSchema } from './performance.mjs';
import { knowledge } from './knowledge.mjs';

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const handle = z.string().uuid();
const unit = z.number().min(0).max(1);
const lead = rackSchema.shape.lead;
const save = z.boolean().default(false);
const target = z
  .object({ take: handle.optional(), project: slug.optional(), part: slug.optional() })
  .strict();
export const createInput = z
  .object({
    id: slug,
    genre: z.string().max(50).optional(),
    mood: z.string().max(120).optional(),
    brief: z.string().max(240).optional(),
    bpm: briefSchema.shape.bpm,
    bars: briefSchema.shape.bars,
    arrangement: briefSchema.shape.arrangement,
    buildGap: briefSchema.shape.buildGap,
    maxNotes: briefSchema.shape.maxNotes,
    lead,
    bass: z.enum(['distorted', 'rawSaw', 'vibrating', 'reverseBass', '808', 'none']).optional(),
    energy: unit.optional(),
    creativity: unit.optional(),
    seed: briefSchema.shape.seed,
    save,
  })
  .strict();
const editInput = z
  .object({
    take: handle,
    part: slug.optional(),
    id: slug.optional(),
    lead,
    lane: z.enum(['kick', 'sub', 'bass', 'saw']).optional(),
    drive: unit.optional(),
    distortion: unit.optional(),
    vibrato: rackSchema.shape.expression.unwrap().shape.vibrato,
    gate: unit.positive().optional(),
    gainDb: z.number().min(-60).max(3).optional(),
    bassFrom: handle.optional(),
    fix: z.record(z.string()).optional(),
    save,
  })
  .strict();

export function planBrief(input) {
  const {
    brief = '',
    mood = '',
    bass: low,
    lead: voice,
    creativity,
    save,
    ...fields
  } = createInput.parse(input);
  const text = (mood + ' ' + brief).trim();
  if (/(https?:\/\/|file:\/\/)|\.(wav|mp3|mp4|m4a|flac)\b/i.test(text))
    throw Error('For a recording use sf_recreate with source.');
  const { genre, bass, lead, controls, ...args } = {
    ...parseBrief(text),
    ...fields,
    ...(voice && { lead: voice }),
    ...(low && { bass: low }),
  };
  const rack = controls;
  if (lead) rack.lead = lead;
  if (bass === 'none')
    Object.assign(rack, {
      ...(genre === 'melody' || low === 'none' ? { kick: false } : {}),
      sub: false,
      bass: false,
      saw: false,
    });
  if (bass === 'rawSaw' && rack.saw !== false) rack.saw ??= {};
  if (bass === 'distorted' && rack.sub !== false) rack.sub = { ...rack.sub, distortion: 0.85 };
  if (bass === 'vibrating') rack.bass = { ...rack.bass, vibrato: 1.3 };
  if (['808', 'reverseBass'].includes(bass)) rack.bass = { ...rack.bass, instrument: bass };
  return {
    ...args,
    genre,
    mood: [bass, text].filter(Boolean).join(' ').slice(0, 120),
    novelty: creativity,
    engine: 'rack',
    rack,
    count: 1,
  };
}

const choose = (parts, id) => {
  const p = id
    ? parts.find((q) => q.id === id)
    : (parts.find((q) => q.label === 'drop') ?? parts.find((q) => q.bass) ?? parts[0]);
  if (!p) throw Error('Unknown part. Choose ' + parts.map((q) => q.id).join(', '));
  return p;
};
const concise = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });
const briefSignal = (s) => ({
  crestDb: s.crestDb,
  phoneDb: s.phoneDb,
  lowShare: s.lowShare,
  lowHoldMs: s.lowHoldMs,
});
function requireTake(takes, id) {
  const t = takes.get(id);
  if (!t) throw Error('Expired or saved take. Use sf_status or create a new take.');
  if (t.cues) throw Error('Use sf_produce for a measured sketch.');
  return t;
}

function change(takes, t, edit) {
  const { part, id, lead, lane, fix, bassFrom, ...values } = edit;
  const p = choose(t.recipe.parts, part);
  const patch = { id: p.id };
  if (fix) patch.fix = fix;
  if (lead || lane || bassFrom) {
    if (!p.rack) throw Error('Use sf_produce for formula edits. This part has no rack.');
    patch.rack = {};
    if (lead) patch.rack.lead = lead;
    if (bassFrom) {
      const donor = requireTake(takes, bassFrom).recipe;
      const q = choose(donor.parts, part);
      if (!q.rack || !q.bass || !p.bass || q.bars !== p.bars || t.recipe.bpm !== donor.bpm)
        throw Error('Bass transfer needs two native parts with bass, matching tempo and length.');
      patch.bass = structuredClone(q.bass);
      for (const k of ['sub', 'bass', 'saw', 'kick']) patch.rack[k] = structuredClone(q.rack[k] ?? false);
    }
    if (lane) {
      const row = patch.rack[lane] ?? p.rack[lane];
      if (!row)
        throw Error(
          'Missing lane. Choose ' + ['kick', 'sub', 'bass', 'saw'].filter((k) => p.rack[k]).join(', '),
        );
      patch.rack[lane] = { ...row, ...values };
    }
  }
  if (Object.keys(values).length && !lane) throw Error('Choose lane before changing its controls.');
  const recipe = review(t, { ...(id && { id }), parts: [patch] });
  if (bassFrom) {
    const changed = choose(recipe.parts, p.id);
    changed.bass = patch.bass;
    for (const k of ['sub', 'bass', 'saw', 'kick']) changed.rack[k] = patch.rack[k];
  }
  if (recipe.evidence && (fix || lane || lead || bassFrom)) {
    const e = recipe.evidence;
    delete e.preview;
    delete e.repair;
    e.features = features(choose(recipe.parts));
    e.listening = listening(recipe.parts);
    if (bassFrom) e.accompaniment = 'Low voices from ' + requireTake(takes, bassFrom).recipe.id;
  }
  return recipe;
}

export function directorTools(server, primary = false) {
  const takes = workflow('score');
  const register = (name, description, inputSchema, op) =>
    server.registerTool(name, { description, inputSchema }, async (raw) => {
      try {
        const result = await op(inputSchema.parse(raw));
        return name !== 'sf_status' && result?.stage === 'repair'
          ? { ...concise(result), isError: true }
          : concise(result);
      } catch (e) {
        const detail = recovery(e);
        if (/listening comparison/.test(e.message)) return { ...concise(detail), isError: true };
        if (
          name === 'sf_refine' &&
          raw?.take &&
          !/DAW take/.test(e.message) &&
          takes.has(raw.take) &&
          !takes.get(raw.take).cues
        ) {
          detail.take = raw.take;
          detail.parts = takes.get(raw.take).recipe.parts.map((p) => p.id);
          takes.mark(raw.take, 'repair', detail);
        }
        return { ...concise(detail), isError: true };
      }
    });
  async function finish(recipe, save, parent) {
    const take = takes.save({ recipe });
    const summary = { take, id: recipe.id, bpm: recipe.bpm, parts: recipe.parts.map((p) => p.id) };
    let committed = false;
    try {
      const evidence = recipe.evidence;
      summary.focus =
        evidence?.decisions ??
        (
          await knowledge({
            genre: evidence?.genre ?? 'melody',
            mood: evidence?.mood ?? '',
            arrangement: recipe.parts.map((p) => p.label),
          })
        ).guidance.map((g) => g.id);
      const main = choose(recipe.parts);
      summary.part = main.id;
      summary.genre = evidence?.direction ?? evidence?.genre;
      summary.bass = main.rack?.bass?.instrument;
      summary.vibrato = main.rack?.bass?.vibrato;
      summary.subDrive = main.rack?.sub?.distortion;
      summary.voices = [
        main.rack?.lead,
        ...['kick', 'sub', 'saw', 'bass'].filter((k) => main.rack?.[k]),
      ].filter(Boolean);
      if (evidence?.repair) summary.adjustment = evidence.repair.reason;
      takes.mark(take, 'evaluating');
      try {
        logStage(take, 'evaluating', summary);
      } catch {
        /* The file-backed stage is authoritative. */
      }
      if (save) {
        // produce validates locks, compiles, checks the actual PCM and saves
        // only after all sections pass. Never authorize replacement here.
        summary.title = await produce({}, false, { recipe });
        committed = true;
        summary.stage = 'saved';
        takes.delete(take);
        if (parent) takes.delete(parent);
      } else {
        const report = await assess({}, { recipe }, true);
        if (report.parts.some((p) => p.needsReview)) throw Error('Source review needed. Use sf_assess.');
        if (report.transitions?.length) summary.transitions = report.transitions;
        summary.signal = briefSignal(report.parts.find((p) => p.id === main.id).audio);
        summary.stage = 'verified';
        summary.next = 'sf_refine with take and save:true to finish, or change one lane.';
        takes.mark(take, 'verified');
      }
      try {
        logStage(take, summary.stage, summary);
        if (parent && save) logStage(parent, 'saved', { ...summary, take: parent });
      } catch {
        summary.warning = 'History index unavailable. The file-backed workflow completed.';
      }
      return summary;
    } catch (e) {
      if (committed) return { ...summary, warning: 'Project saved. Local history update failed.' };
      const issue = recovery(e);
      takes.mark(take, 'repair', issue);
      try {
        logStage(take, 'repair', { ...summary, ...issue });
      } catch {
        /* File-backed take is still usable. */
      }
      return { ...summary, stage: 'repair', ...issue };
    }
  }
  const minimal = z.object({ id: slug, brief: z.string().trim().min(1).max(240), save }).strict();
  register(
    'sf_create',
    'Original music. Copy the music request verbatim into brief. Use a short lowercase id. save:true writes one verified project.',
    primary ? minimal : createInput,
    async (args) => {
      const { choices } = await ideas(planBrief(args), takes);
      return finish(choices[0].recipe, args.save);
    },
  );
  register(
    'sf_refine',
    'Edit or save a take. Use a returned part ID. Change just a lane or import bassFrom another take. Set id for a new name.',
    editInput,
    async ({ take, save, ...edit }) => finish(change(takes, requireTake(takes, take), edit), save, take),
  );
  register(
    'sf_status',
    'Resume a take after an interruption or check a save.',
    z.object({ take: handle }).strict(),
    ({ take }) => {
      const active = takes.status(take);
      let run;
      try {
        run = runStatus(take);
      } catch {
        /* File-backed takes still resume. */
      }
      if (active) {
        const t = requireTake(takes, take);
        return { ...run, ...active, ...active.reason, take, parts: t.recipe.parts.map((p) => p.id) };
      }
      if (run?.stage === 'saved') return run;
      throw Error('Expired or consumed take. Start again from the brief.');
    },
  );
  async function inspect({ take, project, part }) {
    if (!!take === !!project) throw Error('Choose exactly one of take or project.');
    if (take) {
      const t = requireTake(takes, take);
      const p = choose(t.recipe.parts, part);
      const report = await assess({}, t, true);
      return { part: p.id, ...briefSignal(report.parts.find((q) => q.id === p.id).audio) };
    }
    const p = choose((await getProject(project)).parts, part);
    return { part: p.id, ...briefSignal(await mixCheck(p, p.tone?.bars ?? 4)) };
  }
  register(
    'sf_compare',
    'Compare two takes or saved project parts. Signal evidence only. No preference inferred.',
    z.object({ a: target, b: target }).strict(),
    async ({ a, b }) => ({ a: await inspect(a), b: await inspect(b) }),
  );
  if (primary) {
    register(
      'sf_recreate',
      'Short audio reference. Give source and id. Save with save:true. Choose raw, rawLead or rawBass for saw texture.',
      recreateSchema.omit({ replace: true }),
      async (input) => (await createTimed(input)).summary,
    );
    register(
      'sf_feedback',
      'Record explicit feedback only. Give project, part, outcome, detail and optional axis or comparison.',
      feedbackSchema,
      (input) => feedback(input, takes),
    );
  }
}

// Hosts with the original message can bind it directly. This also lets a CLI
// use the exact same validation and recovery path without a model or transport.
export function localDirector() {
  const handlers = new Map();
  directorTools(
    {
      registerTool(name, _, handler) {
        handlers.set(name, handler);
      },
    },
    true,
  );
  return async (name, args) => {
    const fn = handlers.get(name);
    if (!fn) throw Error('Available tools ' + [...handlers.keys()].join(', '));
    const response = await fn(args);
    const value = JSON.parse(response.content[0].text);
    if (response.isError) throw Object.assign(Error(value.issue), { result: value });
    return value;
  };
}
