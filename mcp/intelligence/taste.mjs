// Regularized pairwise logistic ranking. A single enthusiastic vote has
// limited leverage. Uncompared likes still use the existing proximity model.
const axes = {
  hook: ['density', 'silence', 'recall', 'variation'],
  groove: ['offbeat', 'overlap', 'lowDensity', 'lowSyncopation', 'hatDensity'],
  texture: ['grit', 'sawLevel', 'delay', 'rebound'],
  impact: ['kickDrive', 'kickGate', 'subGate', 'lowTail'],
};
export function tasteModel(rows) {
  const pairs = rows.filter((r) => r.outcome === 'prefer' && r.traits && r.against).slice(0, 64);
  const w = new Map();
  const diff = pairs
    .map(({ traits: a, against: b, axis }) => {
      const keys = axes[axis] ?? Object.values(axes).flat();
      return keys.filter((k) => Number.isFinite(a[k]) && Number.isFinite(b[k])).map((k) => [k, a[k] - b[k]]);
    })
    .filter((x) => x.some(([, v]) => v !== 0));
  for (let epoch = 0; epoch < 5; epoch++)
    for (const row of diff) {
      const p = 1 / (1 + Math.exp(row.reduce((s, [k, d]) => s + d * (w.get(k) ?? 0), 0)));
      for (const [k, d] of row) w.set(k, 0.99 * (w.get(k) ?? 0) + 0.24 * p * d);
    }
  const confidence = diff.length / (diff.length + 8);
  return {
    pairs: diff.length,
    confidence,
    score(f) {
      let total = 0;
      for (const [k, v] of w) if (Number.isFinite(f[k])) total += v * (f[k] - 0.5);
      return confidence * 0.36 * Math.tanh(total);
    },
  };
}
