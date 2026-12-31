#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runAudioWorker } from './lib/analysis.mjs';
import { musicTools } from './lib/music-tools.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { composeRoll, rollSchema, toneSchema as additive } from './lib/roll.mjs';
import { rackToneSchema } from './lib/daw.mjs';
import { experimentSchema, runLab } from './lib/lab.mjs';
import { replyVoice, percussionVoice, leadVoice, rhythmSchema, spaceSchema } from './lib/sounds.mjs';
import { arrangeHook, hookSchema } from './lib/hook.mjs';
import { glideSchema, waveform, styles, bassPattern, accompaniment } from './lib/recipe.mjs';

import { assertSlug, STUDIO_ROOT, listProjects, getProject, saveProject, deleteProject } from './lib/projects.mjs';
import { composeFormula } from './lib/composer.mjs';
import { inspectFormula, renderMedia } from './lib/renderer.mjs';

const toneSchema = z.union([additive, rackToneSchema]);

function ok(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

const server = new McpServer({
  name: 'soundfunc',
  version: '1.0.0',
});

server.tool(
  'sf_list_projects',
  'Lists all drop-in music projects under sound-factory/projects/ along with their parts and metadata.',
  {},
  async () => ok({ root: STUDIO_ROOT, projects: await listProjects() })
);

server.tool(
  'sf_get_project',
  'Reads the full project.json manifest (formulas, parts, BPM, metadata) for a given project id.',
  { id: z.string().describe('Project directory slug, e.g. "glass-transit"') },
  async ({ id }) => ok(await getProject(id))
);

server.tool(
  'sf_save_project',
  'Creates or updates a drop-in song project in projects/<id>/project.json and refreshes projects/index.json so the web app reflects it immediately.',
  {
    id: z.string().describe('Project slug (lowercase letters, digits, "-" or "_")'),
    title: z.string().optional().describe('Human-readable project title, e.g. "Glass Transit"'),
    artist: z.string().optional(),
    bpm: z.number().optional(),
    key: z.string().optional(),
    source: z.string().optional().describe('Source audio URL, MIDI path, or notes'),
    parts: z.array(z.object({
      id: z.string().optional(),
      label: z.string(),
      unit: z.number().positive(),
      tone: toneSchema.optional(), space: spaceSchema.optional(), wave: waveform.optional(),
      display: z.string(),
      defs: z.array(z.tuple([z.string(), z.string()])).default([]),
    })).optional().describe('Full parts list (or omit if updating one single part below)'),
    part: z.object({
      id: z.string(),
      label: z.string(),
      unit: z.number().positive(),
      tone: toneSchema.optional(), space: spaceSchema.optional(), wave: waveform.optional(),
      display: z.string(),
      defs: z.array(z.tuple([z.string(), z.string()])).default([]),
    }).optional().describe('Upsert a single part inside an existing project cleanly'),
    replace: z.boolean().optional().default(false),
  },
  async args=>{
    const parts=args.parts??(args.part?[args.part]:[]);
    if(!parts.length||args.part&&args.parts)throw Error('Use one formula part or a parts array. Use sf_produce for takes.');
    if(new Set(parts.map((p,i)=>p.id??'part-'+(i+1))).size!==parts.length)throw Error('Use unique part IDs');
    for(const name of ['recipe','performance']){
      const file=path.join(STUDIO_ROOT,'projects',assertSlug(args.id),name+'.json');
      if(await fs.stat(file).catch(e=>{if(e.code!=='ENOENT')throw e}))throw Error('Use sf_produce for recipe edits or sf_daw for performances.');
    }
    if(args.parts||args.replace){
      const existing=await getProject(args.id).catch(e=>{if(e.code!=='ENOENT')throw e});
      if(existing?.parts.some(p=>!parts.some(q=>q.id===p.id)))throw Error('Preserve existing parts or upsert just the edited part.');
    }
    for(const part of parts){
      if(part.unit>60)throw Error('Check formula time scale before saving.');
      const {audioStats}=await inspectFormula({...part,steps:2});
      if(!(audioStats.peak>0&&Number.isFinite(audioStats.rms)))throw Error('Silent or nonfinite formula. Check gates and register.');
    }
    return ok(await saveProject(args));
  }
);

server.tool(
  'sf_delete_project',
  'Deletes an entire project folder or a single part from a project and updates projects/index.json.',
  {
    id: z.string(),
    partId: z.string().optional(),
  },
  async ({ id, partId }) => ok(await deleteProject(id, partId || null))
);

server.tool(
  'sf_lab',
  'Compare JSON instruments against a fixed control. Listen to audition.file before repeating with decision {id, trial, reason} to register a new instrument.',
  { experiment: experimentSchema },
  async ({ experiment }) => ok(await runLab(experiment))
);

musicTools(server);

server.tool(
  'sf_hook',
  'Turn a written hook into a four-bar recipe with pure, Signal, heavy 808 and hardtekk mixes. Check evidence.signal for masked attacks before building.',
  { brief: hookSchema },
  async ({ brief }) => ok(arrangeHook(brief))
);

server.tool(
  'sf_compose',
  'Deterministically compiles note arrays and bass patterns into safe, verified soundfunc math formulas without manual decimal packing.',
  {
    roll: rollSchema.optional().describe('Use instead of melody for 16th polyphony. Each event is [start, duration, MIDI, bend?, span?, delay?]. Pass returned tone into inspection and rendering.'),
    melody: z.array(z.union([z.string(), z.number(), z.null()])).optional().describe('Ordered note steps, e.g. ["B4","A4","G#4","C#5",...,"REST"] or ["HOLD"]'),
    style: styles.optional().default('rage_heavy_808'),
    bpm: z.number().optional().default(138),
    bars: z.number().optional().describe('2 for tight single-pass parts (30/BPM), 4 for full phrases (60/BPM)'),
    subdiv: z.enum(['8th', '16th']).optional().default('8th'),
    tuningCents: z.number().min(-100).max(100).optional().describe('Global tuning for lead and bass in cents relative to A440'),
    snares: z.array(z.number()).optional().describe('Optional percussion hits in eighths over the full pass. Half steps allowed.'),
    duty: z.number().optional().describe('Step sustain ratio 0..1 (defaults ~0.84-0.88)'),
    pluck: z.number().optional().describe('Semitone transient pluck height (defaults 2.2 for 8ths, 1.4 for 16ths)'),
    ...accompaniment, bass: bassPattern.optional(),
    reply: replyVoice.optional(), percussion: percussionVoice.optional(),
    lead: leadVoice.optional(), glide: glideSchema.optional(), rhythm: rhythmSchema.optional(), space: spaceSchema.optional(),
    noteMode: z.enum(['auto', 'midi', 'semi']).optional().default('auto'),
  },
  async (args) => ok(await (args.roll ? composeRoll(args) : composeFormula(args)))
);

server.tool(
  'sf_inspect',
  'Compiles any soundfunc formula (or decodes a copied [SF-PIN] reference), verifies pitch range and autoView framing, computes RMS/shake stats, and prints step-by-step decoded notes.',
  {
    pin: z.string().optional().describe('Copied [SF-PIN] string from the studio oscilloscope to resolve exact project/lane/note targets'),
    code: z.string().optional().describe('Full multi-line formula text starting with y = ...'),
    display: z.string().optional(),
    defs: z.array(z.tuple([z.string(), z.string()])).optional(),
    bpm: z.number().optional(),
    unit: z.number().optional(),
    tone: toneSchema.optional(), space: spaceSchema.optional(), wave: waveform.optional().default('raw'),
    bars: z.number().int().min(1).max(4).optional().default(4),
    tuningCents: z.number().min(-100).max(100).optional(),
    phase: z.number().min(0).lt(1).optional().describe('Step probe fraction, use 0.5 for arc peaks'),
    steps: z.number().int().min(1).max(128).optional().default(32),
  },
  async (args) => ok(await inspectFormula(args))
);

server.tool(
  'sf_render',
  'Renders WAV, MP3, OGG, or full headless 1080x1920 60fps MP4 (with soundfunc dark/light theme, formula highlights, bass-drop shake, and flip/flash invert) directly to disk.',
  {
    outPath: z.string().describe('Destination file path (.wav, .mp3, .ogg, or .mp4)'),
    code: z.string().optional(),
    display: z.string().optional(),
    defs: z.array(z.tuple([z.string(), z.string()])).optional(),
    bpm: z.number().optional(),
    unit: z.number().optional(),
    tone: toneSchema.optional(), space: spaceSchema.optional(), wave: waveform.optional().default('raw'),
    bars: z.number().int().min(1).max(4).optional().default(4),
    caption: z.string().max(32).optional(),
    brandMark: z.string().trim().min(1).max(28).optional().describe('Optional username on the video axis.'),
    theme: z.enum(['dark', 'light']).optional().default('dark'),
    formulaStyle: z.enum(['beautified', 'raw']).optional().default('raw'),
    shake: z.boolean().optional().default(true),
    invertOnDrop: z.enum(['flip', 'flash', 'off']).optional().default('flip'),
    passes: z.number().int().min(1).max(8).optional().default(1),
    format: z.enum(['wav', 'mp3', 'ogg', 'mp4']).optional().default('mp4'),
  },
  async (args) => ok(await renderMedia(args))
);

server.tool(
  'sf_analyze_audio',
  'Use timeline for timestamped bass events, quiet gaps, drop candidates and note evidence (60 s max), study to find loud regions and low-frequency peaks, scan_audio to rank tempo grids and scan bars, extract tuned lead and bass candidates with review flags, compare sections, or parse MIDI. Supply bpm for extraction.',
  {
    mode: z.enum(['study', 'timeline', 'scan_audio', 'extract_slice', 'diff_sections', 'parse_midi']),
    source: z.string().optional().describe('Local file path or YouTube/audio URL'),
    midi_path: z.string().optional(),
    bpm: z.number().min(30).max(260).optional(),
    t0: z.number().nonnegative().optional(),
    max_sec: z.number().positive().optional(),
    start_sec: z.number().nonnegative().optional(),
    bars: z.number().int().min(1).max(4).optional(),
    subdiv: z.enum(['8th', '16th']).optional().default('8th'),
    tuning_cents: z.number().min(-100).max(100).optional(),
    f_lo: z.number().optional(),
    f_hi: z.number().optional(),
    prefer_side: z.boolean().optional(),
    section_a_sec: z.number().optional(),
    section_b_sec: z.number().optional(),
    start_bar: z.number().optional(),
  },
  async (args) => ok(await runAudioWorker(args))
);

server.tool(
  'sf_score_accuracy',
  'Synthesizes a formula through soundfunc Engine and computes octave-aware lead agreement, cents error and chroma similarity against a reference audio slice.',
  {
    ref_source: z.string().describe('Reference audio path or URL'),
    ref_start_sec: z.number().describe('Start timestamp (sec) of target phrase in reference audio'),
    code: z.string().optional(),
    display: z.string().optional(),
    defs: z.array(z.tuple([z.string(), z.string()])).optional(),
    bpm: z.number().min(30).max(260).describe('BPM of reference phrase'),
    bars: z.number().int().min(1).max(4).optional().default(2),
    subdiv: z.enum(['8th', '16th']).optional().default('8th'),
    tone: toneSchema.optional(), space: spaceSchema.optional(), wave: waveform.optional().default('raw'),
    tuning_cents: z.number().min(-100).max(100).optional(),
    f_lo: z.number().optional().default(195),
    f_hi: z.number().optional().default(1800),
  },
  async (args) => {
    const tmpWav = path.join(os.tmpdir(), `sf_score_${Date.now()}.wav`);
    const unit = (args.bars * 4 * 60) / (16 * args.bpm);
    try {
      await renderMedia({
        code: args.code,
        display: args.display,
        defs: args.defs,
        unit,
        tone: args.tone, wave: args.wave, space: args.space, bars: args.bars,
        format: 'wav',
        outPath: tmpWav,
      });
      const score = await runAudioWorker({
        mode: 'score_accuracy',
        ref_source: args.ref_source,
        ref_start_sec: args.ref_start_sec,
        candidate_wav: tmpWav,
        bpm: args.bpm,
        bars: args.bars,
        subdiv: args.subdiv,
        tuning_cents: args.tuning_cents,
        f_lo: args.f_lo,
        f_hi: args.f_hi,
      });
      return ok(score);
    } finally {
      await fs.rm(tmpWav, { force: true }).catch(() => {});
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
