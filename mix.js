// The browser, WAV inspector and MP4 renderer all use this same loop processing.
import { partialMix } from './partials.js';
import { graphPitches, mixRack } from './rack.js';
import { SR, WAVEFORMS, audible, ymaxOf } from './engine.js';

export const STUDIO_WAVES = [
  ...WAVEFORMS,
  { id: 'tekk', label: 'Hardtekk · Punch' },
  { id: 'steel', label: 'Metal · Grind' },
  { id: 'pulse', label: 'Hardtekk · Pulse' },
  { id: 'undertow', label: 'Hardtekk · Undertow' },
  { id: 'cowbell', label: 'Phonk · Twin bell' },
  { id: 'pulse-bell', label: 'Pulse + twin bell' },
  { id: 'undertow-bell', label: 'Undertow + twin bell' },
  { id: 'room', label: 'Backroom · Echo' },
];

// A gated y2 that falls into the bass register drives a short, resettable
// transient. Sampling the graph keeps the accents aligned with edited formulas.
export function bassGates(curve, ymax, floor) {
  const bass = curve.extraYs[0];
  const starts = [];
  if (!bass) return starts;
  for (let i = 0; i < bass.length - 1; i++) {
    if (audible(bass[i], ymax, floor) && (!i || !audible(bass[i - 1], ymax, floor))) starts.push(i);
  }
  return starts;
}

function punch(data, curve, ymax, metal) {
  const y = curve.extraYs[0];
  const n = curve.xs.length - 1;
  for (const i of bassGates(curve, ymax)) {
    const start = Math.round(i * data.length / n);
    // Confirm a downward sweep, avoiding clicks on pads or a high second line.
    const tail = y[(i + Math.round(.045 * SR * n / data.length)) % n];
    if (!audible(tail, ymax) || tail > 0 || y[i] - tail < .8) continue;
    const length = Math.round(SR * .068);
    let seed = 3721;
    let last = 0;
    for (let j = 0; j < length; j++) {
      const t = j / SR;
      const k = (start + j) % data.length;
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const noise = seed / 2147483648 - 1;
      const snap = (noise - last) * Math.exp(-155 * t);
      last = noise;
      const strike = Math.sin(2 * Math.PI * (94 * t + 3.6 * (1 - Math.exp(-160 * t))));
      const env = Math.min(1, j / 20, (length - j) / 180);
      data[k] += env * ((metal ? .32 : .48) * snap + .58 * Math.tanh(3 * strike) * Math.exp(-54 * t));
    }
  }
}

function drive(data, metal) {
  // Run the crossover around the seam once so the first kick has the same
  // filter history as later passes. Keep a clean low path under the distortion.
  const alpha = 1 - Math.exp(-2 * Math.PI * 125 / SR);
  let low = 0;
  for (const sample of data) low += alpha * (sample - low);
  for (let i = 0; i < data.length; i++) {
    low += alpha * (data[i] - low);
    const high = data[i] - low;
    const bite = Math.tanh(high * (metal ? 5.6 : 3.1));
    const bass = .62 * low + .50 * Math.tanh(low * (metal ? 5 : 8));
    data[i] = .94 * Math.tanh(bass + (metal ? .38 : .29) * bite + .32 * high);
  }
}

function room(data, beatSamples) {
  // Circular reads preserve the preceding tail at the loop boundary.
  const dry = data.slice();
  const taps = [[.077, .11], [.145, .075], [.75, .24], [1.5, .12], [2.25, .06]]
    .map(([beats, gain]) => [Math.round(beats * beatSamples), gain]);
  for (let i = 0; i < data.length; i++) {
    let sum = dry[i];
    for (const [delay, gain] of taps) sum += gain * dry[(i + dry.length - delay) % dry.length];
    data[i] = .93 * Math.tanh(sum);
  }
}

