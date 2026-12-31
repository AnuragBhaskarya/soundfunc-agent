import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage, Path2D, GlobalFonts } from '@napi-rs/canvas';
if (typeof globalThis.Path2D === 'undefined') globalThis.Path2D = Path2D;

import { embeddedRack } from '../../embedded-rack.js';
import { carrier } from '../../rack.js';
import { studioLoop, bassGates } from '../../mix.js';
import { programText } from '../../program.js';
import { Engine, DEFAULT_SYNTH, build, freqOf, ymaxOf, yminOf, audible, F_MIN, F_MAX } from '../../engine.js';
import { channels, wavBytes, repeat } from '../../export.js';
import { VW, VH, FPS, THEMES } from '../../draw.js';
import { makePainter } from '../../video.js';
import { HOOKS, buildReel, songPart } from '../../reel.js';
import { stamp } from './remake.mjs';
import { videoClock, lockUnit, RATE } from '../../video-timing.js';
import { validUsername } from '../../video-spec.js';
import { getProject, PROJECTS_DIR } from './projects.mjs';
import { buildGraphIndex, parseAiPin, resolvePinTargets } from '../../graph-inspector.js';

const NOTE_LABELS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
function hzToNoteName(f, tuningCents) {
  if (!Number.isFinite(f) || f <= 0) return 'REST';
  const m = Math.round(69 + 12 * Math.log2(f / 440) - tuningCents / 100);
  return `${NOTE_LABELS[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}

export function resolveProgramSource({ code, display, defs }) {
  if (code && typeof code === 'string') return code;
  if (display && typeof display === 'string') return programText(display, defs || []);
  throw new Error('Provide either "code" string or "display" (+ optional "defs") formula.');
}

/**
 * Compiles, evaluates, and inspects any soundfunc formula cleanly in Node.
 */
export async function inspectFormula({ code, display, defs, bpm, unit, wave = DEFAULT_SYNTH.wave, space, tone, steps = 32, bars = 4, tuningCents = 0, phase = .25, pin }) {
  const parsedPin = pin ? parseAiPin(pin) : null;
  if (pin && !parsedPin) throw new Error('Could not parse [SF-PIN] reference.');

  let perfPart = null;
  const targetRef = parsedPin?.projectId
    ? { projectId: parsedPin.projectId, partId: parsedPin.partId }
    : parsedPin?.presetId?.includes('/')
      ? { projectId: parsedPin.presetId.split('/')[0], partId: parsedPin.presetId.split('/')[1] }
      : null;

  if (targetRef && !code && !display) {
    const proj = await getProject(targetRef.projectId);
    const pt = (targetRef.partId ? proj.parts?.find((p) => p.id === targetRef.partId) : proj.parts?.[0]) || proj.parts?.[0];
    if (!pt) throw new Error(`Part "${targetRef.partId || ''}" not found in project "${targetRef.projectId}".`);
    display = pt.display;
    defs = pt.defs;
    unit ??= pt.unit;
    bpm ??= proj.bpm;
    wave = pt.wave ?? wave;
    space ??= pt.space;
    tone ??= pt.tone;
    bars = tone?.bars ?? bars;
  }

  if (targetRef) {
    const perfPath = path.join(PROJECTS_DIR, targetRef.projectId, 'performance.json');
    const doc = await fs.readFile(perfPath, 'utf8').then(JSON.parse).catch(() => null);
    if (doc?.parts) {
      const pid = targetRef.partId || doc.parts[0]?.id;
      const hit = doc.parts.find((p) => p.id === pid);
      if (hit?.score) perfPart = { projectId: targetRef.projectId, partId: pid, score: hit.score };
    } else if (doc?.tracks) {
      perfPart = { projectId: targetRef.projectId, partId: targetRef.partId || 'main', score: doc };
    }
  }

  const src = resolveProgramSource({ code, display, defs });
  const score = embeddedRack(src);
  if (score) {
    bpm ??= score.bpm;
    bars = score.bars;
    if (wave === DEFAULT_SYNTH.wave) tone ??= score.tone;
  }
  bars = tone?.bars ?? bars;
  const eng = new Engine();
  const unitOpt = unit ? { unit } : bpm ? { unit: 15 * bars / bpm } : {};
  const b = await build(eng, null, src, unitOpt);
  try {
    const curve = eng.curve(b.h);
    const loop = studioLoop(eng, b.h, b.unit, b.view, wave, bars, space, tone);
    const ymax = ymaxOf(b.view);
    const ymin = yminOf(b.view);

    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < loop.data.length; i++) {
      const a = Math.abs(loop.data[i]);
      if (a > peak) peak = a;
      sumSq += loop.data[i] * loop.data[i];
    }
    const rms = Math.sqrt(sumSq / Math.max(1, loop.data.length));
    let maxShake = 0;
    for (let i = 0; i < loop.shake.length; i++) if (loop.shake[i] > maxShake) maxShake = loop.shake[i];

    const nLayers = 1 + curve.extraYs.length;
    const rackBass = tone?.rack?.flatMap(({instrument}, i) => {
      if (carrier(instrument) !== 2) return [];
      const lane = i ? curve.extraYs[i - 1] : curve.ys;
      return bassGates({extraYs:[lane]}, ymax,b.view[2]);
    });
    const bassAttacks = (rackBass ? [...new Set(rackBass)].sort((a,b) => a-b) : bassGates(curve, ymax))
      .map(i => Number(((curve.xs[i] + 8) * bars / 2).toFixed(4)));
    let clippedCount = 0;
    let belowFminCount = 0;
    for (let i = 0; i < curve.xs.length; i++) {
      const vals = [curve.ys[i], ...curve.extraYs.map((e) => e[i])];
      for (const v of vals) {
        if (!Number.isFinite(v)) continue;
        if (v > ymax || freqOf(v) > F_MAX) clippedCount++;
        else if (freqOf(v) < F_MIN) belowFminCount++;
      }
    }

    const index = buildGraphIndex({ ...b, src, bars, tone, curve }, perfPart, 15 * bars / b.unit);
    const pinResolution = parsedPin ? resolvePinTargets(index, parsedPin) : null;

    const tracer = eng.prepareTrace(b.h, ymax, b.display, b.defs);
    const stepLog = [];
    const xsStep = 16 / steps;
    for (let s = 0; s < steps; s++) {
      const x = -8 + (s + phase) * xsStep;
      const tr = tracer(x);
      const layerVals = eng.evalLayers(b.h, new Float64Array([x]));
      const pitches = layerVals.map((arr, idx) => {
        const yv = arr[0];
        if (!Number.isFinite(yv)) return null;
        const ch = tone?.rack?.[idx];
        const info = index?.lanes?.[idx];
        const f = freqOf(yv) / (ch?.directHz ? 1 : carrier(ch?.instrument));
        return {
          layer: info?.varName ?? (idx === 0 ? 'y' : `y${idx + 1}`),
          ...(info?.id && { id: info.id }),
          ...(ch?.instrument && { instrument: ch.instrument }),
          note: hzToNoteName(f, tuningCents),
          hz: Number(f.toFixed(1)),
          audible: audible(yv, ymax, b.view[2]),
        };
      }).filter(Boolean);
      stepLog.push({ step: s, x: Number(x.toFixed(3)), audible: tr.audible, active: pitches });
    }

    return {
      unit: b.unit,
      bpm: Number((15 * bars / b.unit).toFixed(2)),
      passDurationSec: Number((16 * b.unit).toFixed(3)),
      samples: loop.data.length,
      layers: nLayers,
      ...(index?.lanes?.some((l) => l.id || l.instrument) && {
        lanes: index.lanes.map((l) => ({ layer: l.varName, ...(l.id && { id: l.id }), ...(l.instrument && { instrument: l.instrument }) })),
      }),
      ...(pinResolution && { pinResolution }),
      bassAttacks,
      view: { ymin: Number(ymin.toFixed(3)), ymax: Number(ymax.toFixed(3)) },
      audioStats: { rms: Number(rms.toFixed(4)), peak: Number(peak.toFixed(4)), maxShake: Number(maxShake.toFixed(3)) },
      warnings: { clippedSamples: clippedCount, sub50HzSamples: belowFminCount },
      stepReadback: stepLog,
    };
  } finally {
    eng.release(b.h);
  }
}

function runFfmpeg(args, stdinChunks = null) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { stdio: [stdinChunks ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    const errs = [];
    proc.stderr.on('data', (d) => errs.push(d));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(errs).toString('utf8').slice(-400)}`));
    });
    if (stdinChunks && proc.stdin) {
      stdinChunks(proc.stdin).catch((e) => {
        proc.kill();
        reject(e);
      });
    }
  });
}

