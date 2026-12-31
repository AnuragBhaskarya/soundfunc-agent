// Paper videos: the song's own notes drive a 3D paper world, and its real
// formulas stay underneath. Chrome draws the world, ffmpeg writes the MP4.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createCanvas, loadImage, Path2D } from '@napi-rs/canvas';
import { Engine, build } from '../../engine.js';
import { studioLoop } from '../../mix.js';
import { programText } from '../../program.js';
import { channels, wavBytes } from '../../export.js';
import { THEMES, VW, VH } from '../../draw.js';
import { makePainter } from '../../video.js';
import { RATE, lockUnit } from '../../video-timing.js';
import { stamp } from './remake.mjs';
import { getProject, PROJECTS_DIR, STUDIO_ROOT } from './projects.mjs';

globalThis.Path2D ??= Path2D;
const FPS = 60;
export const PALETTES = {
  night: {
    groundA: '#fbf0dc', groundB: '#2b2358', gridA: '#dcc8a8', gridB: '#40367a',
    ribbonA: '#2f63f0', ribbonB: '#ffc230', edgeA: '#dfe8ff', edgeB: '#fff3cf',
    inkA: '#a98f69', inkB: '#8f83d6', noteA: '#ffffff', noteB: '#5a3300',
    heart: '#ff3048', blush: '#ff8c98', arch: ['#ff5a5f', '#ff9168', '#ffd7ae'], fanA: '#19b5a5', fanB: '#fff0d6',
    hat: ['#7ce0c3', '#ff9bc2', '#fff0d6'], ring: ['#6f5fd0', '#54469f', '#403580'],
    confetti: ['#ff5a5f', '#ffc230', '#19b5a5', '#fff0d6', '#ff9bc2', '#5f8bff'],
  },
};

/** Sorts a score's lanes into the jobs the paper world knows. */
export function castLanes(tracks) {
  const kind = (t) => /kick/i.test(t.instrument) ? 'kick' : /snare|clap|rim/i.test(t.instrument) ? 'snare' : /hat|shaker|ride/i.test(t.instrument) ? 'hat' : 'pitched';
  const notes = (t) => t.notes.map(([at, length, note, velocity = 100]) => ({ at, length, note, velocity }));
  const middle = (t) => { const s = t.notes.map((n) => n[2]).sort((a, b) => a - b); return s[s.length >> 1]; };
  const cast = { kick: [], snare: [], hat: [], bass: [] };
  for (const t of tracks) if (cast[kind(t)] && kind(t) !== 'pitched') cast[kind(t)].push(...notes(t));
  const pitched = tracks.filter((t) => kind(t) === 'pitched');
  for (const t of pitched.filter((t, i) => i && middle(t) < 45)) cast.bass.push(...notes(t));
  return { ...cast, lead: notes(pitched[0]) };
}

