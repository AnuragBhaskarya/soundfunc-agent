// The sequencer and the Soundfunc player feed the same voices with independent
// pitch buffers. A zero is a closed gate. There is no score lookup at playback.
import { roomReturn } from './space-return.js';
import { shaper } from './drive.js';
import { SR, audible, freqOf, SUB_Y, polyBlep } from './engine.js';

export const instruments = [
  'bell',
  'reed',
  'kick',
  'sub',
  'hat',
  'clap',
  '808',
  'cowbell',
  'rim',
  'pluck',
  'gliss',
  'reese',
  'reverseBass',
  'rawSaw',
  'noise',
];
export const carrier = (instrument) =>
  ['kick', 'sub', '808', 'reese', 'reverseBass', 'rawSaw'].includes(instrument) ? 2 : 1;

export function graphPitches(engine, handle, unit, rack) {
  const n = Math.round(16 * unit * SR);
  const xs = new Float64Array(n);
  for (let i = 0; i < n; i++) xs[i] = (16 * i) / n - 8;
  const lanes = engine.evalLayers(handle, xs);
  if (lanes.length !== rack.length) throw new Error('Each rack channel needs exactly one graph lane.');
  lanes.forEach((lane, index) => {
    const ratio = rack[index].directHz ? 1 : carrier(rack[index].instrument);
    const floor = rack[index].directHz ? SUB_Y : undefined;
    for (let i = 0; i < n; i++) lane[i] = audible(lane[i], undefined, floor) ? freqOf(lane[i]) / ratio : 0;
  });
  return lanes;
}

// A kick-shaped graph can drive a different oscillator. Check the attack
// once per gate so sustained bass, vibrato and high saw leads stay still.
function bassImpact(instrument, pitches, start, end) {
  if (instrument === 'kick') return true;
  if (carrier(instrument) !== 2) return false;
  const body = pitches[Math.min(end - 1, start + Math.round(0.045 * SR))];
  return body <= 155 && pitches[start] >= body * 1.25;
}

// One pitch graph drives the knock, the body and the rough offbeat return.
// The held note stays phase locked while upper harmonics change in strength.
function reboundKick(phase, t, u, drive, amount, noise) {
  const body = Math.sin(phase);
  const third = Math.sin(3 * phase);
  const attack = Math.exp(-1250 * (t - .022) ** 2);
  const knock = .44 * Math.sin(3.1 * phase + 1.6 * Math.sin(phase)) +
    .42 * Math.sin(14.7 * phase + 2.4 * Math.sin(4 * phase)) +
    .21 * Math.sin(24 * phase + 3 * Math.sin(3 * phase)) + .36 * noise;
  const fall = Math.min(1, t / .065);
  const hollow = Math.exp(-((u - .46) ** 2) * 29);
  const rebound = amount * Math.min(1, Math.max(0, (u - .28) * 5));
  const pressure = (.19 + .87 * fall) * (1 - .36 * hollow - .34 * rebound);
  const edge = body + .72 * third + .4 * Math.sin(6 * phase + .65 * Math.sin(2 * phase + 18 * t));
  const rasp = Math.tanh((1 + 5 * drive) * edge) - .7 * body;
  // Moving resonances let the tail read on speakers that cannot reproduce the sub.
  const grain = .17 * Math.sin(13 * phase + 2 * Math.sin(5 * phase + 33 * t)) +
    .21 * drive * Math.sin(34 * phase + 5 * Math.sin(6 * phase + 21 * t)) +
    .15 * drive * Math.sin(58 * phase + 4 * Math.sin(9 * phase)) + .11 * noise;
  return attack * knock + pressure * body - (.19 - .31 * rebound) * fall * third +
    rebound * (.72 + .28 * hollow) * (.75 * rasp + grain + .19 * Math.sin(2 * phase + .5));
}

