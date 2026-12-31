// A song is read from its separated instruments. Without Demucs installed only the sounds are tested.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { playGroup, playNative } from '../performance.js';
import { expand, parseNotes } from '../mcp/lib/remake.mjs';
import { findPython, hasStems } from '../mcp/lib/stems.mjs';

// Two bars with a clear beat, a stabbed chord, a sliding bass and a sung line.
const doc = {
  bpm: 126, bars: 2, tracks: {
    lead: { kit: 'glide', notes: '1-4:72 4-7:70 8-11:68 12-15:63 22-25:65 25-29:67' },
    chords: { kit: 'stab', notes: '0-2.5:61 6-7.9:61 8-12:58 16-18.5:61 24-28:58', chords: { 61: [61, 65, 68, 72], 58: [58, 60, 63, 67] } },
    bass: { kit: 'bass', notes: '0-5:34 6-8:35 8-12:36 16-22:27 23-28:29', scoop: 0 },
    kick: { kit: 'kick', hits: '0:0 4:0 8:0 12:0 16:0 20:0 24:0 28:0' },
    snare: { kit: 'snare', hits: '4:0 12:0 20:0 28:0' },
    hat: { kit: 'openhat', hits: '2:0 10:0 18:0 26:0' },
  }, parts: [{ label: 'Drop', use: ['lead', 'chords', 'bass', 'kick', 'snare', 'hat'] }],
};
const [{ score }] = expand(doc);
const rms = (d, from, to) => Math.sqrt(d.subarray(from, to).reduce((s, v) => s + v * v, 0) / (to - from));

test('a stab is bright and the unheard kick pushes it down', () => {
  assert.ok(score.tracks.find((t) => t.id === 'chords').partialsByNote[61].length > 40);
  const held = expand({ ...doc, tracks: { ...doc.tracks, chords: { ...doc.tracks.chords, notes: '0-31.9:61' } } })[0].score;
  const alone = playGroup(held, ['chords']), step = alone.length / 32;
  assert.ok(rms(alone, 4.1 * step, 4.6 * step) < .7 * rms(alone, 6.5 * step, 7.5 * step));
  // An open hat still rings after an eighth of a second.
  const hat = playGroup(score, ['hat']);
  assert.ok(rms(hat, 2 * step + 5000, 2 * step + 6500) > .1 * rms(hat, 2 * step, 2 * step + 1500));
});

test('the notes of every instrument are read back from its own stem', { skip: !await hasStems() && 'run song-setup first' }, () => {
  const work = path.join(tmpdir(), 'soundfunc-stems-test'); mkdirSync(work, { recursive: true });
  const groups = { drums: ['kick', 'snare', 'hat'], bass: ['bass'], other: ['chords'], vocals: ['lead'] };
  // Four quiet seconds, then the drop eight times.
  for (const [name, ids] of Object.entries(groups)) {
    const loop = playGroup(score, ids), all = new Float32Array(4 * 48000 + loop.length * 16);
    for (let i = 0; i < 16; i++) all.set(loop, 4 * 48000 + i * loop.length);
    writeFileSync(path.join(work, name + '.f32'), Buffer.from(all.buffer));
  }
  const py = '.data/demucs/bin/python';
  execFileSync(py, ['-c', `import sys, numpy as np, librosa
for k in ('drums', 'bass', 'other', 'vocals'):
    np.save(f'{sys.argv[1]}/{k}.npy', librosa.resample(np.fromfile(f'{sys.argv[1]}/{k}.f32', np.float32), orig_sr=48000, target_sr=44100))`, work]);
  const { heard, doc: got } = JSON.parse(execFileSync(py, ['mcp/stems.py', 'read', 'none', work, 'none', '--bars', '4', '--notes-only'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString());
  assert.equal(heard.bpm, 126); assert.ok(Math.abs(heard.first - 4) < .03, 'drop at ' + heard.first); assert.ok(Math.abs(heard.shift) < .15);
  const t = got.tracks, steps = (hits) => hits.split(' ').map((h) => Math.round(Number(h.split(':')[0])));
  assert.deepEqual(steps(t.kick.hits), [0, 4, 8, 12, 16, 20, 24, 28]);
  assert.deepEqual(steps(t.snare.hits), [4, 12, 20, 28]);
  assert.deepEqual(steps(t.hat.hits), [2, 10, 18, 26]);
  const at = (text, step) => parseNotes(text).find(([a, l]) => a * 4 <= step && (a + l) * 4 > step)?.[2];
  for (const [step, q] of [[2, 34], [7, 35], [10, 36], [18, 27], [26, 29]]) assert.equal(at(t.bass.notes, step), q, 'bass at ' + step);
  for (const [step, q] of [[2.5, 72], [5.5, 70], [9.5, 68], [13.5, 63], [23.5, 65], [27, 67]]) assert.equal(at(t.lead.notes, step), q, 'voice at ' + step);
  for (const [step, want] of [[1, [61, 65, 68, 72]], [10, [58, 60, 63, 67]], [26, [58, 60, 63, 67]]]) assert.deepEqual(t.chords.chords[at(t.chords.notes, step)], want, 'chord at ' + step);
});

test('the soft ceiling leaves a quiet mix alone and never clips a loud one', () => {
  const quiet = { ...score, linear: 'knee', tracks: score.tracks.map((t) => ({ ...t, gainDb: t.gainDb - 14 })) }, plain = { ...quiet, linear: true };
  const a = playNative(quiet), b = playNative(plain);
  assert.ok(b.data.every((v) => Math.abs(v) < .65)); assert.ok(a.data.every((v, i) => Math.abs(v - b.data[i]) < .06 * Math.abs(v) + 1e-6));
  const loud = playNative({ ...score, linear: 'knee', tracks: score.tracks.map((t) => ({ ...t, gainDb: Math.min(3, t.gainDb + 9) })) });
  assert.ok(loud.data.every((v, i) => Math.abs(v) + Math.abs(loud.side?.[i] ?? 0) <= .9801));
});

test('song-setup only accepts a Python that its packages support', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'sf-python-'));
  const fake = async (name, version) => { const file = path.join(dir, name); await writeFile(file, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 }); return file; };
  const old = await fake('old', '3 9'), good = await fake('good', '3 13');
  assert.equal(await findPython([path.join(dir, 'missing'), old, good]), good);
  await assert.rejects(findPython([old]), /brew install python@3\.14/);
  await rm(dir, { recursive: true, force: true });
});

test('a hit that wraps to the start is put first', { skip: !await hasStems() && 'run song-setup first' }, () => {
  const out = execFileSync('.data/demucs/bin/python', ['-c', "import sys, json; sys.path.insert(0, 'mcp'); import stems; print(json.dumps(stems.in_order([[0, -5], [2.5, -4], [25, -6], [0, -3]])))"]).toString();
  assert.deepEqual(JSON.parse(out), [[0, -3], [2.5, -4], [25, -6]]);
});
