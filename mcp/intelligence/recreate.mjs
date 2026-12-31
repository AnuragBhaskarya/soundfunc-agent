// Timed sections are independent of graph length, quantization and grid BPM.
import { instrumentScore } from './reconstruction.mjs';
import { checkSignal } from './acoustics.mjs';
import { studioLoop } from '../../mix.js';
import { compareAudio, gateReport } from './fidelity.mjs';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Engine, build, freqOf, audible, ymaxOf } from '../../engine.js';
import { programText, MAX_LEN } from '../../program.js';
import { assertSlug, saveProject, PROJECTS_DIR } from '../lib/projects.mjs';
import { runAudioWorker, sourceName } from '../lib/analysis.mjs';

export const recreateSchema = z
  .object({
    source: z.string().min(1),
    lead_stem: z
      .string()
      .refine((v) => path.isAbsolute(v), 'Use an aligned local stem with an absolute path.')
      .optional(),
    id: z.string(),
    title: z.string().optional(),
    seconds: z.number().min(0.5).max(30).default(30),
    start_sec: z.number().nonnegative().default(0),
    parts: z.number().int().min(1).max(8).optional(),
    cuts_sec: z.array(z.number().positive()).max(7).optional(),
    drop_hint_sec: z.number().positive().optional(),
    compare_audio: z.boolean().default(false),
    tail_ms: z
      .number()
      .int()
      .min(0)
      .max(400)
      .default(0)
      .describe('Optional extra bass release in ms. Clamped before the next attack and section end.'),
    complete_loop: z.boolean().default(false),
    f_lo: z.number().min(100).max(3000).default(160),
    f_hi: z.number().min(150).max(6000).default(3100),
    bpm: z.number().min(30).max(260).optional(),
    texture: z.enum(['auto', 'raw', 'measured', 'rawLead', 'rawBass', 'additive']).default('auto'),
    save: z.boolean().default(false),
    replace: z.boolean().default(false),
  })
  .strict();
const round = (n) => +n.toFixed(6);
const rest = '0/0';
function sequence(rows, expr) {
  const arms = [];
  let end = 0;
  for (const row of rows) {
    const [a, b] = row;
    if (a > end) arms.push('s<' + a, rest);
    if (a < end || b <= a) throw new Error('Overlapping or reversed source events');
    arms.push('s<' + b, expr(row));
    end = b;
  }
  return arms.length ? 'piecewise(' + [...arms, rest].join(',') + ')' : rest;
}
function leadLine(s) {
  const m = s.motion;
  if (m) {
    const [a, b] = m.pitches;
    return `piecewise(s<${m.start},0/0,s<${m.end},piecewise(mod(s-${m.phase},${round(2 * m.period)})<${m.period},${a},${b})*exp(${m.rate}*max(0,s-${m.fromSec})),0/0)`;
  }
  return sequence(s.lead, ([a, b, n, target]) =>
    target ? `${n}+(${round((target - n) / (b - a))})*(s-${a})` : n,
  );
}

