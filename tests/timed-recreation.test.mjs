import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTimed, verifySection } from '../mcp/intelligence/recreate.mjs';
import { produce } from '../mcp/lib/produce.mjs';
import { Engine, build, freqOf } from '../engine.js';
import { programText } from '../program.js';
import { studioLoop } from '../mix.js';
import { wavBytes } from '../export.js';

// A loud low voice, a quieter sustained lead and a split that is off the bar grid.
async function clip(t) {
  const folder = await mkdtemp(path.join(tmpdir(), 'sf-timed-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const source = path.join(folder, 'excerpt.wav');
  const wave = Float32Array.from({ length: 48000 * 5 }, (_, i) => {
    const sec = i / 48000;
    const tone = (f) => Math.sin(2 * Math.PI * f * sec);
    if (sec < 1.6) return 0.45 * tone(Math.floor(sec / 0.08) % 2 ? 880 : 932.33);
    if (sec < 2.2) return (sec - 1.6) % 0.2 < 0.11 ? 0.78 * tone(47) : 0;
    return 0.72 * tone(37) + 0.1 * tone(185) + 0.12 * tone(sec < 3.6 ? 660 : 587.33);
  });
  await writeFile(source, wavBytes(wave));
  return { id: 'timed-test', source };
}

test('intro ends after three pickups, sub and melody both remain audible through the drop', async (t) => {
  const opts = await clip(t);
  const r = await createTimed({ ...opts, parts: 2, drop_hint_sec: 1.6 });
  const [a, b] = r.project.parts;
  assert.equal(r.summary.pickups, 3);
  assert.equal(r.summary.parts[0].periodSec, 0.08);
  assert.ok(Math.abs(a.unit * 16 - 2.2) < 0.03);
  assert.ok(Math.abs((a.unit + b.unit) * 16 - 5) < 0.00001);
  const e = new Engine(),
    built = await build(e, null, programText(b.display, b.defs), { unit: b.unit });
  try {
    const lanes = e.evalLayers(built.h, Float64Array.of(-4, 4));
    const pitches = Array.from(lanes, (l) => Array.from(l, (v) => freqOf(v) * 0.5));
    assert.ok(Math.abs(pitches[0][0] - 660) < 5);
    assert.ok(Math.abs(pitches[0][1] - 587.33) < 5);
    assert.ok(pitches.some(([hz]) => Math.abs(hz - 37) < 2));
    // Check the actual additive mix. A silent lead or a 5th bass harmonic
    // masquerading as the lead must not pass this regression.
    const loop = studioLoop(e, built.h, b.unit, built.view, b.wave, 4, null, b.tone);
    const energy = (f) => {
      let x = 0,
        y = 0;
      for (let i = 24000; i < 33600; i++) {
        x += loop.data[i] * Math.sin((2 * Math.PI * f * i) / 48000);
        y += loop.data[i] * Math.cos((2 * Math.PI * f * i) / 48000);
      }
      return Math.hypot(x, y);
    };
    assert.ok(energy(660) > energy(37) * 0.06);
  } finally {
    e.release(built.h);
  }
  await assert.rejects(
    verifySection(b, {
      start: 0,
      end: b.unit * 16,
      anchors: [0.2, 0.4, 0.6, 0.8].map((t) => [t, 400]),
      bass: [],
    }),
    /pitches/,
  );
});

test('explicit seconds, end coverage and count take priority over the pulse', async (t) => {
  const opts = await clip(t);
  const { summary } = await createTimed({
    ...opts,
    start_sec: 0.25,
    seconds: 3.5,
    parts: 2,
    cuts_sec: [1.45],
    bpm: 96,
  });
  assert.deepEqual(
    summary.parts.map((p) => p.window),
    [
      [0.25, 1.7],
      [1.7, 3.75],
    ],
  );
  await assert.rejects(createTimed({ ...opts, parts: 5 }), /cuts/);
  await assert.rejects(createTimed({ ...opts, parts: 2, cuts_sec: [1, 2] }), /cut/);
  await assert.rejects(createTimed({ ...opts, parts: 2, seconds: 1.5 }), /sustained drop/);
});

test('a claimed recreation without a reference comparison cannot be saved by giving a reason', async () => {
  await assert.rejects(
    produce({
      id: 'unverified-claim',
      title: 'Claim',
      bpm: 150,
      melody: 'D4 E4',
      evidence: { mode: 'recreation', reason: 'exact' },
    }),
    /Unverified recreation/,
  );
});

test('requested completion borrows only the missing ending from the measured repeat', async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'sf-repeat-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const source = path.join(folder, 'cut.wav');
  const wave = Float32Array.from({ length: 48000 * 3.5 }, (_, i) => {
    const step = Math.floor(i / 12000) % 8;
    const hz = [440, 330, 880, 220, 1320, 660, 550, 990][step];
    return 0.45 * Math.sin((2 * Math.PI * hz * i) / 48000);
  });
  await writeFile(source, wavBytes(wave));
  const opts = { source, id: 'cut-example' };
  const exact = await createTimed(opts);
  assert.equal(exact.project.parts[0].unit * 16, 3.5);
  const { summary, project } = await createTimed({ ...opts, complete_loop: true });
  assert.equal(summary.parts[0].repeatSec, 2);
  assert.equal(project.parts[0].unit * 16, 4);
  const part = project.parts[0],
    e = new Engine();
  const b = await build(e, null, programText(part.display, part.defs), { unit: part.unit });
  try {
    const ys = e.eval(b.h, new Float64Array([-1.5, 6.5]));
    assert.ok(Math.abs(freqOf(ys[0]) * 0.5 - 550) < 4);
    assert.equal(ys[0], ys[1]);
  } finally {
    e.release(b.h);
  }
});
