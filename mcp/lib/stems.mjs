// Remakes the drop of a song from its separated instruments (../stems.py), which also judges it.
import { spawn } from 'node:child_process';
import { access, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECTS_DIR } from './projects.mjs';
import { layout, remake, stamp } from './remake.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url)), DATA = path.join(ROOT, '.data'), VENV = path.join(DATA, 'demucs');
const PYTHON = path.join(VENV, 'bin/python'), SCRIPT = path.join(ROOT, 'mcp/stems.py');
const there = (file) => access(file).then(() => true, () => false);
const run = (command, args) => new Promise((done, fail) => {
  const p = spawn(command, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'] }), out = [];
  p.stdout.on('data', (b) => out.push(b)); p.once('error', fail);
  p.once('close', (code) => code ? fail(new Error(path.basename(args[0] ?? command) + ' stopped before it finished.')) : done(Buffer.concat(out).toString()));
});

/** The pinned packages need Python 3.13 or 3.14. A Mac's own python3 is older. */
export async function findPython(names = ['python3.14', 'python3.13', 'python3']) {
  for (const name of names) {
    const version = await run(name, ['-c', 'import sys; print(*sys.version_info[:2])']).catch(() => '');
    if (/^3 1[34]\b/.test(version)) return name;
  }
  throw new Error('song-setup needs Python 3.13 or 3.14. On a Mac run: brew install python@3.14');
}
export const hasStems = () => there(path.join(VENV, 'ready'));
/** Demucs and Basic Pitch in a private folder. About 1 GB, once. */
export async function installStems() {
  if (process.platform === 'darwin' && process.arch === 'x64') throw new Error('Splitting songs needs an Apple Silicon Mac and a native (arm64) Node. PyTorch has no Intel Mac version. Everything else works, and `song ID FILE` measures the whole mix instead.');
  await mkdir(DATA, { recursive: true });
  const pip = (...args) => run(PYTHON, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', ...args]);
  if (!await there(PYTHON)) await run(await findPython(), ['-m', 'venv', VENV]);
  await pip('--index-url', 'https://download.pytorch.org/whl/cpu', 'torch', 'torchaudio');
  await pip('-r', path.join(ROOT, 'mcp/stems-requirements.txt'));
  // Their own lists ask for TensorFlow and old audio readers that are not used here.
  await pip('--no-deps', 'demucs==4.1.0', 'basic-pitch==0.4.0', 'resampy==0.4.3');
  await run(PYTHON, ['-c', 'import librosa, onnxruntime, basic_pitch; from demucs.apply import apply_model; from demucs.pretrained import get_model']);
  await writeFile(path.join(VENV, 'ready'), '');
  return 'Ready. `song ID FILE` now splits the recording first.';
}

const WHY = {
  drums: 'the kick, clap or hats do not fall where the recording has them', bass: 'the bass line differs', other: 'the chords or their rhythm differ', vocals: 'the sung melody differs', mix: 'the whole mix is distorted or does not sound like the recording',
};
export async function stemSong(id, { source, title, replace, asBpm, bpm, at, bars }) {
  const dir = path.join(PROJECTS_DIR, id), file = path.join(dir, 'remake.json'), work = path.join(DATA, 'stems', id);
  let answer;
  if (source) {
    if (!replace && (await there(file) || await there(path.join(dir, 'project.json')))) throw new Error(`projects/${id} already exists. Leave out the recording to check it again, choose a new name, or add --replace to start it again.`);
    await mkdir(dir, { recursive: true });
    const fresh = path.join(DATA, `${id}.remake.json`);
    answer = await run(PYTHON, [SCRIPT, 'read', path.resolve(source), work, fresh, '--id', id, '--title', title ?? id, ...(asBpm ? ['--as-bpm', String(asBpm)] : []), ...(bpm ? ['--bpm', String(bpm)] : []), ...(at === undefined ? [] : ['--at', String(at)]), ...(bars ? ['--bars', String(bars)] : [])]);
    await copyFile(fresh, file);
  } else {
    if (!await hasStems() || !await there(path.join(work, 'drums.npy'))) throw new Error(`The separated instruments of ${id} are not on this computer. Run it with the recording and --replace.`);
    answer = await run(PYTHON, [SCRIPT, 'judge', work, file]);
  }
  const { heard, scores } = JSON.parse(answer.trim().split('\n').at(-1)), doc = JSON.parse(await readFile(file, 'utf8'));
  const stops = Object.entries(scores).filter(([, s]) => !s.ok).map(([k, s]) => `${k}: ${s.why ?? (Math.abs(s.level) > 2.5 ? `${Math.abs(s.level)} dB too ${s.level > 0 ? 'loud' : 'quiet'}` : WHY[k])}`);
  const out = { heard: { recordingBpm: Number(heard.heard.toFixed(2)), bpm: heard.bpm, dropAt: Number(heard.first.toFixed(2)), melodyFromBar: heard.at + 1 }, scores, edit: `projects/${id}/remake.json` };
  delete doc.passed; await writeFile(file, layout(doc));
  if (stops.length) return { status: 'STOPPED, nothing saved', stops, ...out };
  await remake(file, { save: 'replace' });
  const saved = JSON.parse(await readFile(path.join(dir, 'project.json'), 'utf8'));
  await writeFile(file, layout({ ...doc, passed: stamp(saved.parts) }));
  return { status: 'PASSED and saved', project: id, video: `node mcp/studio.mjs video ${id} --mode hook --phrase --passes 1`, ...out };
}
