#!/usr/bin/env node
// Fast commands share the MCP implementations without starting a second Node process.
import { performanceFor } from './intelligence/performance.mjs';
import { compare } from '../performance.js';
import { programText } from '../program.js';
import { createTimed } from './intelligence/recreate.mjs';
import { sketch } from './lib/analysis.mjs';
import { installLibrary, lookup } from './lib/catalog.mjs';
import { produce, assess } from './lib/produce.mjs';
import { ideas } from './intelligence/composition.mjs';
import { knowledge } from './intelligence/knowledge.mjs';
import { feedback } from './intelligence/memory.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { renderAudition } from './lib/audition.mjs';
import { starter } from './lib/starters.mjs';
import { checkKicks, recipeSchema, resolveParts } from './lib/recipe.mjs';
import { assertSlug, STUDIO_ROOT } from './lib/projects.mjs';

const HELP = `Three jobs (node mcp/studio.mjs ...)
  song ID RECORDING [--title TEXT]     measure, write, check and save a known song
  song-setup                           install Demucs and Basic Pitch once, so songs are split first
       [--bpm 126] [--as-bpm 126] [--at SECONDS] [--drop-bars 8] [--whole-mix]
  song ID                              check again after editing projects/ID/remake.json
       [--start SEC] [--bpm BPM] [--loop-bars N] [--replace]
  video ID --mode hook|stems --check   test the video in seconds
  video ID OUT.mp4 --mode hook|stems   draw it
       [--hooks line,tan,heart] [--meme FILE] [--names KICK,SNARE] [--passes N] [--repeats 1,1,2] [--phrase]
  original ID "BRIEF" [--save]         compose something new
More: node mcp/studio.mjs help`;
const MORE = `
Songs on a web page
  song-map                             print the script that measures a playing page
More video options
  [--mode loop] [--no-tease] [--tease-bars N] [--flow] [--stem-bars N] [--silence BEATS] [--dark] [--headline TEXT] [--handle NAME] [--jobs N]
  paper ID OUT.mp4 [--headline TEXT]   3D paper world: melody alone, then the drop
       [--stills 1.5,4.2]              save those moments as pictures first
Specialist
  recreate AUDIO SLUG [--parts 2 --drop SEC --save]
  ideas|knowledge|feedback INPUT.json
  assess SCORE.json [--mix]
  sketch AUDIO SLUG [--parts N --bars N]
  produce RECIPE.json [--from SKETCH.json] [--replace]
  catalog [ID]
  library
  sounds [ID SLUG]
  hook BRIEF.json
  lab EXPERIMENT.json
  study AUDIO
  timeline AUDIO [--start SEC] [--seconds SEC] [--bpm BPM] [--side]
  draft AUDIO SLUG [--bars 4]
  build RECIPE.json [--reference AUDIO] [--save] [--reel] [--formula-style beautified|raw] [--light] [--formulas] [--audition]`;

const { positionals: [command, file, slug], values: opts } = parseArgs({
  allowPositionals: true,
  options: {
    'tail-ms':{type:'string'}, texture:{type:'string'}, 'lead-stem':{type:'string'}, cuts:{type:'string'}, drop:{type:'string'}, complete:{type:'boolean'}, title:{type:'string'},
    pick:{type:'string'}, mix:{type:'boolean'},parts:{type:'string'}, from:{type:'string'}, replace:{type:'boolean'},
    audition: { type: 'boolean' }, stills: { type: 'string' }, formulas: { type: 'boolean' },
    'formula-style': { type: 'string', default: 'raw' },
    light: { type: 'boolean' }, reel: { type: 'boolean' }, save: { type: 'boolean' }, reference: { type: 'string' },
    bpm: { type: 'string' }, start: { type: 'string' }, bars: { type: 'string', default: '2' },
    subdiv: { type: 'string', default: 'auto' }, seconds: { type: 'string' },
    side: { type: 'boolean' }, tuning: { type: 'string' },
    mode: { type: 'string', default: 'hook' }, hooks: { type: 'string' }, names: { type: 'string' }, passes: { type: 'string' }, repeats: { type: 'string' }, silence: { type: 'string' }, 'tease-bars': { type: 'string' }, flow: { type: 'boolean' }, phrase: { type: 'boolean' }, 'whole-mix': { type: 'boolean' }, 'as-bpm': { type: 'string' }, at: { type: 'string' }, 'drop-bars': { type: 'string' },
    'stem-bars': { type: 'string' }, 'no-tease': { type: 'boolean' }, meme: { type: 'string' }, dark: { type: 'boolean' }, headline: { type: 'string' }, handle: { type: 'string' }, check: { type: 'boolean' }, jobs: { type: 'string' },
    'loop-bars': { type: 'string' },
  },
});
let client;
async function call(name, args) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 300000 });
  const text = response.content[0].text;
  if (response.isError) throw new Error(text);
  return JSON.parse(text);
}