function scoreSection(s, index, total) {
  const sourceLength = round(s.end - s.start),
    duration = round(sourceLength + (s.extension ?? 0));
  const unit = duration / 16;
  const timed = s.extension ? `piecewise(t<${round(s.join ?? sourceLength)},t,t-${s.repeat[0]})` : 't';
  const defs = [
    ['t', `${unit}*(x+8)`],
    ['s', timed],
    ['pitch(h)', 'ln(h/89.375)/0.45'],
  ];
  const bass = sequence(s.bass, ([a, , f]) => `${f}+kick(s-${a})`);
  const lead = leadLine(s);
  // With a 1/2 partial the written fundamental is twice the desired frequency.
  // This preserves sub-50 Hz tails. y2 uses the engine's unscaled attack voice.
  const display = lead !== rest ? 'pitch(line)' : s.bass.length ? 'pitch(low)' : rest;
  if (s.bass.length) {
    // Above 125 Hz the pitch threshold alone would keep the attack lane
    // open across repeated hits. Gate those transients independently.
    if (s.bass.some(([, , hz]) => hz >= 125)) {
      const strikes = sequence(
        s.bass.map(([a, b, hz]) => [a, Math.min(b, round(a + 0.022)), hz]),
        () => 'pitch(low)',
      );
      defs.unshift(['y2', strikes]);
    } else defs.unshift(['y2', 'piecewise(low>125,pitch(low),0/0)']);
    defs.push(['kick(u)', '164*exp(-130*u)+42*exp(-36*u)'], ['low', bass]);
    const weight = s.pickupStart != null ? 2 : (s.weight ?? 1);
    for (let i = lead === rest ? 1 : 0; i < weight; i++) defs.push(['y' + (3 + i), 'pitch(low)']);
  } else defs.unshift(['y2', rest]);
  if (lead !== rest) defs.push(['line', lead]);
  if (s.motion?.octaveBelow) defs.push(['y7', 'pitch(line/2)']);
  const drums = {};
  for (const [role, lane, duration, pitch] of [
    ['snares', 'y8', 0.052, 230],
    ['hats', 'y9', 0.026, 2800],
  ]) {
    const times = s.drums?.[role] ?? [];
    if (!times.length) continue;
    const clock = role === 'snares' ? 'sn' : 'hh';
    const arms = times.map((t, i) => (i === times.length - 1 ? t : 's<' + times[i + 1] + ',' + t));
    const stamp = arms.length === 1 ? arms[0] : 'piecewise(' + arms.join(',') + ')';
    drums[role] = 1 + defs.filter(([name]) => /^y[2-9]$/.test(name)).length;
    defs.push(
      [clock, 's-' + stamp],
      [lane, `piecewise(${clock}<0,0/0,${clock}<${duration},pitch(${pitch / 2}),0/0)`],
    );
  }
  const tone = {
    ...(Object.keys(drums).length && { drums }),
    partials: s.motion
      ? [
          [0.5, 1],
          [1.5, 0.49],
          [1.25, 0.21],
          [1.75, 0.12],
          [2.5, 0.14],
        ]
      : [
          [0.5, 1],
          [1.5, 0.23],
          [2.5, 0.105],
          [3.5, 0.04],
        ],
    attack: 0.001,
    decay: 0,
    drift: 0,
    drive: s.bass.length ? 2 : 1.55,
  };
  const id = total === 2 ? (index ? 'drop' : 'before') : 'part-' + (index + 1);
  const label =
    total === 2
      ? index
        ? '2/2 · Drop'
        : '1/2 · Before the drop'
      : index + 1 + '/' + total + ' · ' + s.start + '–' + round(s.end) + ' s';
  return { id, label, unit, display, defs, tone, wave: 'raw' };
}