/** One background Chrome page, spoken to over a private pipe. */
async function openPage() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soundfunc-paper-'));
  const bin = process.env.CHROME ?? (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome-stable');
  const chrome = spawn(bin, ['--headless=new', '--remote-debugging-pipe', '--no-first-run', '--use-angle=gl', '--ignore-gpu-blocklist', '--user-data-dir=' + dir, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const waiting = new Map();
  let id = 0, rest = [];
  const stop = (error) => { for (const w of waiting.values()) w.fail(error); waiting.clear(); };
  chrome.on('error', (e) => stop(new Error('Paper videos need Google Chrome: ' + e.message)));
  chrome.on('exit', () => stop(new Error('Chrome closed early.')));
  chrome.stdio[3].on('error', () => {});
  chrome.stdio[4].on('data', (chunk) => {
    for (let cut; (cut = chunk.indexOf(0)) >= 0; chunk = chunk.subarray(cut + 1)) {
      const m = JSON.parse(Buffer.concat([...rest, chunk.subarray(0, cut)]));
      rest = [];
      const w = waiting.get(m.id);
      if (!w) continue;
      waiting.delete(m.id);
      m.error ? w.fail(new Error(m.error.message)) : w.done(m.result);
    }
    if (chunk.length) rest.push(chunk);
  });
  const send = (method, params = {}, sessionId) => new Promise((done, fail) => {
    waiting.set(++id, { done, fail });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  return {
    async run(expression) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    },
    async close() {
      chrome.removeAllListeners('exit');
      const gone = new Promise((r) => chrome.once('exit', r));
      chrome.kill();
      await gone;
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }).catch(() => {});
    },
  };
}

/** The torn sheet under the scene and the strip behind the title. */
function stationery(title) {
  const cv = createCanvas(VW, VH), g = cv.getContext('2d');
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const tear = (y, amp) => { const p = []; let v = 0; for (let x = -20; x <= VW + 20; x += 9) { v = v * .82 + (rnd() - .5) * amp; p.push([x, y + v + 5 * Math.sin(x / 170)]); } return p; };
  const sheet = (top, color, blur) => {
    g.save();
    g.shadowColor = 'rgba(30,14,40,.42)'; g.shadowBlur = blur; g.shadowOffsetY = -5;
    g.fillStyle = color;
    g.beginPath(); g.moveTo(-20, VH + 60); for (const [x, y] of top) g.lineTo(x, y); g.lineTo(VW + 20, VH + 60); g.fill();
    g.restore();
  };
  const edge = tear(1212, 7);
  sheet(edge, '#fffdf6', 34);
  sheet(edge.map(([x, y]) => [x, y + 9 + rnd() * 5]), '#fbf3e3', 0);
  if (title) {
    g.font = '700 47px "Liberation Sans", Arial, sans-serif';
    const w = g.measureText(title).width + 76, h = 92;
    g.save();
    g.translate(VW / 2, 176); g.rotate(-.012);
    g.shadowColor = 'rgba(30,14,40,.38)'; g.shadowBlur = 20; g.shadowOffsetY = 9;
    g.fillStyle = '#fffaf0';
    g.beginPath(); g.moveTo(-w / 2, -h / 2);
    g.lineTo(w / 2, -h / 2); for (let y = -h / 2, k = 0; y <= h / 2; y += h / 10, k++) g.lineTo(w / 2 + (k % 2 ? -7 : 0), y);
    g.lineTo(-w / 2, h / 2); for (let y = h / 2, k = 0; y >= -h / 2; y -= h / 10, k++) g.lineTo(-w / 2 + (k % 2 ? 7 : 0), y);
    g.fill();
    g.shadowColor = 'transparent';
    g.fillStyle = '#241a35'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(title, 0, 2);
    g.restore();
  }
  // A light fibre over both, only where there is paper.
  const px = g.getImageData(0, 0, VW, VH);
  for (let i = 0; i < px.data.length; i += 4) if (px.data[i + 3] === 255) { const n = (rnd() - .5) * 7; px.data[i] += n; px.data[i + 1] += n; px.data[i + 2] += n; }
  g.putImageData(px, 0, 0);
  return cv;
}

/** `stills` is a list of seconds to save as pictures instead of the video. */
export async function renderPaper({ project, solo: soloBars = 2, outPath, title = 'math functions you can hear', palette = 'night', samples = 24, stills }) {
  const doc = await getProject(project);
  // The same rule as every other video: a remade song is drawn only once it has passed.
  const remade = await fs.readFile(path.join(PROJECTS_DIR, project, 'remake.json'), 'utf8').then(JSON.parse).catch(() => null);
  if (remade && remade.passed !== stamp(doc.parts)) throw new Error(`${project} has not passed its check against the recording, so there is no video. Run: node mcp/studio.mjs song ${project}`);
  const perf = JSON.parse(await fs.readFile(path.join(PROJECTS_DIR, project, 'performance.json'), 'utf8'));
  const items = [doc.parts[0], doc.parts.at(-1)];
  const score = perf.parts.find((p) => p.id === items[1].id).score;
  const bars = score.bars, unit = lockUnit(items[1].unit), engine = new Engine();
  const [intro, drop] = await Promise.all(items.map(async (item) => {
    const src = programText(item.display, item.defs ?? []), b = await build(engine, null, src, { unit });
    return { cur: { ...b, src, bars, space: item.space, tone: item.tone, curve: engine.curve(b.h) }, loop: studioLoop(engine, b.h, unit, b.view, item.wave, bars, item.space, item.tone) };
  }));
  const loopLength = drop.loop.data.length, head = Math.round(loopLength * soloBars / bars), length = head + loopLength;
  const bpm = 60 * bars * 4 * RATE / loopLength;

  // Join the two takes. A few silent milliseconds of blend hide each cut.
  const join = (a, b) => {
    const all = new Float32Array(length), blend = 240;
    all.set(a.subarray(0, head)); all.set(b, head);
    for (let i = 0; i < blend; i++) {
      const k = i / blend;
      all[head - blend + i] = a[head - blend + i] * (1 - k) + b[loopLength - blend + i] * k;
      all[length - blend + i] = b[loopLength - blend + i] * (1 - k) + a[loopLength - blend + i] * k;
    }
    return all;
  };
  const [la, ra] = channels(intro.loop), [lb, rb] = channels(drop.loop);
  const left = join(la, lb), right = join(ra ?? la, rb ?? lb);

  const pal = { ...THEMES.light };
  const loop = { data: left, reel: { engine, scenes: [
    { ...intro, from: 0, start: 0, end: head, part: '' }, { ...drop, from: 0, start: head, end: length, part: '' }] } };
  const mk = (w, h) => createCanvas(w, h);
  const painter = makePainter(intro.cur, loop, { mk, pal, layerOpts: { pal, brandMark: '', part: '', formulaStyle: 'raw' }, vw: VW, vh: VH, shake: false, invert: false, engine, reel: loop.reel });
  const sheetCv = createCanvas(VW, VH), sheet = sheetCv.getContext('2d', { alpha: false });
  const cv = createCanvas(VW, VH), g = cv.getContext('2d', { alpha: false });
  const paper = stationery(title);

  const { build: bundle } = await import('esbuild');
  const code = (await bundle({ entryPoints: [path.join(STUDIO_ROOT, 'mcp/paper-scene.js')], bundle: true, minify: true, format: 'iife', write: false, target: 'es2022' })).outputFiles[0].text;
  const page = await openPage();
  try {
    await page.run(code);
    const song = { width: VW, height: VH, bpm, solo: soloBars * 4, total: (soloBars + bars) * 4, ...castLanes(score.tracks), colors: PALETTES[palette], samples };
    await page.run(`globalThis.world = PaperScene(${JSON.stringify(song)}); 1`);
    const draw = async (t) => {
      const url = await page.run(`world.frame(${t})`);
      const world = await loadImage(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
      painter.draw(sheet, t);
      g.globalCompositeOperation = 'source-over';
      g.drawImage(world, 0, 0);
      g.drawImage(paper, 0, 0);
      g.globalCompositeOperation = 'multiply'; // ink on the sheet
      g.drawImage(sheetCv, 0, 1229, VW, VH - 1229, 0, 1247, VW, VH - 1229);
      return cv;
    };
    if (stills) {
      const files = [];
      for (const t of stills) {
        const file = outPath.replace(/\.\w+$/, '') + '-' + t.toFixed(2) + '.jpg';
        await draw(t);
        await fs.writeFile(file, await cv.encode('jpeg', 90));
        files.push(file);
      }
      return { files, seconds: length / RATE };
    }
    const wav = outPath + '.wav', frames = Math.round(length * FPS / RATE);
    await fs.writeFile(wav, wavBytes(left, RATE, right));
    try {
      const ff = spawn('ffmpeg', ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${VW}x${VH}`, '-r', String(FPS), '-i', 'pipe:0', '-i', wav,
        '-vf', 'scale=out_color_matrix=bt709:out_range=tv', '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'medium', '-crf', '14', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
        '-c:a', 'aac', '-b:a', '256k', '-movie_timescale', String(RATE), '-video_track_timescale', String(RATE), '-movflags', '+faststart', outPath], { stdio: ['pipe', 'ignore', 'pipe'] });
      const errors = [];
      ff.stderr.on('data', (d) => errors.push(d));
      ff.stdin.on('error', () => {});
      const done = new Promise((r) => ff.on('close', r));
      for (let i = 0; i < frames; i++) {
        await draw(i / FPS);
        if (!ff.stdin.write(cv.data())) await Promise.race([new Promise((r) => ff.stdin.once('drain', r)), done]);
        if (ff.exitCode !== null) break;
        if (i % 60 === 0) process.stderr.write(`frame ${i} of ${frames}\n`);
      }
      ff.stdin.end();
      if (await done) throw new Error('ffmpeg: ' + Buffer.concat(errors).toString().slice(-400));
    } finally { await fs.rm(wav, { force: true }); }
    return { outPath, frames, seconds: length / RATE, bytes: (await fs.stat(outPath)).size };
  } finally { await page.close(); }
}