// Draw stretches of one video in parallel, then join them without encoding again.
async function renderSplit(options, jobs) {
  const { outPath } = options;
  await fs.mkdir(path.dirname(path.resolve(outPath)), { recursive: true });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soundfunc-video-'));
  const file = (name) => path.join(dir, name);
  const workers = [];
  const run = (i) => new Promise((done, fail) => {
    const worker = new Worker(new URL('./render-worker.mjs', import.meta.url), {
      workerData: { ...options, outPath: file(i + '.mp4'), range: [i, jobs], ...(i === 0 && { wavPath: file('audio.wav') }) } });
    workers.push(worker);
    worker.once('message', done);
    worker.once('error', fail);
    worker.once('exit', (code) => fail(new Error('A render job stopped with code ' + code)));
  });
  try {
    const [first] = await Promise.all(Array.from({ length: jobs }, (_, i) => run(i)));
    await fs.writeFile(file('list.txt'), Array.from({ length: jobs }, (_, i) => `file '${i}.mp4'\n`).join(''));
    await runFfmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', file('list.txt'), '-i', file('audio.wav'),
      '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-movie_timescale', String(RATE),
      '-video_track_timescale', String(RATE), '-movflags', '+faststart', outPath]);
    return { ...first, outPath, bytes: (await fs.stat(outPath)).size, jobs };
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/**
 * Renders soundfunc WAV/MP3/OGG or headless 1080x1920 60fps MP4 directly on disk.
 */
