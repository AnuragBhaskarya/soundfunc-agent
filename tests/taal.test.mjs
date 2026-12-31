import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timing, timingBonus } from '../mcp/intelligence/taal.mjs';
import { createDaw } from '../mcp/lib/daw.mjs';
import { parseBrief } from '../mcp/intelligence/brief.mjs';

const old = [0, 1.5, 2, 2.75, 4.5, 5.5, 6, 6.5, 8, 9.5, 10, 10.75, 12, 13.5, 14, 15];
const bars = Array.from({ length: 4 }, () => [0, 1.5, 2, 3]);
const target = bars.flatMap((row, i) => row.map((t) => t + i * 4));
test('Taal measures the exposed edit and recognizes syncopated call and response', () => {
  assert.deepEqual(timing(old, 4), { downbeat: 0.75, repeat: 0.75 });
  assert.deepEqual(timing(target, 4), { downbeat: 1, repeat: 1 });
  assert.deepEqual(timing([0.5, 2.5, 5, 7, 8.5, 10.5, 13, 15], 4), { downbeat: 0, repeat: 1 });
  assert.equal(timing([0, 1, 2], 4).repeat, null);
});
test('pulse weighting respects explicit rhythms and accompanied sections', () => {
  const p = { bars: 2, subdiv: '8th', melody: ['E4', 'R', 'R', 'G4', 'F#4', 'R', 'E4', 'R'] };
  const bonus = (b) => timingBonus([p], b);
  assert.equal(parseBrief('dark hardtekk, steady taal').pulse, 'steady');
  assert.ok(bonus({ pulse: 'steady' }) > bonus({}));
  for (const b of [{ pulse: 'free' }, { motif: 'E4' }, { mood: 'syncopated' }]) assert.equal(bonus(b), 0);
  assert.equal(timingBonus([{ ...p, bass: {} }], {}), 0);
});
test('timing forks move doubles together and preserve expression, kick and source', async () => {
  const daw = createDaw();
  const voice = (id, ms) => ({
    id,
    instrument: 'reed',
    notes: old.map((t, i) => [t, 0.4, 60 + (i % 4), 90, ms, -0.1]),
  });
  const { take, score } = await daw({
    from: {
      bpm: 112,
      bars: 4,
      tracks: [
        voice('lead', 0),
        voice('double', 6),
        { id: 'kick', instrument: 'kick', notes: [[0, 0.9, 30, 127]] },
      ],
    },
    inspect: true,
  });
  const taal = { track: 'lead', doubles: ['double'], bars };
  const result = await daw({ from: { take }, taal, inspect: true, verify: true });
  assert.equal(result.report.gateErrors, 0);
  assert.equal(result.taal.downbeat, 1);
  for (const i of [0, 1]) {
    const notes = result.score.tracks[i].notes;
    assert.deepEqual(
      notes.map((n) => n[0]),
      target,
    );
    assert.deepEqual(
      notes.map((n) => n.slice(2)),
      score.tracks[i].notes.map((n) => n.slice(2)),
    );
  }
  assert.deepEqual(result.score.tracks[2], score.tracks[2]);
  assert.deepEqual((await daw({ from: { take }, inspect: true })).score, score);
  for (const bad of [
    { bars: bars.slice(1) },
    { bars: [[1, 1, 2, 3], ...bars.slice(1)] },
    { doubles: ['kick'] },
    { track: 'missing' },
  ])
    await assert.rejects(daw({ from: { take }, taal: { ...taal, ...bad } }));
});

test('a plain note count in the brief limits the pitches', () => {
  assert.equal(parseBrief('dark hardtekk, three notes, heavy bounce').maxNotes, 3);
  assert.equal(parseBrief('phonk with 4 notes').maxNotes, 4);
  assert.equal(parseBrief('phonk, 3 notes max').maxNotes, 3);
  assert.equal(parseBrief('phonk with 808 notes').maxNotes, undefined);
  assert.equal(parseBrief('phonk, four notes per bar').maxNotes, undefined);
});