function audioSource(value) {
  return /^https?:\/\//.test(value) ? value : path.resolve(value);
}

async function timeline() {
  return call('sf_analyze_audio', {
    mode: 'timeline', source: audioSource(file), prefer_side: opts.side,
    bpm: opts.bpm === undefined ? undefined : Number(opts.bpm),
    max_sec: Number(opts.seconds ?? 20), start_sec: Number(opts.start ?? 0),
  });
}

async function study() {
  return call('sf_analyze_audio', {
    mode: 'study', source: audioSource(file),
    max_sec: Number(opts.seconds ?? 240), start_sec: Number(opts.start ?? 0),
  });
}

async function draft() {
  assertSlug(slug);
  const source = audioSource(file);
  const scan = await call('sf_analyze_audio', {
    mode: 'scan_audio', source, max_sec: Number(opts.seconds ?? 20),
    bpm: opts.bpm === undefined ? undefined : Number(opts.bpm),
    start_sec: Number(opts.start ?? 0),
    t0: opts.start === undefined ? undefined : Number(opts.start),
  });
  const bpm = scan.estimatedBpm;
  const bars = Number(opts.bars);
  const extract = subdiv => call('sf_analyze_audio', {
    mode: 'extract_slice', source, start_sec: scan.t0, bpm, bars, subdiv,
    prefer_side: opts.side, tuning_cents: opts.tuning === undefined ? undefined : Number(opts.tuning),
  });
  // A sounding off-eighth is evidence for a faster grid. A short release alone isn't.
  let subdiv = opts.subdiv;
  let take = await extract(subdiv === 'auto' ? '16th' : subdiv);
  let offbeatChanges;
  if (subdiv === 'auto') {
    offbeatChanges = take.melodyNotes.flatMap((v, i, notes) =>
      i % 2 && v !== 'REST' && v !== notes[i - 1] ? [i] : []);
    subdiv = offbeatChanges.length >= Math.max(2, bars * 2) ? '16th' : '8th';
    if (subdiv === '8th') take = await extract(subdiv);
  }
  // Estimate roots after the transient, always expressing hits in eighths.
  const attacks = take.attackSteps.low;
  const bassDraft = { cycle: bars * 8, hits: [], roots: [] };
  for (const i of attacks) {
    const next = take.bassNotes[i + 1];
    const root = next && next !== 'REST' && !attacks.includes(i + 1) ? next : take.bassNotes[i];
    if (root !== 'REST') {
      bassDraft.hits.push(i / (subdiv === '16th' ? 2 : 1));
      bassDraft.roots.push(root);
    }
  }
  const review = take.steps.filter(r => r.flags.length).map(r => ({
    step: r.step, flags: r.flags, candidates: r.topCandidates.map(c => [c.note, c.hz, c.salience]),
  }));
  return {
    id: slug, title: slug, source: path.basename(source), bpm, startSec: scan.t0,
    bars, subdiv, tuningCents: take.tuningCents, melody: take.melodyNotes,
    parts: [{ id: 'clean', label: 'Clean lead', style: 'dreamcore' }],
    evidence: {
      warning: take.tuningConcentration < .3
        ? 'Weak pitch grid. Listen for glides, noise or stacked notes before treating steps as a melody.'
        : scan.grid.warning,
      grid: scan.grid, offbeatChanges, bassDraft: bassDraft.hits.length ? bassDraft : null,
      barMap: scan.sections.map(({ bars, startSec, rms, subPct }) => ({ bar: Number(bars), startSec, rms, subPct })),
      channel: take.channelUsed, tuningConcentration: take.tuningConcentration,
      bassNotes: take.bassNotes, attackSteps: take.attackSteps, review,
    },
  };
}