// Everything a bad cut or level would show, without drawing a frame.
export function audioReport(left, right, scenes = []) {
  const db = (v) => Number((20 * Math.log10(v + 1e-9)).toFixed(1));
  const hop = 480, gaps = [];
  let peak = 0, since = null;
  for (let at = 0; at <= left.length; at += hop) {
    let top = 0;
    for (let i = at; i < Math.min(left.length, at + hop); i++) top = Math.max(top, Math.abs(left[i]), Math.abs(right[i]));
    peak = Math.max(peak, top);
    const quiet = at + hop <= left.length && top < 0.0056;
    if (quiet) since ??= at;
    else if (since !== null) { if (at - since >= 0.12 * 48000) gaps.push([since / 48000, (at - since) / 48000].map((v) => Number(v.toFixed(2)))); since = null; }
  }
  const rows = scenes.map((s) => {
    let sum = 0;
    for (let i = s.start; i < s.end; i++) sum += (left[i] ** 2 + right[i] ** 2) / 2;
    // A rest on the cut belongs to the scene it opens, not to the one that just ended.
    const inside = gaps.filter(([t]) => t * 48000 >= s.start - hop && t * 48000 < s.end - hop);
    return { at: Number((s.start / 48000).toFixed(2)), label: s.part?.box ?? s.part?.label ?? (typeof s.part === 'string' ? s.part : ''), ...(s.drop && { drop: true }), db: db(Math.sqrt(sum / Math.max(1, s.end - s.start))),
      ...(inside.length && { longestGap: Math.max(...inside.map((g) => g[1])), ...(inside.some(([t]) => t * 48000 < s.start + hop) && { opensOnRest: true }) }) };
  });
  return { peakDb: db(peak), longestGap: Math.max(0, ...gaps.map((g) => g[1])), scenes: rows };
}

