import test from 'node:test';
import assert from 'node:assert/strict';
import { Muxer, ArrayBufferTarget } from '../vendor/mp4-muxer/mp4-muxer.mjs';
import { RATE, micros, videoClock, recordedClock } from '../video-timing.js';
import { recordedTracks } from '../mp4-samples.js';
import { audioPackets, guardedBlock, guard, locatePulse, opusSamples } from '../mp4-audio.js';
import { xAt } from '../draw.js';
import { SR } from '../engine.js';

test('video uses the same sample at each repeat, including non-integral frame lengths', () => {
  assert.equal(RATE, SR);
  for (const fps of [30, 60]) for (const bpm of [30, 129, 137.37, 173, 240, 260]) {
    const length = Math.round(960 * RATE / bpm);
    const clock = videoClock(length, 4, fps);
    const frames = clock.frames / 4;
    for (let i = 0; i <= clock.frames; i++) {
      if (i % frames === 0) {
        assert.equal(clock.sample(i), i / frames * length);
        assert.equal(xAt(clock.time(i), length / RATE), -8);
      }
      if (i < clock.frames) assert.ok(clock.sample(i + 1) > clock.sample(i));
      if (i >= frames) assert.equal(clock.sample(i) - clock.sample(i - frames), length);
    }
  }
});

test('circular guards leave both channels unchanged, even across block and pass boundaries', () => {
  const one = Float32Array.of(.7, .002, -.19, -.28, .03);
  const prefix = 2 * guard, total = one.length * 500;
  const signal = new Float32Array(prefix * 2 + total);
  for (let s = 0; s < signal.length; s += 4171) {
    const size = Math.min(4171, signal.length - s);
    const block = guardedBlock(one, s, size, prefix, total);
    assert.deepEqual(block.subarray(0, size), block.subarray(size));
    signal.set(block.subarray(0, size), s);
  }
  assert.equal(locatePulse(signal.subarray(0, prefix)), guard);
  assert.equal(locatePulse(signal.subarray(prefix + total)), guard);
  for (let i = 0; i < total; i++) assert.equal(signal[prefix + i], one[i % one.length]);
  assert.throws(() => locatePulse(new Float32Array(800)));
});

test('MP4 edit removes Opus priming once, and the last variable frame ends exactly on the WAV', async () => {
  const samples = 266358; // 173 bpm
  const clock = videoClock(samples, 1, 60);
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width: 720, height: 1280, timescale: RATE },
    audio: { codec: 'opus', sampleRate: RATE, numberOfChannels: 2 },
    fastStart: 'in-memory',
  });
  const audio = audioPackets('opus');
  const header = new Uint8Array(19);
  new DataView(header.buffer).setUint16(10, 312, true);
  assert.equal(opusSamples(Uint8Array.of(252)), 960);
  assert.equal(opusSamples(Uint8Array.of(255, 3)), 2880);
  for (let i = 0; i < 300; i++) audio.push(Uint8Array.of(252, 255, 254),
    i ? undefined : { decoderConfig: { description: header } });
  for (let i = 0; i < clock.frames; i++) {
    const tick = micros(clock.sample(i));
    muxer.addVideoChunkRaw(Uint8Array.of(1), i ? 'delta' : 'key', tick,
      micros(clock.sample(i+1)) - tick, i ? undefined : { decoderConfig: { description: Uint8Array.of(1) } });
  }
  const priming = await audio.finish(muxer, samples);
  muxer.finalize({ samples, priming });
  const bytes = Buffer.from(muxer.target.buffer);
  const { audio: sound, video } = recordedTracks(bytes);
  assert.equal(video.ticks, samples);
  assert.equal(video.scale, RATE);
  assert.equal(video.samples.length, clock.frames);
  assert.equal(sound.ticks, 278 * 960);
  assert.equal(bytes.readUInt32BE(bytes.indexOf('mvhd') + 16), RATE);
  assert.equal(bytes.readUInt32BE(bytes.indexOf('mvhd') + 20), samples);
  assert.equal(bytes.readUInt32BE(bytes.indexOf('elst') + 12), samples);
  assert.equal(bytes.readUInt32BE(bytes.indexOf('elst') + 16), 312);
  assert.equal(bytes.readUInt16BE(bytes.indexOf('dOps') + 6), 0);
  assert.throws(() => recordedTracks(bytes.subarray(0, bytes.length - 5)));
});

test('a shortened audio capture is rejected before delivery', async () => {
  const audio = audioPackets('opus');
  audio.push(Uint8Array.of(252));
  await assert.rejects(audio.finish({}, 961), /Incomplete/);
});

test('iPhone recorder clock preserves opening pictures and rejects a frozen tail', () => {
  const n = 357209;
  const frames = Array.from({ length: 160 }, (_, i) => ({ time: i * n / 160 / RATE }));
  const draws = Array.from({ length: 212 }, (_, i) => Math.round(i * n / 212));
  const ticks = recordedClock(frames, draws, n);
  assert.equal(ticks[0], 0);
  assert.equal(ticks[7], Math.round(7 * n / 160));
  assert.ok(n - ticks.at(-2) < 2400);
  assert.throws(() => recordedClock(frames.slice(0, -9), draws, n));
  const extra = [{time:0}, ...draws.map(t => ({time: (t + 16384) / RATE}))];
  assert.deepEqual(recordedClock(extra, draws, n), [0, Math.floor(draws[1]/2), ...draws.slice(1), n]);
});

test('explicit AAC timing includes the QuickTime roll groups and one edit', () => {
  const muxer = new Muxer({ target:new ArrayBufferTarget(), fastStart:'in-memory',
    audio:{codec:'aac',numberOfChannels:2,sampleRate:RATE} });
  for(let i=0;i<5;i++) muxer.addAudioChunkRaw(Uint8Array.of(1),'key',micros(i*1024),micros(1024));
  muxer.finalize({samples:3000,priming:2112});
  const data = Buffer.from(muxer.target.buffer);
  assert.equal(data.readUInt32BE(data.indexOf('elst')+16),2112);
  assert.equal(data.readInt16BE(data.indexOf('sgpd')+20),-1);
  assert.equal(data.readUInt32BE(data.indexOf('sbgp')+16),5);
});
