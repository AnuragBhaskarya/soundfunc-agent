import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { playNative } from '../performance.js';
import { audioReport } from '../mcp/lib/renderer.mjs';
import { draft, expand, layout, listen, measure, parseHits, parseNotes, remake } from '../mcp/lib/remake.mjs';

const run = promisify(execFile);
const LEAD = '0-2:79 2-3.25:79-5 3.25-6:74 8-10:86 10-11.25:86-2 11.25-14:84 16-19:82 20-22:84 22-23.25:84+3 23.25-28:87';
const song = {
  id: 'remake-test', title: 'Remake Test', bpm: 100, bars: 2,
  tracks: {
    lead: { kit: 'glide', notes: LEAD, gainDb: -16 },
    bass: { kit: 'bass', notes: '0-6:31 8-14:34 16-22:29 24-30:36' },
    kick: { kit: 'kick', hits: '0:0 8:0 16:0 24:-2' },
    snare: { kit: 'snare', hits: '4:0 12:-1 20:0 28:-1' },
    hat: { kit: 'hat', hits: '2:0 6:-3 10:0 14:-3 18:0 22:-3 26:0 30:-3' },
    strings: { kit: 'chords', notes: '0.1-15:67 16-31:67', chords: { 67: [67, 70, 74] } },
  },
  parts: [{ label: 'Beat', use: ['bass', 'kick', 'snare', 'hat', 'strings'] }, { label: 'Theme', use: ['lead', 'bass', 'kick', 'snare', 'hat', 'strings'] }],
};

test('Written notes, slides and hits become score events', () => {
  assert.deepEqual(parseNotes('0-2:43 4-6:74+17@110'), [[0, 0.5, 43, 116], [1, 0.5, 74, 110, 0, 17]]);
  const hits = parseHits('0:0 1:-6 40:0', { pitch: 31, length: 1.45 }, 32);
  assert.equal(hits.length, 2);
  assert.ok(hits[0][1] * 4 < 1 && hits[1][3] < hits[0][3], 'hits do not overlap and keep their accents');
  assert.throws(() => parseNotes('0-2'), /Cannot read the note/);
});

test('A chord stays on one lane and a kit sound can be changed per part', () => {
  const [, theme] = expand({ ...song, parts: [song.parts[0], { ...song.parts[1], set: { bass: { cutoff: 400 } } }] });
  assert.equal(theme.score.tracks.length, 6);
  assert.equal(theme.score.tracks.find((t) => t.id === 'bass').cutoff, 400);
  assert.equal(theme.score.tracks.find((t) => t.id === 'strings').partialsByNote[67].length, 6);
  assert.throws(() => expand({ ...song, parts: [{ label: 'x', use: ['nope'] }] }), /unknown track nope/);
  assert.throws(() => expand({ ...song, parts: [{ label: 'Loud', use: ['bass'], set: { bass: { gainDb: 9 } } }] }), /Loud, track bass gainDb/);
  assert.equal(expand({ ...song, parts: [{ label: 'x', use: ['bass'], set: { bass: { notes: '0-4:40' } } }] })[0].score.tracks[0].notes.length, 1);
});

test('The fit recovers levels that were set wrong', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'remake-')), file = path.join(dir, 'song.json');
  try {
    const code = (x) => x.map((v) => Math.max(0, Math.min(35, Math.round((10 * Math.log10(v + 1e-9) + 75) / 2))).toString(36)).join('');
    const refs = expand(song).map((p) => code(measure(playNative(p.score).data, 32)));
    const wrong = structuredClone(song); wrong.parts.forEach((p, i) => { p.ref = refs[i]; }); wrong.tracks.strings.gainDb = -16; wrong.tracks.lead.gainDb = -30;
    await writeFile(file, layout(wrong));
    const before = await remake(file), after = await remake(file, { fit: true }), saved = JSON.parse(await readFile(file, 'utf8'));
    assert.ok(after.parts[1].balance > before.parts[1].balance && after.parts[1].balance > 0.97, JSON.stringify(after.parts[1]));
    assert.ok(Math.abs(saved.tracks.lead.gainDb + 16) < 2.5 && Math.abs(saved.tracks.strings.gainDb + 34) < 4);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Listening finds the tempo, the sections and a sliding lead under a beat', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'listen-')), wav = path.join(dir, 'song.wav');
  try {
    const parts = expand(song).map((p) => playNative(p.score)), order = [0, 0, 0, 1, 1, 1, 0, 1], blocks = order.map((i) => { const { data, side } = parts[i], n = data.length, o = new Float32Array(n * 2); for (let k = 0; k < n; k++) { o[2 * k] = data[k] - (side?.[k] ?? 0); o[2 * k + 1] = data[k] + (side?.[k] ?? 0); } return Buffer.from(o.buffer); });
    await writeFile(wav + '.f32', Buffer.concat(blocks));
    await run('ffmpeg', ['-v', 'error', '-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', wav + '.f32', wav]);
    const { map, song: heard } = await listen(wav);
    assert.ok(Math.abs(map.bpm - 100) < 0.05, 'tempo ' + map.bpm);
    assert.equal(map.exactLoop, true);
    const names = map.order.split(' '), theme = names.at(-1);
    assert.equal(new Set(names).size, 2, map.order);
    assert.notEqual(theme, heard.bed);
    assert.equal(heard.parts[heard.bed].lead, undefined);
    const doc = draft(heard, { id: 'x' }), notes = parseNotes(doc.tracks['lead_' + theme.toLowerCase()].notes), pitches = new Set(notes.map((n) => n[2]));
    for (const p of [79, 74, 86, 84, 82, 87]) assert.ok(pitches.has(p), 'heard ' + p + ' in ' + [...pitches]);
    assert.ok(notes.some((n) => n[5] <= -4), 'the slide survives');
    assert.ok(expand(doc).every((p) => p.score.tracks.length <= 8));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('An intro without the beat is measured by itself and borrows no drums', () => {
  const ref = '0'.repeat(128), doc = draft({ bpm: 96.953, bars: 2, order: 'A B', bed: 'B', parts: { A: { alone: true, chords: '0-8:67,70', bass: '0-8:31', ref }, B: { bass: '0-8:31 20-21:56', low: '0:0 31.95:-3', snare: '4:0', ref } } }, { id: 'x' });
  assert.equal(doc.bpm, 97);
  assert.deepEqual(doc.parts[0].use, ['chords_a', 'bass_a']);
  assert.deepEqual(doc.parts[1].use, ['bass', 'kick', 'snare']);
  assert.ok(!doc.tracks.bass.notes.includes(':56'), 'a drum tone is not a bass note');
});

test('The audio check names a scene that opens on silence', () => {
  const n = 48000 * 4, a = new Float32Array(n); for (let i = 48000; i < n; i++) a[i] = Math.sin(i / 20) * 0.3;
  const report = audioReport(a, a, [{ start: 0, end: n / 2, part: { label: 'LEAD' } }, { start: n / 2, end: n, part: { label: 'BASS' } }]);
  assert.ok(report.scenes[0].opensOnRest > 0.9 && !report.scenes[1].opensOnRest, JSON.stringify(report));
});