// Faults a viewer would notice. Any of them stops the drawing.
export function videoReport(report, silence = 0) {
  const { scenes, peakDb } = report, first = scenes.findIndex((s) => s.label), problems = [];
  if (peakDb > -0.1) problems.push('The sound clips.');
  if (scenes[0]?.opensOnRest) problems.push('The video opens on silence.');
  if (!silence) for (const s of scenes.slice(0, Math.max(0, first))) if (s.longestGap) problems.push(`The hook at ${s.at}s has a ${s.longestGap}s gap.`);
  const drop = scenes.find((s) => s.drop);
  return { ...(problems.length && { problems }), ...(drop && { dropAt: drop.at }), ...report };
}

// The CLI version of meme.js. ffmpeg reads clips, so the format is irrelevant.
async function loadMeme(file) {
  if (/\.(png|jpe?g|webp|avif)$/i.test(file)) return { frames: [await loadImage(file)], fps: 1, seconds: 1.2 };
  const decode = (args) => new Promise((done, fail) => {
    const chunks = [], ff = spawn('ffmpeg', ['-v', 'error', '-t', '3', '-i', file, ...args, 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    ff.stdout.on('data', (c) => chunks.push(c));
    ff.on('error', fail);
    ff.on('close', () => done(Buffer.concat(chunks)));
  });
  const [video, audio] = await Promise.all([
    decode(['-vf', 'fps=15,scale=540:-2', '-f', 'image2pipe', '-c:v', 'png']),
    decode(['-vn', '-ac', '1', '-ar', '48000', '-f', 'f32le']),
  ]);
  const mark = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), starts = [];
  for (let i = video.indexOf(mark); i >= 0; i = video.indexOf(mark, i + 8)) starts.push(i);
  if (!starts.length) throw new Error('Could not read the meme ' + file);
  const frames = await Promise.all(starts.map((s, i) => loadImage(video.subarray(s, starts[i + 1]))));
  const data = new Float32Array(audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.length - audio.length % 4));
  return { frames, fps: 15, seconds: frames.length / 15, ...(data.length && { sound: { data } }) };
}

async function renderLoop({ src, unit, bars, wave, space, tone, muted }) {
  const engine = new Engine();
  const b = await build(engine, null, src, { unit });
  return studioLoop(engine, b.h, b.unit, b.view, wave, bars, space, tone, muted);
}

/** `line` is built in, `black-hole:4` is a part of the Hooks project played over four beats. */
async function pickHooks(ids) {
  const saved = ids.every((id) => HOOKS.some((h) => h.id === id)) ? [] : (await getProject('hooks')).parts;
  return ids.map((id) => {
    if (HOOKS.some((h) => h.id === id)) return id;
    const [name, beats = 0] = id.split(':'), part = saved.find((p) => p.id === name) ?? HOOKS.find((h) => h.id === name);
    if (!part) throw new Error('Unknown hook ' + name + '. Use ' + [...HOOKS, ...saved].map((h) => h.id).join(', '));
    if (part.tone) throw new Error(name + ' needs its own instruments and cannot open a song.');
    if (!(Number(beats) >= 0)) throw new Error('Give a hook a number of beats, such as ' + name + ':4');
    return { ...part, src: part.src ?? programText(part.display, part.defs ?? []), beats: Number(beats) };
  });
}

