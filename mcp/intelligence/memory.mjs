// Only explicit listener decisions influence taste. A save gives us material
// for similarity checks. A technical failure is diagnostic, never a dislike.
import { graphProfile, graphRows } from './graph-memory.mjs';
import { normalizeGenre } from './intent.mjs';
import { tasteModel } from './taste.mjs';
import { getProject } from '../lib/projects.mjs';
import { features } from './hooks.mjs';
import { stat, open, appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { STUDIO_ROOT, PROJECTS_DIR, assertSlug } from '../lib/projects.mjs';
import { resolveParts, recipeSchema } from '../lib/recipe.mjs';
import { events, signature } from './theory.mjs';

const file = () =>
  path.join(process.env.SF_MEMORY_DIR || path.join(STUDIO_ROOT, '.data', 'musician'), 'experience.jsonl');
const tag = z.string().trim().min(1).max(64);
export const feedbackSchema = z
  .object({
    project: tag,
    take: z.string().uuid().optional(),
    overTake: z.string().uuid().optional(),
    part: tag.optional(),
    genre: tag.optional(),
    mood: tag.optional(),
    outcome: z.enum(['prefer', 'avoid', 'correct', 'performance']),
    detail: z.string().trim().min(1).max(400),
    sound: tag.optional(),
    over: tag.optional(),
    axis: z.enum(['hook', 'groove', 'texture', 'impact']).optional(),
    overProject: tag.optional(),
    overPart: tag.optional().describe('For a musical preference, compare two parts of this project.'),
    metrics: z.record(z.number().finite().nonnegative()).optional(),
  })
  .strict();
export async function record(row) {
  const dest = file();
  if (process.env.NODE_TEST_CONTEXT && !process.env.SF_MEMORY_DIR) return;
  await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  await appendFile(dest, JSON.stringify({ ...row, at: new Date().toISOString() }) + '\n', { mode: 0o600 });
}
export async function feedback(entry, takes) {
  const row = feedbackSchema.parse(entry);
  assertSlug(row.project);
  if (row.part) assertSlug(row.part);
  if (row.sound || row.over) {
    const { catalog, findSound } = await import('../lib/catalog.mjs');
    const bank = await catalog();
    if (row.sound) row.sound = findSound(bank, row.sound).id;
    if (row.over) row.over = findSound(bank, row.over).id;
    if (row.sound === row.over) throw new Error('Choose different sounds for a comparison');
  }
  if (row.over && !row.sound) throw new Error('Name the preferred sound');
  if (row.over && row.outcome !== 'prefer') throw new Error('Use over with prefer');
  if (row.outcome === 'performance' && !Object.keys(row.metrics ?? {}).length)
    throw new Error('Include measured metrics');
  if ((row.take || row.overTake) && (!row.part || row.sound || !['prefer', 'avoid'].includes(row.outcome)))
    throw Error('Use a part preference for a take');
  if (row.overTake && row.overProject) throw Error('Choose overTake or overProject');
  if (row.overTake && !row.overPart) throw Error('Specify overPart for the other take');
  if (row.overProject && !row.overPart) throw Error('Specify overPart for a cross-project comparison');
  if (
    row.overPart &&
    (!row.part ||
      (row.part === row.overPart &&
        row.take === row.overTake &&
        (!row.overProject || row.overProject === row.project)) ||
      row.outcome !== 'prefer')
  )
    throw new Error('Use prefer with two different parts');
  if (row.part && ['prefer', 'avoid'].includes(row.outcome) && (!row.sound || row.overPart)) {
    async function readTake(id) {
      const value = takes?.get(id);
      if (!value?.recipe) throw Error('Expired feedback take. Use a saved project instead.');
      const { expandRecipe } = await import('../lib/produce.mjs');
      return expandRecipe(value.recipe);
    }
    async function measure(project, part, take) {
      let recipe;
      try {
        recipe = take ? await readTake(take) : await reference(project);
      } catch (err) {
        if (err.code !== 'NO_RECIPE') throw err;
      }
      if (!take) {
        const doc = await getProject(project);
        const active = doc.parts.find((p) => p.id === part);
        if (!active) throw Error('Unknown or archived part ' + part);
        if (!recipe) return (await graphProfile(doc, active)).traits;
      }
      const p = resolveParts(recipe).find((p) => p.id === part);
      if (!p) throw Error('Unknown part ' + part);
      return features(p);
    }
    row.traits = await measure(row.project, row.part, row.take);
    if (row.overPart) row.against = await measure(row.overProject ?? row.project, row.overPart, row.overTake);
    const source = row.take ? await readTake(row.take) : await reference(row.project).catch(() => null);
    row.genre ??= source?.evidence?.genre;
    row.direction = source?.evidence?.direction;
  }
  if (row.genre) {
    const context = normalizeGenre({ genre: row.genre, mood: row.mood ?? '' });
    row.genre = context.genre;
    row.direction ??= context.direction;
  }
  if (row.take) row.fromTake = true;
  if (row.overTake) row.againstTake = true;
  delete row.take;
  delete row.overTake;
  await record(row);
  return row.outcome;
}
export async function history() {
  let f;
  try {
    f = await open(file(), 'r');
    const { size } = await f.stat(),
      count = Math.min(256 * 1024, size),
      buf = Buffer.alloc(count);
    await f.read(buf, 0, count, size - count);
    const rows = [];
    for (const line of buf.toString().split('\n')) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row?.outcome) rows.push(row);
      } catch {
        /* partial edge record */
      }
    }
    // Unpublished takes can teach an explicit preference. Saved-part
    // preferences stop applying when a listener removes either part.
    const active = new Map();
    const present = (id, part) => {
      if (!active.has(id))
        active.set(
          id,
          getProject(id)
            .then((doc) => new Set(doc.parts.map((p) => p.id)))
            .catch(() => new Set()),
        );
      return active.get(id).then((parts) => parts.has(part));
    };
    const ok = await Promise.all(
      rows.map(async (row) => {
        if (!row.traits) return true;
        if (!row.fromTake && !(await present(row.project, row.part))) return false;
        return (
          !row.overPart || row.againstTake || (await present(row.overProject ?? row.project, row.overPart))
        );
      }),
    );
    return rows.filter((_, i) => ok[i]).reverse();
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  } finally {
    await f?.close();
  }
}
const recipeCache = new Map();
async function recipeEntry(id) {
  assertSlug(id);
  try {
    const file = path.join(PROJECTS_DIR, id, 'recipe.json');
    const meta = await stat(file);
    const key = [meta.ino, meta.mtimeMs, meta.size].join('/');
    if (recipeCache.get(id)?.key !== key) {
      const recipe = recipeSchema.parse(JSON.parse(await readFile(file, 'utf8')));
      if (recipeCache.size >= 128) recipeCache.delete(recipeCache.keys().next().value);
      recipeCache.set(id, { key, recipe });
    }
    return recipeCache.get(id);
  } catch (e) {
    if (e.code === 'ENOENT')
      throw Object.assign(new Error(id + ' needs a grid recipe for locks. Use inspire for graph traits.'), {
        code: 'NO_RECIPE',
      });
    throw e;
  }
}
export async function reference(id) {
  return structuredClone((await recipeEntry(id)).recipe);
}
// Learn accent positions and articulated durations from active dry rolls.
// A chord is a single onset. Paired bass mixes never get an extra vote.
function articulation(p) {
  const gates = new Map();
  for (const [t, d] of p.roll.notes) gates.set(t, Math.max(gates.get(t) ?? 0, d));
  const accent = Array(16).fill(0);
  for (const t of gates.keys()) accent[Math.round(t) % 16] += 16 / p.roll.length;
  return { accent, gate: [...gates.values()].sort((a, b) => a - b)[Math.floor(gates.size / 2)] };
}
export async function corpus(rows) {
  const { projects } = JSON.parse(await readFile(path.join(PROJECTS_DIR, 'index.json'), 'utf8'));
  const bank = (
    await Promise.all(
      projects.map(async (project) => {
        if (project === 'sound-library') return [];
        try {
          const entry = await recipeEntry(project);
          const { recipe } = entry;
          const manifest = path.join(PROJECTS_DIR, project, 'project.json');
          const meta = await stat(manifest);
          const version = [meta.ino, meta.mtimeMs, meta.size].join('/');
          if (entry.manifest !== version) {
            const active = new Set(JSON.parse(await readFile(manifest, 'utf8')).parts.map((p) => p.id));
            entry.patterns = resolveParts(recipe)
              .filter((p) => active.has(p.id))
              .map((p) => ({
                project,
                part: p.id,
                pattern: signature(events(p)),
                ...(p.roll && !p.bass && { articulation: articulation(p) }),
              }));
            entry.manifest = version;
          }
          return entry.patterns;
        } catch (error) {
          if (error.code === 'NO_RECIPE') {
            const m = await stat(path.join(PROJECTS_DIR, project, 'project.json')).catch(() => null);
            if (m) return graphRows(project, [m.ino, m.mtimeMs, m.size].join('/')).catch(() => []);
          }
          return [];
        }
      }),
    )
  ).flat();
  const active = new Set(bank.map((p) => p.project + '/' + p.part));
  for (const row of rows)
    if (row.outcome === 'saved' && row.pattern && active.has(row.project + '/' + row.part)) bank.push(row);
  return bank;
}
export function lessonsFor(rows, { genre, mood, project, direction }) {
  const relevant = rows.filter(
    (r) =>
      (project && r.project === project) ||
      (r.genre === genre && genre && (!r.direction || !direction || r.direction === direction)) ||
      (!r.genre && r.mood === mood && mood) ||
      (!r.genre && !r.mood && r.sound),
  );
  const weights = new Map(),
    choices = [],
    lessons = [],
    issues = [];
  for (const r of relevant) {
    if (r.outcome === 'failed') {
      if (issues.length < 2 && !issues.includes(r.issue)) issues.push(r.issue);
      continue;
    }
    if (!['prefer', 'avoid', 'correct'].includes(r.outcome)) continue;
    if (lessons.length < 3) lessons.push([r.project, r.outcome, r.detail]);
    if (choices.length >= 24 || !r.sound || r.outcome === 'correct') continue;
    choices.push(r);
    const bump = (s, n) => weights.set(s, (weights.get(s) ?? 0) + n / Math.sqrt(choices.length));
    bump(r.sound, r.outcome === 'prefer' ? 1 : -1);
    if (r.over) bump(r.over, -1);
  }
  const preferences = [];
  for (const r of relevant) {
    if (preferences.length >= 12) break;
    if (!['prefer', 'avoid'].includes(r.outcome)) continue;
    const add = (traits, sign) => {
      if (
        traits &&
        ['density', 'offbeat', 'silence', 'recall', 'variation', 'overlap'].every((k) =>
          Number.isFinite(traits[k]),
        )
      )
        preferences.push({ traits, sign, axis: r.axis });
    };
    add(r.traits, r.outcome === 'prefer' ? 1 : -1);
    add(r.against, -1);
  }
  return { weights, lessons, issues, preferences, taste: tasteModel(relevant) };
}

// Only compare like metrics. These observations do not change musical rank.
export function observations(rows, { genre, project }) {
  const reports = [];
  for (const r of rows) {
    if (r.outcome !== 'performance' || (genre && genre !== r.genre) || (project && project !== r.project))
      continue;
    const { views } = r.metrics;
    const perThousand = {};
    for (const k of ['likes', 'shares', 'saves'])
      if (views > 0 && Number.isFinite(r.metrics[k]))
        perThousand[k] = Math.round((10000 * r.metrics[k]) / views) / 10;
    reports.push({
      project: r.project,
      context: r.detail,
      metrics: r.metrics,
      ...(Object.keys(perThousand).length && { perThousandViews: perThousand }),
    });
    if (reports.length >= 5) break;
  }
  return reports;
}