// Use one continuous audio encode. Joining the AAC tracks of individual scenes
// would insert encoder padding at each cut.
async function renderReel(dir, formulas, reports) {
  const temp = await mkdtemp(path.join(dir, '.scenes-'));
  try {
    const video = [];
    const audio = [];
    for (const [i, part] of formulas.entries()) {
      const { bars, wave } = reports[i];
      const seconds = Math.round(16 * part.unit * 48000) / 48000;
      const filename = `scene-${i}.mp4`;
      await call('sf_render', {
        display: part.display, defs: part.defs, unit: part.unit, bars, wave, tone: part.tone, space: part.space,
        format: 'mp4', outPath: path.join(temp, filename), invertOnDrop: 'off',
        theme: opts.light ? 'light' : 'dark', formulaStyle: opts['formula-style'],
        caption: `${i + 1}/${formulas.length}   ·   ${Number((15 * bars / part.unit).toFixed(2))} BPM`,
      });
      video.push(`file '${filename}'\nduration ${seconds}`);
      audio.push(`file '../${part.id}.wav'`);
    }
    await writeFile(path.join(temp, 'video.txt'), video.join('\n') + '\n');
    await writeFile(path.join(temp, 'audio.txt'), audio.join('\n') + '\n');
    const output = path.join(dir, opts.light ? 'reel-white.mp4' : 'reel.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y',
      '-f', 'concat', '-safe', '0', '-i', 'video.txt',
      '-f', 'concat', '-safe', '0', '-i', 'audio.txt',
      '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k',
      '-movflags', '+faststart', output], { cwd: temp });
    return output;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function build() {
  const recipe = recipeSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  const { id, title, artist, key, source, bpm } = recipe;
  const parts = resolveParts(recipe);
  if (opts.reference && !parts.some(p => p.style === 'dreamcore' && !p.lead && !p.space)) {
    throw new Error('Reference scoring requires a plain dreamcore part without an ornament or space');
  }
  assertSlug(id);
  for (const part of parts) assertSlug(part.id, 'part id');
  const dir = opts.save ? path.join(STUDIO_ROOT, 'projects', id, 'renders') : path.resolve('.data', id);
  const formulas = [];
  const reports = [];
  for (const part of parts) {
    const { bars, subdiv, tuningCents = 0, melody, duty, pluck } = part;
    const { glide, roll, style, support, hats, hatVoice, bass, snares, label, lead, reply, percussion, rhythm, space } = part;
    if (style === 'rage_heavy_808' && !bass?.roots?.length && bass?.note == null) {
      throw new Error('Supply a deliberate bass root or roots for the heavy part');
    }
    const native=part.rack && await compare(performanceFor(part,bpm));
    const mix = native ? {
      ...native.part,code:programText(native.part.display,native.part.defs),
      wave:'raw',warnings:[],durationSec:native.part.unit*16,
      meta:{verification:native.report,lead:part.rack.lead}
    } : await call('sf_compose', { bpm, bars, subdiv, tuningCents, melody, glide, roll, duty, pluck, style, support, hats, hatVoice, bass, snares, lead, reply, percussion, rhythm, space });
    const steps = bars * (subdiv === '16th' ? 16 : 8);
    const { code, unit, display, defs, warnings } = mix;
    const wave = part.wave ?? mix.wave;
    const tone = native?.part.tone ?? part.tone ?? roll?.tone;
    const phase = style === 'arc' ? .5 : Math.min(.25, (duty ?? 1) * .8);
    const check = await call('sf_inspect', { code, unit, steps, bars, tuningCents, phase, wave, tone, space });
    const { rms, peak, maxShake } = check.audioStats;
    if (Object.values(check.warnings).some(Boolean) || !rms || peak >= 1) {
      throw new Error(`${part.id} failed audio checks: ${JSON.stringify({ ...check.warnings, rms, peak })}`);
    }
    if ((roll && bass) || ['tekk', 'steel', 'pulse', 'undertow'].includes(mix.meta.bassVoice)) {
      checkKicks(mix.meta.bassPlan, bars, check.bassAttacks, maxShake);
    }
    if (!mix.meta.verification) {
      for (const { step, active } of check.stepReadback) {
        const expected = mix.meta.notesDecoded[step % melody.length];
        const actual = active.find(v => v.layer === 'y')?.note ?? 'REST';
        if (expected !== actual) throw new Error(`${part.id} step ${step}: expected ${expected}, got ${actual}`);
      }
    }
    const outPath = path.join(dir, part.id + '.wav');
    await call('sf_render', { code, unit, bars, wave, tone, space, format: 'wav', outPath });
    const report = { id: part.id, wave, space: mix.space, bars, steps,
      lead: mix.meta.lead, reply, percussion, bassVoice: mix.meta.bassVoice, verification: mix.meta.verification,
      ...(opts.formulas ? { code } : {}),
      ...(mix.meta.bassPlan ? { bassPlan: mix.meta.bassPlan, observedAttacks: check.bassAttacks } : {}), seconds: mix.durationSec, rms, peak, maxShake, warnings, outPath };
    if (opts.reference && style === 'dreamcore' && !space && !lead) {
      const ref = path.resolve(opts.reference);
      const start = part.startSec ?? 0;
      report.score = await call('sf_score_accuracy', {
        code, wave, tone, bpm, bars, subdiv, tuning_cents: tuningCents, ref_source: ref, ref_start_sec: start,
      });
      // Aligned local comparison. Keep the source out of the distributable project.
      report.comparison = path.join(dir, part.id + '-compare.wav');
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(start), '-t', String(unit * 16),
        '-i', ref, '-i', outPath, '-filter_complex',
        '[0:a]aformat=channel_layouts=mono,aresample=48000[a];[1:a]aformat=channel_layouts=mono[b];[a][b]join=inputs=2:channel_layout=stereo:map=0.0-FL|1.0-FR',
        '-ac', '2', report.comparison]);
    }
    reports.push(report);
    formulas.push({ id: part.id, label, unit, ...(tone ? { tone } : {}), ...(space ? { space } : {}), ...(wave === 'raw' ? {} : { wave }), display, defs });
  }
  const audition = opts.audition ? renderAudition(dir, reports, formulas) : undefined;
  const reel = opts.reel ? await renderReel(dir, formulas, reports) : undefined;
  if (opts.save) {
    await produce(recipe,true);
  }
  return { id, saved: !!opts.save, reel, audition, reports };
}

