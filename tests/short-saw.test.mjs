import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDaw } from '../mcp/lib/daw.mjs';

test('short saw follows the supplied groove, leaves ghost kicks alone and preserves source', async () => {
  const daw = createDaw();
  const from = {
    bpm: 120,
    bars: 1,
    tracks: [
      {
        id: 'pocket',
        instrument: 'kick',
        notes: [
          [0, 0.32, 33, 126],
          [0.75, 0.21, 33, 83, 9],
          [1.5, 0.32, 33, 111],
          [2.5, 0.32, 33, 119],
        ],
      },
    ],
  };
  const { take } = await daw({ from });
  const shortSaw = { kick: 'pocket', roots: [26] };
  const result = await daw({ from: { take }, shortSaw, inspect: true, verify: true });
  assert.deepEqual(result.score.tracks[1].notes, [
    [0.08, 0.56, 26, 127],
    [1.54, 0.28, 38, 100],
    [2.56, 0.46, 26, 119],
  ]);
  assert.equal(result.report.gateErrors, 0);
  assert.equal((await daw({ from: { take } })).tracks.length, 1);
  await assert.rejects(daw({ from: { take: result.take }, shortSaw }), /unused/);
  await assert.rejects(daw({ from, shortSaw: { ...shortSaw, roots: [26, 25] } }), /per bar/);
});

test('short saw respects offsets and cuts tails before fast hits', async () => {
  const daw = createDaw();
  const from = {
    bpm: 180,
    bars: 1,
    tracks: [
      {
        id: 'k',
        instrument: 'kick',
        notes: [
          [0, 0.12, 36, 120, 10],
          [0.5, 0.12, 36, 120],
          [0.625, 0.12, 36, 80],
        ],
      },
    ],
  };
  const { score } = await daw({ from, shortSaw: { kick: 'k', roots: [26] }, inspect: true });
  const notes = score.tracks[1].notes;
  assert.equal(notes.length, 1);
  assert.ok(notes[0][0] > 0.03 && notes[0][0] + notes[0][1] < 0.5);
});
