import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, playNative } from '../performance.js';
import { channels, wavBytes } from '../export.js';
import { guardedBlock } from '../mp4-audio.js';
import { scoreSchema } from '../mcp/lib/daw.mjs';
import { performanceFor } from '../mcp/intelligence/performance.mjs';
import { programText } from '../program.js';

test('shared gate schedules preserve separate stereo voices, automation and formula playback', async () => {
  const tracks = [-1, 1].map((sign, i) => ({
    id: 'voice-' + i, instrument: 'reed', pan: sign * .65, room: .33,
    partials: [[1, 1], [2.01, .31, .4]], automation: [[0,.2],[1.8,1]],
    notes: [[0, 1.6, 64 + sign * .11, 110, 0, -.17], [2, 1.6, 67 + sign * .11, 110, 0, -.17]],
  }));
  const score = scoreSchema.parse({ bpm: 120, bars: 1, tracks, linear: true });
  const { part, report } = await compare(score);
  assert.equal(report.gateErrors, 0);
  assert.equal(programText(part.display, part.defs).match(/t-piecewise/g).length, 1);
  const loop = playNative(score);
  const [left, right] = channels(loop);
  assert.ok(loop.side.some(x => Math.abs(x) > .05));
  assert.ok(left.every((x,i) => Math.abs((x+right[i])/2 - loop.data[i]) < 1e-6));
  const energy = x => x.reduce((a,v) => a+v*v,0);
  assert.ok(energy(left.slice(48000)) > 2 * energy(left.slice(0,48000)));
  part.tone.rack[0].pan *= -1;
  await assert.rejects(compare(score,part), /Translation failed/);
});

test('a rebound kick keeps the last tenth of a beat alive and releases before quick doubles', async () => {
  const part = {
    bars: 1, subdiv: '8th', melody: ['E4','=', 'R','R'], rack: { kick: { rebound: 1, gate: .98 } },
    bass: { cycle: 8, hits: [0,2,2.5,3,4,6], roots:['E1'] },
  };
  const score = performanceFor(part,120);
  const { lanes, report } = await compare(score);
  assert.equal(report.gateErrors, 0);
  const kick = lanes[1];
  assert.ok(kick[23000] > 0);
  assert.equal(kick[23999], 0);
  assert.ok(kick[24000] > 0 && kick[30000] > 0);
  assert.equal(kick[29999], 0);
  const loop = playNative({ ...score, tracks:[score.tracks[1]] });
  assert.ok(loop.data.slice(21600,23000).some(x => Math.abs(x) > .08));
  assert.ok(Math.max(...loop.shake) > .8);
  assert.equal(loop.side, undefined);
});

test('WAV and guarded video blocks retain both channels across the loop seam', () => {
  const left = Float32Array.of(.25, .5), right = Float32Array.of(-.25, -.5);
  const wav = new DataView(wavBytes(left,48000,right).buffer);
  assert.equal(wav.getInt16(44,true), -wav.getInt16(46,true));
  assert.deepEqual([...guardedBlock(left,1,3,0,4,right)], [.5,.25,.5,-.5,-.25,-.5]);
});
