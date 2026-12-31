import { studioLoop } from '../../mix.js';

const round = (n) => +n.toFixed(3);

// One-to-one matching on ordered times. A missing part is never perfect.
export function onsetScore(expected, heard, tolerance = 0.012) {
  let i = 0,
    j = 0,
    matched = 0,
    drift = 0;
  while (i < expected.length && j < heard.length) {
    const d = heard[j] - expected[i];
    if (d < -tolerance) j++;
    else if (d > tolerance) i++;
    else {
      matched++;
      drift += Math.abs(d);
      i++;
      j++;
    }
  }
  return {
    expected: expected.length,
    observed: heard.length,
    precision: heard.length ? round(matched / heard.length) : null,
    recall: expected.length ? round(matched / expected.length) : null,
    meanErrorMs: matched ? round((1000 * drift) / matched) : null,
  };
}

export function gateReport(part, s, layers) {
  const lanes = [
    'y',
    ...part.defs
      .map(([k]) => k)
      .filter((k) => /^y[2-9]$/.test(k))
      .sort(),
  ];
  const report = {};
  for (const [role, expected] of Object.entries(s.onsets ?? {})) {
    const ys = layers[lanes.indexOf({ bass: 'y2', snares: 'y8', hats: 'y9' }[role])];
    const heard = [];
    if (ys)
      for (let j = 0; j < Math.min(ys.length, Math.round((s.end - s.start) * 500)); j++)
        if (Number.isFinite(ys[j]) && (!j || !Number.isFinite(ys[j - 1]))) heard.push(j / 500);
    if (!heard.length && !expected.length) continue;
    const score = onsetScore(expected, heard);
    if (score.precision !== 1 || score.recall !== 1)
      throw new Error(role + ' gates disagree with detected attacks');
    report[role] = score;
  }
  return report;
}

// Compare the processed loop to measurements taken before note extraction.
// Short-time descriptors are proxies. Never turn a flat envelope into a
// positive correlation or conflate this check with subjective similarity.
export function compareAudio(eng, built, part, frames, data) {
  data ??= studioLoop(eng, built.h, part.unit, built.view, part.wave, 4, null, part.tone).data;
  const test = frames.map((_, j) => {
    let level = 0,
      diff = 0,
      low = 0,
      sum = 0;
    for (let i = 0; i < 640; i++) {
      const k = (640 * j + i) * 3;
      const v = data[k];
      level += v * v;
      if (i) diff += (v - data[k - 3]) ** 2;
      sum += v - (i >= 80 ? data[k - 240] : 0);
      low += (sum / 80) ** 2;
    }
    return [Math.sqrt(level / 640), Math.sqrt(diff / 639), Math.sqrt(low / 640)];
  });
  function correlation(k) {
    const mean = (rows) => rows.reduce((s, r) => s + r[k], 0) / rows.length;
    const x = mean(frames),
      y = mean(test);
    let xx = 0,
      yy = 0,
      xy = 0;
    for (let i = 0; i < frames.length; i++) {
      const a = frames[i][k] - x,
        b = test[i][k] - y;
      xx += a * a;
      yy += b * b;
      xy += a * b;
    }
    return xx * yy < 1e-12 ? null : round(xy / Math.sqrt(xx * yy));
  }
  return { level: correlation(0), brightness: correlation(1), low: correlation(2) };
}