try {
  if (['ideas','knowledge','feedback'].includes(command) && file) {
    const args=JSON.parse(await readFile(file,'utf8'));
    const pool=new Map();
    if (opts.from) {
      const sketch=JSON.parse(await readFile(opts.from,'utf8'));
      pool.set('sketch',sketch);
      args.source??='sketch';
    }
    if(opts.save && command==='ideas') args.count=1;
    const result=command==='ideas'?await ideas(args,pool):command==='knowledge'?await knowledge(args):await feedback(args);
    if(opts.save && command==='ideas') console.log(await produce(result.choices[0].recipe));
    else console.log(JSON.stringify(result));
  } else if (command === 'catalog') {
    console.log(JSON.stringify(await lookup(file)));
  } else if (command === 'help') {
    console.log(HELP.replace(/\nMore: .*/, '') + MORE);
  } else if (command === 'original' && file && slug) {
    const { localDirector } = await import('./intelligence/director.mjs');
    const result = await localDirector()('sf_create', { id: file, brief: slug, save: !!opts.save });
    console.log(opts.save ? result.title : JSON.stringify(result));
  } else if (command === 'song' && file) {
    const { makeSong } = await import('./lib/remake.mjs');
    const fix = { bpm: opts.bpm && Number(opts.bpm), start: opts.start === undefined ? undefined : Number(opts.start), bars: opts['loop-bars'] && Number(opts['loop-bars']) };
    const result = await makeSong(file, { source: slug && path.resolve(slug), title: opts.title, map: fix, replace: opts.replace, whole: opts['whole-mix'], asBpm: opts['as-bpm'] && Number(opts['as-bpm']), at: opts.at === undefined ? undefined : Number(opts.at), bars: opts['drop-bars'] && Number(opts['drop-bars']) });
    console.log(JSON.stringify(result, null, 1));
    if (result.stops) process.exitCode = 1;
  } else if (command === 'song-setup') {
    const { installStems } = await import('./lib/stems.mjs');
    console.log(await installStems());
  } else if (command === 'song-map') {
    // Compressed for pasting into the page that plays the song.
    const { transform } = await import('esbuild');
    const code = await readFile(new URL('./song-map.js', import.meta.url), 'utf8');
    process.stdout.write((await transform(code, { minify: true, target: 'es2022' })).code);
  } else if (command === 'video' && file && (slug || opts.check)) {
    // Hook and stems videos share the browser's sequencer and picture code.
    const { renderProjectVideo } = await import('./lib/renderer.mjs');
    const [project, part] = file.split('/');
    const made = await renderProjectVideo({
      project, part, outPath: slug ? path.resolve(slug) : 'check.mp4', check: opts.check, jobs: opts.jobs && Number(opts.jobs), mode: opts.mode, theme: opts.dark ? 'dark' : 'light',
      hooks: opts.hooks?.split(','), names: opts.names?.split(','), tease: !opts['no-tease'] && !opts.flow, flow: opts.flow, phrase: opts.phrase, teaseBars: Number(opts['tease-bars'] ?? 0),
      passes: Number(opts.passes ?? 2), repeats: opts.repeats?.split(',').map(Number), silence: Number(opts.silence ?? 0), stemBars: Number(opts['stem-bars'] ?? 0),
      meme: opts.meme && path.resolve(opts.meme), headline: opts.headline, brandMark: opts.handle ?? '',
    });
    console.log(JSON.stringify(made, null, opts.check ? 1 : 0));
    if (made.problems) process.exitCode = 1;
  } else if (command === 'paper' && file && slug) {
    const { renderPaper } = await import('./lib/paper.mjs');
    console.log(JSON.stringify(await renderPaper({ project: file, outPath: path.resolve(slug), title: opts.headline, stills: opts.stills?.split(',').map(Number) })));
  } else if (command === 'library') {
    console.log(await installLibrary());
  } else if (command === 'recreate' && file && slug) {
    const number = v => v === undefined ? undefined : Number(v);
    const {summary}=await createTimed({
      source:audioSource(file),id:slug,title:opts.title,seconds:number(opts.seconds),
      parts:number(opts.parts),start_sec:number(opts.start),bpm:number(opts.bpm),
      cuts_sec:opts.cuts?.split(',').map(Number),drop_hint_sec:number(opts.drop),
      tail_ms:number(opts['tail-ms']),texture:opts.texture,lead_stem:opts['lead-stem']?path.resolve(opts['lead-stem']):undefined,
      complete_loop:opts.complete,compare_audio:opts.mix,save:opts.save,replace:opts.replace,
    });
    console.log(JSON.stringify(summary));
  } else if (command === 'sketch' && file && slug) {
    const number = v => v === undefined ? undefined : Number(v);
    console.log(JSON.stringify(await sketch({
      source:audioSource(file), id:slug, bpm:number(opts.bpm), bars:number(opts.bars),
      parts:number(opts.parts), start_sec:number(opts.start), prefer_side:opts.side,
      subdiv:opts.subdiv, tuning_cents:number(opts.tuning),
    })));
  } else if (['produce','assess'].includes(command) && file) {
    const data=JSON.parse(await readFile(file,'utf8'));
    const source=opts.from ? JSON.parse(await readFile(opts.from,'utf8')) : data.choices ? data : undefined;
    const take=source?.choices ? source.choices[Number(opts.pick??1)-1] : source;
    if(source&&!take)throw new Error('Select a valid 1-based --pick');
    const input=!opts.from&&source ? {} : data;
    if(command==='assess')console.log(JSON.stringify(await assess(input,take,opts.mix)));
    else console.log(await produce(input,opts.replace,take));
  } else {
    await legacy();
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await client?.close();
}

async function legacy() {
  if (command !== 'sounds' && (!file || !['study', 'timeline', 'draft', 'build', 'lab', 'hook'].includes(command))) {
    throw new Error(command ? `Unknown or incomplete command "${command}".\n${HELP}` : HELP);
  }
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  client = new Client({ name: 'soundfunc-studio', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(new URL('server.mjs', import.meta.url))],
  }));
  async function hook() {
    return call('sf_hook', { brief: JSON.parse(await readFile(file, 'utf8')) });
  }
  async function lab() {
    return call('sf_lab', { experiment: JSON.parse(await readFile(file, 'utf8')) });
  }
  async function sounds() {
    const library = await call('sf_sound_library', {});
    if (!file) return library;
    if (file !== 'telephone') return starter(library, file, assertSlug(slug ?? `${file}-study`));
    const { bpm, bars, subdiv, tuningCents, melody, duty, ...mix } = library.example;
    return {
      id: assertSlug(slug ?? 'telephone-study'), title: 'Telephone study', bpm, bars, subdiv, tuningCents, melody, duty,
      parts: [
        { id: 'clean', label: 'Written roots', style: 'dreamcore', pluck: 0 },
        { id: 'plain', label: 'Beat with plain replies', style: 'interleaved', leadFrom: 'clean', bass: mix.bass, rhythm: mix.rhythm },
        { id: 'drop', label: 'Bass and telephone', leadFrom: 'clean', ...mix },
      ],
    };
  }
  console.log(JSON.stringify(await ({ sounds, study, timeline, draft, build, lab, hook })[command](), null, 2));
}