// Reset phase at the attack. End each gate at zero, including the loop seam.
function voice(pitches, channel, beat, duck, shake, wrap) {
  const { instrument, velocities, gainDb, drive, movement, delay } = channel;
  const attack = ((channel.attackMs ?? 22000 / SR) * SR) / 1000;
  const release = ((channel.releaseMs ?? 9) * SR) / 1000;
  const filter = channel.cutoff ? 1 - Math.exp((-2 * Math.PI * channel.cutoff) / SR) : 1;
  // Pack mixed two- and three-field tuples once, outside the 48 kHz loop.
  const pack = rows => {
    const result = new Float64Array(rows.length * 3);
    rows.forEach(([ratio, gain, offset = 0], j) => {
      result[3 * j] = ratio;
      result[3 * j + 1] = gain;
      result[3 * j + 2] = offset;
    });
    return result;
  };
  const base = channel.partials && pack(channel.partials);
  const zones = channel.partialsByNote && Object.entries(channel.partialsByNote)
    .map(([key, rows]) => [Number(key), pack(rows)]);
  const curve = channel.levelCurve;
  const automation = channel.automation;
  let keyframe = 0;
  const n = pitches.length;
  const out = new Float32Array(n);
  const cuts = channel.retrigger?.map(f => Math.round(f * n));
  let cut = 0;
  let seed = 3179,
    hit = 0;
  for (let start = 0; start < n;) {
    if (!pitches[start]) {
      start++;
      continue;
    }
    let end = start + 1;
    while (cuts && cuts[cut] <= start) cut++;
    const stop = Math.min(n, cuts?.[cut] ?? n);
    while (end < stop && pitches[end]) end++;
    // Choose once per gate from the graph. Slides must not switch timbre mid-note.
    let partials = base;
    if (zones?.length) {
      const key = 69 + 12 * Math.log2(pitches[start] / 440);
      let distance = Infinity;
      for (const [note, bank] of zones) {
        const delta = Math.abs(note - key);
        if (delta < distance) {
          distance = delta;
          partials = bank;
        }
      }
    }
    const impact = bassImpact(instrument, pitches, start, end);
    const velocity = (velocities[hit++] ?? 100) / 127;
    const gain = 10 ** (gainDb / 20) * velocity;
    const shape =
      channel.shape || channel.oversample || channel.splitHz || channel.tailDrive != null
        ? shaper(channel, SR)
        : null;
    let segment = 0;
    let phase = 0,
      prev = 0,
      low = 0,
      filtered = 0;
    for (let i = start; i < end; i++) {
      const t = (i - start) / SR,
        u = (i - start) / beat;
      // Older manifests stored only the root. New kicks already include
      // their full pitch transient in the graph and native pitch buffer.
      const sweep =
        instrument === 'kick' && !channel.graphSweep
          ? 1 + 5.4 * Math.exp(-135 * t) + 0.56 * Math.exp(-27 * t)
          : 1;
      phase += (2 * Math.PI * pitches[i] * sweep) / SR;
      let value;
      // Measured spectra use the same graph clock as the stock voice. Each
      // partial is [frequency ratio, linear amplitude, phase in radians].
      if (partials) {
        value = 0;
        for (let j = 0; j < partials.length; j += 3) {
          const ratio = partials[j];
          if (pitches[i] * sweep * ratio < SR / 2)
            value += partials[j + 1] * Math.sin(phase * ratio + partials[j + 2]);
        }
      } else {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        const noise = seed / 2147483648 - 1;
        const bright = noise - prev;
        prev = noise;
        switch (instrument) {
          case 'rawSaw': {
            // Same band-limited ramp as Original Raw Saw. Distort only the
            // parallel path so a hard drive setting retains the ramp's slope.
            const ph = (phase / (2 * Math.PI)) % 1;
            const ramp = 2 * ph - 1 - polyBlep(ph, pitches[i] / SR);
            const grit = Math.atan((2 + 12 * drive) * ramp) * (2 / Math.PI);
            const blend = drive * (0.68 - 0.25 * movement * Math.cos(2 * Math.PI * u));
            value = ramp + blend * (grit - ramp);
            break;
          }
          case 'kick': {
            if (channel.rebound) {
              value = reboundKick(phase, t, u, drive, channel.rebound, noise);
              break;
            }
            // Initial knock, short hollow, then an offbeat swell. The clean
            // fundamental stays phase locked to the driven upper harmonics.
            const knock = Math.exp(-32 * t);
            const tail = Math.sin(Math.PI * u) ** 2;
            const push = 1 + movement * (0.55 * tail - 0.49 * Math.sin(2 * Math.PI * u));
            const body = Math.sin(phase);
            const buzz = Math.tanh(
              (1 + drive * (2 + 6 * tail)) * (body + 0.36 * Math.sin(3 * phase) + 0.13 * Math.sin(7 * phase)),
            );
            low += 0.22 * (buzz - low);
            value =
              (0.83 * body + 0.52 * low) * (0.63 * push + 0.65 * knock) * Math.exp(-1.35 * t) +
              0.38 * bright * Math.exp(-235 * t) +
              0.31 * Math.sin(2 * phase) * knock;
            break;
          }
          case '808': {
            // Feed the clipped midrange from the same phase as the clean sub.
            // Ease out of the attack into a moving, sustained tail.
            const fundamental = Math.sin(phase);
            const bite = Math.exp(-23 * t);
            const swell =
              1 - movement * (0.28 * Math.cos(2 * Math.PI * u) + 0.13 * Math.sin(4 * Math.PI * u));
            const upper =
              Math.sin(2 * phase) + 0.27 * Math.sin(3 * phase + 0.28) + 0.11 * Math.sin(5 * phase);
            const grit = Math.tanh((1 + drive * (3 + 4 * bite)) * upper);
            value =
              (0.94 * fundamental * swell + (0.13 + 0.25 * drive) * grit) * Math.exp(-0.65 * t) +
              0.2 * bite * Math.sin(3 * phase);
            break;
          }
          case 'cowbell': {
            // Short, harder upper shell over a pair of pitched metal modes.
            const strike = Math.exp(-44 * t);
            const decay = Math.exp(-(9 - 5.5 * movement) * t);
            const pair = Math.sin(phase) + 0.74 * Math.sin(1.484 * phase) * Math.exp(-3 * t);
            const shell = 0.26 * Math.sin(3 * phase) + 0.22 * Math.sin(4.452 * phase);
            const edge = 0.44 * Math.sin(2.61 * phase) + 0.19 * bright;
            value = (Math.tanh((pair + shell * decay) * (1.15 + drive * 2.7)) + 0.55 * strike * edge) * decay;
            break;
          }
          case 'rim':
            value =
              (0.68 * Math.sin(phase) + 0.43 * Math.sin(1.72 * phase) + 0.19 * bright) *
              Math.exp(-(55 - 27 * movement) * t);
            break;
          case 'pluck': {
            const string =
              Math.sin(phase) +
              0.39 * Math.sin(2.006 * phase) * Math.exp(-9 * t) +
              0.24 * Math.sin(3 * phase) * Math.exp(-17 * t);
            value = Math.tanh((1 + drive * 1.7) * string) * Math.exp(-(12 - 9 * movement) * t);
            break;
          }
          case 'gliss': {
            const color = 0.18 + drive * (0.55 + 0.35 * Math.cos(2 * Math.PI * u));
            value =
              Math.sin(phase + color * Math.sin(2 * phase)) *
              (1 - movement * 0.22 * Math.sin(Math.PI * u) ** 2);
            break;
          }
          case 'reese': {
            // Keep the fundamental centred. Detune the parallel upper voices only.
            const offset = phase * (0.003 + 0.018 * movement);
            const upper =
              Math.sin(2 * phase + offset) +
              Math.sin(2 * phase - offset) +
              0.3 * Math.sin(5 * phase + offset);
            low += 0.11 * (Math.tanh((1 + 4 * drive) * upper) - low);
            value = 0.88 * Math.sin(phase) + 0.42 * low;
            break;
          }
          case 'reverseBass': {
            const progress = (i - start) / (end - start);
            const swell = Math.sin((progress * Math.PI) / 2) ** (1 + 3 * movement);
            value = swell * (0.9 * Math.sin(phase) + 0.42 * Math.tanh((1 + 6 * drive) * Math.sin(2 * phase)));
            break;
          }
          case 'sub':
            value =
              Math.sin(phase) * (0.92 - movement * 0.42 * Math.cos(4 * Math.PI * u)) +
              0.28 * Math.tanh((1 + 5 * drive) * Math.sin(2 * phase));
            break;
          case 'bell': {
            // Two pulse trains, swept brightness and a shorter, inharmonic strike.
            const strike = Math.exp(-29 * t);
            const pair = Math.sin(phase) + 0.78 * Math.sin(1.483 * phase) + 0.32 * Math.sin(3 * phase);
            value =
              (Math.tanh(pair * (1 + 2 * drive + 2 * strike)) + 0.42 * strike * Math.sin(4.16 * phase)) *
              Math.exp(-(5.8 - 3 * movement) * t);
            break;
          }
          case 'reed':
            value =
              Math.sin(
                phase +
                  (0.35 + drive * Math.exp(-14 * t)) * Math.sin(2 * phase) +
                  movement * 0.13 * Math.sin(34 * t),
              ) *
              Math.min(1, t * 95) *
              Math.exp(-2 * t);
            break;
          case 'hat':
            value = (0.69 * bright + 0.38 * Math.sin(phase * 3.21)) * Math.exp(-(68 - 39 * movement) * t);
            break;
          case 'noise':
            // Air without a decay of its own. Set `decay` and `cutoff` to make a hat, a crash or a breath.
            value = .55 * (bright - low);
            low = bright;
            break;
          case 'clap': {
            const burst = t < 0.027 ? Math.exp(-230 * (t % 0.009)) : 0.83 * Math.exp(-19 * (t - 0.027));
            low += 0.49 * (noise - low);
            value = (low + 0.23 * bright) * burst + 0.33 * Math.sin(phase) * Math.exp(-38 * t);
            break;
          }
          default:
            throw new Error('Unknown rack instrument');
        }
      }
      // Shape only this oscillator before its gate envelope. The amount
      // crossfades the original with an odd-harmonic, driven parallel path.
      if (shape) value = shape(value, (i - start) / (end - start));
      else if (channel.distortion) {
        const wet = channel.distortion;
        value += wet * (Math.tanh((1 + 6 * wet) * value) - value);
      }
      if (instrument === 'kick') {
        const depth = channel.rebound
          ? Math.min(1, t / .004, Math.max(0, (.24 - t) / .167))
          : Math.min(1, t * 650) * Math.exp(-16 * t);
        duck[i] = Math.max(duck[i], velocity * depth);
      }
      if (impact) {
        const frame = Math.min(shake.length - 1, Math.floor(ticksPerSample * i));
        shake[frame] = Math.max(shake[frame], velocity * Math.exp(-14 * t));
      }
      // Keyframes are seconds since this gate opened, independent of BPM.
      if (curve) {
        while (segment + 1 < curve.length && t >= curve[segment + 1][0]) segment++;
        const a = curve[segment][0],
          left = curve[segment][1];
        const right = curve[segment + 1];
        value *= right ? left + ((right[1] - left) * (t - a)) / (right[0] - a) : left;
      }
      // Absolute seconds for timbre swells that span multiple gates.
      if (automation) {
        const now = i / SR;
        while (keyframe + 1 < automation.length && automation[keyframe + 1][0] <= now) keyframe++;
        const a = automation[keyframe],
          b = automation[keyframe + 1];
        value *= b ? a[1] + ((b[1] - a[1]) * (now - a[0])) / (b[0] - a[0]) : a[1];
      }
      if (channel.decay) value *= Math.exp(-channel.decay * t);
      if (filter < 1) value = filtered += filter * (value - filtered);
      const fade = Math.min(1, (i - start) / attack, (end - 1 - i) / release);
      out[i] = value * gain * fade;
    }
    start = end;
  }
  if (delay) {
    const dry = out.slice();
    for (const [time, level] of [
      [0.75, 1],
      [1.5, 0.43],
      [2.25, 0.17],
    ]) {
      const lag = Math.round((beat * time * (channel.delayBeats ?? 0.75)) / 0.75);
      const tap = wrap ? lag % n : lag;
      for (let i = wrap ? 0 : tap; i < n; i++) out[i] += delay * level * dry[(i + n - tap) % n];
    }
  }
  return out;
}
const ticksPerSample = 120 / SR;
export function mixRack(lanes, rack, bars, wrap = true, linear = false, observe, muted = null) {
  const n = lanes[0].length;
  const shake = new Float32Array(Math.max(1, Math.round(n * ticksPerSample)));
  const duck = new Float32Array(n);
  const data = new Float32Array(n);
  const active = (i) => !muted?.[i];
  const send = rack.some((ch, i) => active(i) && ch.room) ? new Float32Array(n) : null;
  const side = send || rack.some((ch, i) => active(i) && ch.pan) ? new Float32Array(n) : null;
  const stems = lanes.map((lane, i) => (active(i) ? voice(lane, rack[i], n / (bars * 4), duck, shake, wrap) : null));
  for (const [j, stem] of stems.entries()) {
    if (!stem) continue;
    const amount =
      rack[j].instrument === 'kick' ? 0 : (rack[j].duck ?? (carrier(rack[j].instrument) === 2 ? 0.9 : 0.35));
    for (let i = 0; i < n; i++) data[i] += stem[i] * (1 - amount * duck[i]);
    const { pan, room } = rack[j];
    if (pan || room) {
      for (let i = 0; i < n; i++) {
        if (pan) side[i] += pan * stem[i] * (1 - amount * duck[i]);
        if (room) send[i] += room * stem[i];
      }
    }
    if (observe) observe(j, stem, duck, amount);
  }
  if (send) roomReturn(send, data, side, duck, wrap);
  if (linear === 'knee') {
    const limit = (v) => { const a = Math.abs(v); return a <= .7 ? v : Math.sign(v) * (.7 + .28 * Math.tanh((a - .7) / .28)); };
    for (let i = 0; i < n; i++) {
      const s = side?.[i] ?? 0, left = limit(data[i] - s), right = limit(data[i] + s);
      data[i] = (left + right) / 2;
      if (side) side[i] = (right - left) / 2;
    }
  } else if (linear) {
    // Use a single gain for the whole pass. Preserve the kick-to-tail contrast.
    let peak = 1;
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(data[i]) + Math.abs(side?.[i] ?? 0));
    for (let i = 0; i < n; i++) data[i] *= 0.95 / peak;
    if (side) for (let i = 0; i < n; i++) side[i] *= 0.95 / peak;
  } else if (side) {
    for (let i = 0; i < n; i++) {
      const left = .95 * Math.tanh(data[i] - side[i]);
      const right = .95 * Math.tanh(data[i] + side[i]);
      data[i] = (left + right) / 2;
      side[i] = (right - left) / 2;
    }
  } else {
    for (let i = 0; i < n; i++) data[i] = 0.95 * Math.tanh(data[i]);
  }
  return { data, ...(side && { side }), shake, shakeFps: 120, info: { start: 0, scale: 1 } };
}