export function studioLoop(engine, handle, unit, view, wave, bars = 4, space, tone, muted = null) {
  if (tone?.rack) {
    const loop = mixRack(
      graphPitches(engine, handle, unit, tone.rack),
      tone.rack,
      tone.bars,
      tone.wrap,
      tone.linear,
      undefined,
      muted,
    );
    if (space) applySpace(loop.data, tone.bars, space, tone.wrap);
    // A cut recording has no preceding pass. Fade residual effect tails at the cut.
    if (tone.wrap === false) {
      const end = loop.data.length - 1;
      const fade = Math.min(end, Math.round(.005 * SR));
      for (let i = 0; i < fade; i++) loop.data[end - i] *= i / fade;
    }
    return loop;
  }
  const split = ['pulse', 'undertow', 'cowbell', 'pulse-bell', 'undertow-bell'].includes(wave);
  const base = split ? 'warm' : { tekk: 'crunch', steel: 'raw', room: 'warm' }[wave] ?? wave;
  const processVoices = split && !tone ? voices => shapeKit(voices, wave) : undefined;
  const loop = engine.makeLoop(handle, unit, view, { wave: base, processVoices, muted });
  if (tone) {
    if (!muted?.[0]) partialMix(engine, handle, loop.data, ymaxOf(view), tone);
    if (!muted?.[1]) punch(loop.data, engine.curve(handle), ymaxOf(view), false);
    for (let i=0;i<loop.data.length;i++) loop.data[i]=.96*Math.tanh(loop.data[i]);
  } else if (wave === 'room') room(loop.data, loop.data.length / (4 * bars));
  if (!tone && (wave === 'tekk' || wave === 'steel')) {
    if (!muted?.[1]) punch(loop.data, engine.curve(handle), ymaxOf(view), wave === 'steel');
    drive(loop.data, wave === 'steel');
  }
  if (space) applySpace(loop.data, bars, space);
  if (split && !tone) {
    let peak = .94;
    for (const x of loop.data) peak = Math.max(peak, Math.abs(x));
    if (peak > .94) for (let i=0;i<loop.data.length;i++) loop.data[i] *= .94/peak;
  }
  return loop;
}

// The return is independent of the oscillator and drive. Circular input
// makes the preceding pass audible at time zero, even on short loops.
export const SPACES = {
  slap: { taps: [[.25, 1], [.5, .22]] },
  chamber: { seconds: .48, delays: [1103, 1327, 1559, 1699, 1823, 1999] },
  hall: { seconds: 1.95, delays: [1867, 2251, 2621, 2857, 3181, 3469] },
};

export function applySpace(data, bars, { kind, wet = .25 }, wrap = true) {
  const profile = SPACES[kind];
  const n = data.length;
  const input = new Float32Array(n);
  const tail = new Float32Array(n);
  // High-pass the send so a long tail won't smear the sub.
  const alpha = 1 - Math.exp(-2 * Math.PI * 240 / SR);
  let low = 0;
  if (wrap) for (const x of data) low += alpha * (x - low);
  for (let i = 0; i < n; i++) {
    low += alpha * (data[i] - low);
    input[i] = data[i] - low;
  }
  if (profile.taps) {
    for (const [beats, gain] of profile.taps) {
      const samples = Math.round(n * beats / (4 * bars));
      const lag = wrap ? samples % n : samples;
      for (let i = wrap ? 0 : lag; i < n; i++) tail[i] += gain * input[(n + i - lag) % n];
    }
  } else {
    // Six parallel damped combs. Pre-roll by one decay time to reach
    // -60 dB even if the phrase is shorter than the reverb.
    const decay = Math.ceil(profile.seconds * SR);
    for (const lag of profile.delays) {
      const feedback = .001 ** (lag / decay);
      const gain = Math.sqrt((1 - feedback ** 2) / profile.delays.length);
      const buffer = new Float32Array(lag);
      let damp = 0, j = 0, k = wrap ? (n - decay % n) % n : 0;
      for (let i = wrap ? -decay : 0; i < n; i++) {
        const delayed = buffer[j];
        damp += .55 * (delayed - damp);
        buffer[j] = input[k] + feedback * damp;
        if (i >= 0) tail[i] += gain * delayed;
        if (++j === lag) j = 0;
        if (++k === n) k = 0;
      }
    }
  }
  let peak = .98;
  for (let i = 0; i < n; i++) {
    data[i] += wet * tail[i];
    peak = Math.max(peak, Math.abs(data[i]));
  }
  if (peak > .98) for (let i = 0; i < n; i++) data[i] *= .98 / peak;
}

