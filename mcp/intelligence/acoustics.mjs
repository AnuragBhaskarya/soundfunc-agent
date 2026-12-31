// Relative measurements at studio rate. Never compare these dB values as LUFS.
import { SR } from '../../engine.js';
const round = (n) => +n.toFixed(4);
const db = (power) => 10 * Math.log10(Math.max(1e-12, power));
const window = Math.round(0.02 * SR);
const cuts = [110, 250, 640, 1600, 4000, 8000];
const alpha = cuts.map((f) => 1 - Math.exp((-2 * Math.PI * f) / SR));

// Approximate octave bands for simultaneous masking. One-pole residuals
// overlap, so normalize within a frame, never sum these for absolute loudness.
function bands(data) {
  const levels = new Float64Array(cuts.length);
  const frames = [];
  for (let i = 0; i < data.length; i += window) {
    const row = new Float64Array(cuts.length + 1);
    const end = Math.min(data.length, i + window);
    for (let j = i; j < end; j++) {
      let prev = 0;
      for (let k = 0; k < cuts.length; k++) {
        const value = (levels[k] += alpha[k] * (data[j] - levels[k]));
        row[k] += (value - prev) ** 2;
        prev = value;
      }
      row[cuts.length] += (data[j] - prev) ** 2;
    }
    frames.push(row);
  }
  return frames;
}

export function masking(lead, backing) {
  const a = bands(lead),
    b = bands(backing);
  let hidden = 0,
    total = 0;
  for (let i = 0; i < a.length; i++) {
    for (let k = 1; k < a[i].length; k++) {
      const energy = a[i][k];
      total += energy;
      hidden += (energy * b[i][k]) / (energy + b[i][k] + 1e-12);
    }
  }
  return total ? round(hidden / total) : null;
}

export function measure(data, bars = 4) {
  const beat = data.length / (4 * bars);
  const barEnergy = new Float64Array(Math.ceil(bars));
  let peak = 0,
    sum = 0,
    over = 0,
    head = 0,
    tail = 0,
    attack = 0,
    last = 0;
  let phone = 0,
    hp = 0,
    lp = 0,
    change = 0;
  for (let i = 0; i < data.length; i++) {
    const x = data[i],
      e = x * x;
    if (!Number.isFinite(x)) throw Error('Nonfinite audio at sample ' + i);
    sum += e;
    peak = Math.max(peak, Math.abs(x));
    if (Math.abs(x) >= 1) over++;
    barEnergy[Math.floor(i / (4 * beat))] += e;
    if (i < beat) head += e;
    if (i < beat / 5) attack += e;
    if (i >= data.length - beat) tail += e;
    // Approximate small speaker bandwidth. Keep it out of the signal path.
    hp += alpha[1] * (x - hp);
    lp += alpha[4] * (x - hp - lp);
    phone += lp * lp;
    change += (x - last) ** 2;
    last = x;
  }
  if (!(sum > 0)) throw Error('Silent processed audio');
  const frames = bands(data);
  const energy = frames.reduce((a, f) => a.map((v, i) => v + f[i]), new Float64Array(7));
  const low = frames.map((f) => f[0]);
  const maximum = Math.max(...low);
  const strikes = [];
  let armed = true;
  for (let i = 0; i < low.length; i++) {
    if (low[i] < maximum * 0.06) armed = true;
    if (armed && low[i] > maximum * 0.26) {
      strikes.push(i);
      armed = false;
    }
  }
  const sustain = strikes
    .map((s, i) => {
      let end = s;
      while (end < (strikes[i + 1] ?? low.length) && low[end] > maximum * 0.06) end++;
      return (end - s) * 20;
    })
    .sort((a, b) => a - b);
  const rms = (x) => round(Math.sqrt(Math.max(0, x)));
  return {
    peak: round(peak),
    rms: rms(sum / data.length),
    fullScaleSamples: over,
    seamJump: round(Math.abs(data[0] - data.at(-1))),
    firstBeatRms: rms(head / beat),
    lastBeatRms: rms(tail / beat),
    strikeRms: rms((attack * 5) / beat),
    bodyRms: rms((head - attack) / (0.8 * beat)),
    lowRms: rms(energy[0] / data.length),
    barRms: Array.from(barEnergy, (v, i) => rms(v / Math.min(beat * 4, data.length - i * beat * 4))),
    crestDb: round(db((peak * peak * data.length) / sum)),
    phoneDb: round(db(phone / sum)),
    edgeDb: round(db(change / sum)),
    lowShare: round(energy[0] / sum),
    lowHoldMs: sustain[Math.floor(sustain.length / 2)] ?? 0,
    spectrumDb: Array.from(energy, (x) => round(db(x / sum))),
  };
}

export function checkSignal(data, bars) {
  const stats = measure(data, bars);
  if (stats.fullScaleSamples) throw Error('Output exceeded headroom. Reduce lane gain.');
  return stats;
}