export async function verifySection(part, s) {
  const code = programText(part.display, part.defs);
  if ([...code].length > MAX_LEN)
    throw new Error(
      'Too many separate events in this section. Narrow the pitch band or excerpt. No extra parts created.',
    );
  const eng = new Engine(),
    built = await build(eng, null, code, { unit: part.unit });
  try {
    const duration = part.unit * 16;
    if (Math.abs(duration - (s.end - s.start + (s.extension ?? 0))) > 0.00001)
      throw new Error('Section length drift');
    const probes = s.anchors.map(([t, hz]) => [t, hz]);
    // Compare the intended audible fundamental, not the carrier or its octave.
    const at = (t) => (16 * t) / duration - 8;
    const ys = eng.eval(
      built.h,
      Float64Array.from(probes, ([t]) => at(t)),
    );
    const ratio = part.tone.rack ? 1 : part.tone.partials[0][0];
    const errors = probes.flatMap(([, hz], j) =>
      audible(ys[j], ymaxOf(built.view)) ? [Math.abs(1200 * Math.log2((freqOf(ys[j]) * ratio) / hz))] : [],
    );
    const covered = probes.filter(
      ([, hz], j) =>
        audible(ys[j], ymaxOf(built.view)) && Math.abs(12 * Math.log2((freqOf(ys[j]) * ratio) / hz)) < 0.8,
    ).length;
    const pitchAgreement = probes.length ? round(covered / probes.length) : null;
    if (probes.length >= 4 && pitchAgreement < 0.75)
      throw new Error('Stable source pitches missing. Review the lead band or cut.');
    const steps = Math.ceil(duration * 500);
    const layers = eng.evalLayers(
      built.h,
      Float64Array.from({ length: steps }, (_, i) => at((i + 0.5) / 500)),
    );
    const max = ymaxOf(built.view);
    if (!layers.some((l) => l.some((y) => audible(y, max)))) throw new Error('Silent section');
    for (const [start, end, root] of s.bass) {
      const i = Math.ceil(start * 500);
      const tail = Math.floor((end - 0.008) * 500);
      if (
        !layers.some(
          (l, j) =>
            (part.tone.rack ? j === 1 : j !== 1) &&
            audible(l[i], max, built.view[2]) &&
            audible(l[tail], max, built.view[2]) &&
            freqOf(l[i]) * ratio > root + 60 &&
            Math.abs(freqOf(l[tail]) * ratio - root) < Math.max(5, 0.08 * root),
        )
      )
        throw new Error('Bass attack or tail missing at ' + start);
    }
    const bars = part.tone.bars ?? 4;
    const { data } = studioLoop(eng, built.h, part.unit, built.view, part.wave, bars, null, part.tone);
    const audio = checkSignal(data, bars);
    return {
      signal: { peak: audio.peak, lowShare: audio.lowShare, phoneDb: audio.phoneDb },
      pitchAgreement,
      meanCents: errors.length ? round(errors.reduce((a, b) => a + b, 0) / errors.length) : null,
      gates: gateReport(part, s, layers),
      ...(s.envelopes && { envelopeCorrelation: compareAudio(eng, built, part, s.envelopes, data) }),
      ...(probes.length < 4 && { warning: 'Too few stable probes for a pitch verdict' }),
      stableProbes: probes.length,
      lowEvents: s.bass.length,
      characters: [...code].length,
    };
  } finally {
    eng.release(built.h);
  }
}
export async function createTimed(input) {
  const opt = recreateSchema.parse(input);
  const { id, title, replace, save, ...args } = opt;
  assertSlug(id);
  if (args.tail_ms && args.texture === 'additive')
    throw Error('For extra bass release use a native texture.');
  if (args.f_lo >= args.f_hi) throw new Error('Choose a nonempty lead frequency range');
  if (args.parts == null)
    args.parts = args.cuts_sec?.length ? args.cuts_sec.length + 1 : args.drop_hint_sec ? 2 : 1;
  if (args.parts > 2 && !args.cuts_sec?.length)
    throw new Error('Choose musical cuts in seconds. Do not divide the track into grid blocks.');
  if (args.drop_hint_sec && args.parts !== 2) throw new Error('A drop hint requires two parts');
  if (save) {
    for (const name of ['recipe.json', 'project.json']) {
      try {
        await readFile(path.join(PROJECTS_DIR, id, name));
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      if (name === 'recipe.json') throw new Error('Keep the existing recipe intact. Use a new project ID.');
      if (!replace) throw new Error(id + ' exists. Use replace only for an intentional revision.');
    }
  }
  const data = await runAudioWorker({ ...args, compare_audio: true, mode: 'recreate' });
  const { sections, grid } = data;
  if ((args.tail_ms || args.texture === 'rawBass') && !sections.some((s) => s.bass.length))
    throw Error('Bass texture or release needs a detected low attack.');
  if (sections.length !== args.parts) throw new Error('Section count differs from the brief');
  const parts = [],
    report = [];
  for (const [i, s] of sections.entries()) {
    const base = scoreSection(s, i, sections.length);
    const expressive =
      s.tracking?.octaveFrames || (s.color?.partials.length >= 4 && s.lead.some((n) => n.length === 4));
    const required =
      (s.bass.length && (args.tail_ms > 0 || args.texture === 'rawBass')) ||
      ['raw', 'measured', 'rawLead'].includes(args.texture);
    const variants = [];
    let winner, error;
    if (!required) variants.push([base, 'additive']);
    if (required || (expressive && args.texture === 'auto')) {
      try {
        const native = instrumentScore(base, s, grid.bpm, args.texture, args.tail_ms);
        if (native) variants.push([native, args.texture === 'auto' ? 'measured' : args.texture]);
        else if (required)
          throw Error('Insufficient pitch or timbre evidence for this texture. Use auto without tail_ms.');
      } catch (e) {
        if (required) throw e;
        error = e;
      }
    }
    for (const [part, texture] of variants) {
      try {
        const diagnostics = await verifySection(part, s);
        const c = diagnostics.envelopeCorrelation;
        const fit = 0.4 * (c?.low ?? 0) + 0.3 * (c?.brightness ?? 0) + 0.3 * (c?.level ?? 0);
        if (!winner || fit > winner.fit) winner = { part, texture, diagnostics, fit };
      } catch (e) {
        error = e;
      }
    }
    if (!winner) throw error;
    const { part, texture, diagnostics } = winner;
    if (!args.compare_audio) delete diagnostics.envelopeCorrelation;
    delete s.envelopes;
    report.push({
      id: part.id,
      window: [round(args.start_sec + s.start), round(args.start_sec + s.end)],
      ...diagnostics,
      texture,
      tracking: s.tracking,
      ...(args.tail_ms && s.bass.length ? { requestedExtraTailMs: args.tail_ms } : {}),
      ...(error && { fallback: error.message.slice(0, 160) }),
      ...(s.motion && { alternatingHz: s.motion.pitches, periodSec: s.motion.period }),
      ...(s.extension && {
        repeatSec: s.repeat[0],
        inferredTailSec: round(s.end - s.start + s.extension - s.join),
      }),
    });
    parts.push(part);
  }
  const project = { id, title: title ?? id, source: sourceName(args.source), bpm: grid.bpm, parts };
  const summary = {
    title: project.title,
    pulseBpm: grid.bpm,
    scope: 'Estimated lead, low attacks and transient timing. Drum identities and tone are inferred.',

    sourceSeconds: data.duration,
    pickups: data.pickups,
    parts: report,
    saved: save,
  };
  if (save) await saveProject({ ...project, replace, transcription: { ...summary, sections } });
  return { summary, project };
}
