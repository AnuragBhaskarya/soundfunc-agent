import { direction } from './direction.mjs';
import { readFileSync } from 'node:fs';
import { graphTraits } from './traits.mjs';
import { normalizeGenre } from './intent.mjs';
import { catalog } from '../lib/catalog.mjs';
import { history, lessonsFor, observations } from './memory.mjs';
import { scale, name, modes } from './theory.mjs';

const data = (file) =>
  JSON.parse(readFileSync(new URL('../../knowledge/' + file + '.json', import.meta.url)));
export const genres = data('genres'),
  cases = data('lessons');
export const moods = {
  dark: ['phrygian', 'bell', 'growl'],
  aggressive: ['harmonic_minor', 'scoop', 'steel'],
  haunting: ['harmonic_minor', 'glass', 'sub'],
  nostalgic: ['major', 'vibrato', 'sub'],
  bright: ['lydian', 'pluck', 'bounce'],
  hypnotic: ['dorian', 'bell', 'rubber'],
  calm: ['minor_pentatonic', 'vibrato', 'sub'],
  melancholic: ['minor', 'glass', 'sub'],
};
export function profile({ genre = 'melody', mood = '', key, direction: feel }) {
  if (!Object.hasOwn(genres, genre))
    throw new Error('Choose ' + Object.keys(genres).join(', ') + ' or supply your own recipe style');
  const g = genres[genre];
  const color = Object.entries(moods).find(([word]) => mood.toLowerCase().split(/\W+/).includes(word))?.[1];
  key ??= color ? g.key.split(' ')[0] + ' ' + color[0] : g.key;
  const tempo = { modern: 120, murder: 126, pressure: 128 }[feel] ?? g.bpm;
  const bpm = /slow/i.test(mood) ? Math.min(120, tempo) : tempo;
  return { ...g, bpm, key, scale: scale(key), color };
}
export async function knowledge(input, rows = history()) {
  if (input.genre) input = normalizeGenre({ mood: '', ...input });
  const { genre = 'melody', topic = '', mood = '', role, bpm } = input;
  const memory = await rows;
  if (topic === 'performance') return { observations: observations(memory, input) };
  const p = profile({ ...input, genre }),
    { weights, lessons, issues } = lessonsFor(memory, { ...input, genre });
  const tags = new Set([
    genre,
    input.direction,
    mood,
    ...mood.toLowerCase().split(/\W+/),
    input.project,
    ...topic.toLowerCase().split(/[ ,]+/),
  ]);
  const relevant = cases
    .map((c) => [c, (tags.has(c.project) ? 8 : 0) + c.tags.filter((t) => tags.has(t)).length])
    .filter(([, n]) => n)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([c]) => [c.project, c.lesson]);
  const result = {
    bpm: bpm ?? p.bpm,
    guidance: direction({ ...input, genre }).guidance,
    direction: p.direction,
    key: p.key,
    notes: p.scale.steps.map(name),
    references: relevant,
  };
  if (input.project && topic === 'traits') {
    const [id, part, ...extra] = input.project.split('/');
    if (extra.length) throw new Error('Use project/part');
    result.traits = await graphTraits(id, part);
  }
  if (lessons.length) result.listenerNotes = lessons;
  if (issues.length) result.recentIssues = issues;
  if (topic === 'harmony') result.triads = p.scale.steps.map((_, i) => p.scale.chord(i).map(name));
  if (topic === 'modes') result.modes = Object.keys(modes);
  if (role) {
    const hints = [...p.leads, ...(p.bass ?? []), ...(p.color ?? [])];
    const bank = await catalog();
    const rank = (r) =>
      (hints.includes(r.id) ? 2 : 0) +
      (p.color?.includes(r.id) ? 0.35 : 0) +
      (r.rules?.bpm && ((bpm ?? p.bpm) < r.rules.bpm[0] || (bpm ?? p.bpm) > r.rules.bpm[1]) ? -0.4 : 0) +
      1.4 * Math.tanh(weights.get(r.id) ?? 0) +
      [...tags].filter((t) => t && [r.name, r.cue, r.rules?.cue].join(' ').toLowerCase().includes(t)).length;
    result.sounds = bank
      .filter((r) => r.role.toLowerCase() === role.toLowerCase() && r.patch)
      .sort((a, b) => rank(b) - rank(a))
      .slice(0, 3)
      .map((r) => [r.id, r.cue ?? r.rules?.cue ?? r.name, r.avoid ?? r.rules?.avoid]);
  }
  return result;
}