/** Renders a saved song as a hook or stems video. `part` limits it to some parts, in that order. */
export async function renderProjectVideo({ project, part, jobs, ...options }) {
  if (!options.range && !options.check) {
    // Each job draws its own stretch of frames. They only pay off on long videos.
    const plan = await renderProjectVideo({ project, part, ...options, check: true });
    if (plan.problems) throw new Error('Not drawn. ' + plan.problems.join(' '));
    const spare = Math.floor((os.freemem() - 7e8) / 6e8);
    jobs ??= Math.max(1, Math.min(3, os.availableParallelism() - 1, spare, Math.floor(plan.frames / 300)));
    if (jobs > 1) return renderSplit({ project, part, ...options }, jobs);
  }
  // A remade song is only drawn while it is the one that passed.
  const remade = await fs.readFile(path.join(PROJECTS_DIR, project, 'remake.json'), 'utf8').then(JSON.parse).catch(() => null);
  const doc = await getProject(project).catch((error) => { if (!remade) throw error; });
  if (remade && (!doc || !remade.passed || remade.passed !== stamp(doc.parts))) throw new Error(`${project} has not passed its check against the recording, so there is no video. Run: node mcp/studio.mjs song ${project}`);
  const items = part ? part.split(',').map((id) => {
    const item = doc.parts.find((p) => p.id === id);
    if (!item) throw new Error('No part ' + id + ' in ' + project);
    return item;
  }) : doc.parts;
  const perf = await fs.readFile(path.join(PROJECTS_DIR, project, 'performance.json'), 'utf8').then(JSON.parse).catch(() => null);
  const songs = items.map((item) => ({
    ...item, tracks: (perf?.parts?.find((p) => p.id === item.id)?.score ?? (perf?.tracks ? perf : null))?.tracks,
    bars: item.tone?.bars ?? Math.max(1, Math.round((item.unit * 16 * doc.bpm) / 240)),
  }));
  const [item] = songs;
  if (options.mode === 'loop' && songs.length > 1) throw new Error('Choose one part for a plain loop.');
  return renderMedia({
    display: item.display, defs: item.defs, unit: item.unit, wave: item.wave, space: item.space, tone: item.tone,
    bars: item.bars, parts: options.mode === 'loop' ? undefined : await Promise.all(songs.map(songPart)), format: 'mp4', theme: 'light', invertOnDrop: 'off', ...options,
  });
}