// Two inharmonic resonances with odd overtones. The short upper strike
// leaves a pitched tail. Keep the envelope in seconds even when BPM changes.
function twinBell({ audio, fActive, env, aud }) {
  let phase = 0, age = 0;
  for (let i = 0; i < audio.length; i++) {
    if (aud[i] && (!i || !aud[i - 1])) age = phase = 0;
    phase += 2 * Math.PI * fActive[i] / SR;
    const upper = phase * 1.483;
    const body = Math.sin(phase) + .72 * Math.sin(upper);
    const edge = .32 * Math.sin(3 * phase) + .19 * Math.sin(3 * upper) + .14 * Math.sin(phase * 4.15);
    const ring = body * (.78 * Math.exp(-11 * age) + .22 * Math.exp(-4 * age));
    audio[i] = env[i] * .43 * Math.tanh(1.65 * (ring + edge * Math.exp(-29 * age)));
    age += 1 / SR;
  }
}

// Every gate has its own pitch sweep, octave divider, moving parallel
// saturation and release. Short pickups finish before the following attack.
function pressureBass({ audio, fActive, aud }, lead, deep) {
  for (let i = 0; i < audio.length;) {
    if (!aud[i]) { audio[i++] = 0; continue; }
    const start = i;
    let end = start + 1;
    while (end < audio.length && aud[end]) end++;
    const length = end - start;
    const short = Math.min(1, length / (.18 * SR));
    let phase = 0, mask = 0;
    for (; i < end; i++) {
      const t = (i - start) / SR;
      const u = (i - start) / length;
      phase += 2 * Math.PI * fActive[i] / SR;
      const pulse = Math.sin(Math.PI * (deep ? 2 : 3) * u) ** 2;
      const depth = deep ? .45 : .28;
      const body = Math.sin(phase);
      const floor = Math.sin(.5 * phase) * Math.min(1, t * 23);
      const motion = .34 * Math.sin(2 * phase + pulse) + .15 * Math.sin(3 * phase);
      const rasp = Math.tanh((body + motion) * (1.6 + 2.7 * pulse));
      const strike = Math.tanh(3 * body) * Math.exp(-47 * t);
      const gate = Math.min(1, (i - start) / 24, (end - i - 1) / (SR * .012));
      // Make room for a lead attack in the rasp band, leaving the sub intact.
      mask += (lead.env[i] - mask) * .005;
      const weight = .61 + .33 * pulse + .15 * Math.exp(-18 * t);
      const core = depth * floor + (deep ? .31 : .43) * body;
      audio[i] = .82 * gate * (.78 + .22 * short) *
        (weight * (core + .27 * rasp * (1 - .48 * mask)) + .42 * strike);
    }
  }
}

function shapeKit({ y, y2, y3, y5 }, wave) {
  if (wave.endsWith('bell')) twinBell(y);
  if (y2 && wave !== 'cowbell') {
    pressureBass(y2, y, wave.startsWith('undertow'));
    if (!wave.endsWith('bell')) for (let i=0;i<y.audio.length;i++) y.audio[i] *= 1.24;
  }
  // Give the backbeat and the high tick different noise colours.
  for (const lane of [y3, y5]) {
    if (!lane) continue;
    let seed = 741, last = 0, age = 0;
    const hat = lane === y5;
    for (let i = 0; i < lane.audio.length; i++) {
      if (lane.aud[i] && (!i || !lane.aud[i - 1])) age = 0;
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const noise = seed / 2147483648 - 1;
      const grain = (noise - (hat ? .96 : .42) * last) * (hat ? .12 : .25);
      lane.audio[i] = (lane.audio[i] * (hat ? .35 : .82) + lane.env[i] * grain) *
        Math.exp(-age * (hat ? 91 : 24));
      last = noise;
      age += 1 / SR;
    }
  }
}