export async function renderMedia({
  code,
  display,
  defs,
  bpm,
  unit,
  wave = DEFAULT_SYNTH.wave, space, tone,
  caption,
  theme = 'dark',
  formulaStyle = 'raw',
  shake = true,
  invertOnDrop = 'flip',
  bars = 4,
  passes = 1,
  format = 'wav',
  outPath,
  brandMark = '',
  mode = 'loop', parts, repeats, hooks, tease, teaseBars, flow, phrase, silence, stemBars, names, tracks, meme, headline, range, wavPath, check,
}) {
  if (format === 'mp4' && brandMark !== '' && !validUsername(brandMark)) throw new Error('Invalid video username.');
  if (!outPath) throw new Error('outPath is required.');
  await fs.mkdir(path.dirname(path.resolve(outPath)), { recursive: true });

  const src = resolveProgramSource({ code, display, defs });
  const score = embeddedRack(src);
  if (score) {
    bpm ??= score.bpm;
    bars = score.bars;
    if (wave === DEFAULT_SYNTH.wave) tone ??= score.tone;
  }
  bars = tone?.bars ?? bars;
  const eng = new Engine();
  const b = await build(eng, null, src, unit ? { unit } : bpm ? { unit: 15 * bars / bpm } : {});
  try {
    // Editors snap clips to whole frames. Audio-only files keep the exact tempo.
    const bpmLabel = caption ?? `${Math.round(1500 * bars / b.unit) / 100} BPM`;
    if (format.toLowerCase() === 'mp4') b.unit = lockUnit(b.unit);
    const cur = { ...b, src, bars, tone, curve: eng.curve(b.h) };
    const loop = mode === 'loop' ? studioLoop(eng, cur.h, cur.unit, cur.view, wave, bars, space, tone)
      : await buildReel({
        mode, cur, wave, space, tone, passes, parts, repeats, hooks: hooks && await pickHooks(hooks), tease, teaseBars, flow, phrase, silence, stemBars, names, tracks, meme: meme && await loadMeme(meme), render: renderLoop,
        bpmLabel,
      });
    if (loop.reel) passes = 1;
    const [left, right] = channels(loop);
    const repData = repeat(left, passes);
    const wav = wavBytes(repData, 48000, loop.side ? repeat(right, passes) : repData);
    const fmt = format.toLowerCase();

    if (check) {
      const { frames } = videoClock(loop.data.length, passes, FPS);
      return { frames, seconds: Number((repData.length / 48000).toFixed(2)), ...videoReport(audioReport(repData, loop.side ? repeat(right, passes) : repData, loop.reel?.scenes), silence) };
    }
    if (wavPath) await fs.writeFile(wavPath, wav);

    if (fmt === 'wav') {
      await fs.writeFile(outPath, wav);
      return { format: 'wav', outPath, bytes: wav.length, seconds: Number((repData.length / 48000).toFixed(3)) };
    }

    const tmpWav = `${outPath}.tmp.${Date.now()}.wav`;
    if (!range) await fs.writeFile(tmpWav, wav);
    try {
      if (fmt === 'mp3' || fmt === 'ogg') {
        const codecArgs = fmt === 'mp3' ? ['-c:a', 'libmp3lame', '-b:a', '192k'] : ['-c:a', 'libvorbis', '-q:a', '5'];
        await runFfmpeg(['-y', '-i', tmpWav, ...codecArgs, outPath]);
        const stat = await fs.stat(outPath);
        return { format: fmt, outPath, bytes: stat.size, seconds: Number((repData.length / 48000).toFixed(3)) };
      }

      if (fmt === 'mp4') {
        const seconds = repData.length / 48000;
        const clock = videoClock(loop.data.length, passes, FPS);
        const totalFrames = clock.frames;
        const palLight = THEMES.light;
        const palDark = THEMES.dark;
        const pal = theme === 'light' ? palLight : palDark;

        if (formulaStyle === 'beautified' && !GlobalFonts.has('STIX Two Math')) {
          GlobalFonts.registerFromPath(fileURLToPath(new URL('../../vendor/stix/STIXTwoMath.woff2', import.meta.url)));
        }
        const makeCv = (w, h) => createCanvas(w, h);
        const layerOpts = { pal, brandMark, part: caption ?? bpmLabel, formulaStyle, ...(headline !== undefined && { hook: headline ? [headline] : [] }) };
        const painter = makePainter(cur, loop, {
          mk: makeCv, pal, layerOpts, vw: VW, vh: VH, shake, invert: invertOnDrop !== 'off' && invertOnDrop, engine: eng, reel: loop.reel,
        });

        const cv = createCanvas(VW, VH);
        const g = cv.getContext('2d', { alpha: false });

        const ffArgs = [
          '-y',
          '-f', 'rawvideo',
          '-pix_fmt', 'rgba',
          '-s', `${VW}x${VH}`,
          '-r', (totalFrames * RATE) + '/' + repData.length,
          '-i', 'pipe:0',
          ...(range ? ['-an'] : ['-i', tmpWav]),
          '-c:v', 'libx264',
          '-profile:v', 'high',
          '-level:v', '4.2',
          '-preset', 'medium',
          '-crf', '11',
          '-pix_fmt', 'yuv420p',
          '-colorspace', 'bt709',
          '-color_primaries', 'bt709',
          '-color_trc', 'bt709',
          ...(range ? ['-threads', '2'] : ['-c:a', 'aac', '-b:a', '256k']),
          '-movie_timescale', String(RATE),
          '-video_track_timescale', String(RATE),
          '-movflags', '+faststart',
          outPath,
        ];
        const [job, jobs] = range ?? [0, 1];
        const from = Math.round(totalFrames * job / jobs), to = Math.round(totalFrames * (job + 1) / jobs);

        await runFfmpeg(ffArgs, async (stdin) => {
          for (let fr = from; fr < to; fr++) {
            const t = clock.time(fr);
            painter.draw(g, t);
            const buf = cv.data();
            if (!stdin.write(buf)) {
              await new Promise((res) => stdin.once('drain', res));
            }
          }
          stdin.end();
        });

        const stat = await fs.stat(outPath);
        return {
          format: 'mp4',
          outPath,
          bytes: stat.size,
          frames: totalFrames,
          brandMark,
          seconds: Number(seconds.toFixed(3)),
          theme,
          formulaStyle,
          invertOnDrop,
          shake,
        };
      }

      throw new Error(`Unsupported render format "${format}". Use wav, mp3, ogg, or mp4.`);
    } finally {
      await fs.rm(tmpWav, { force: true }).catch(() => {});
    }
  } finally {
    eng.release(b.h);
  }
}
