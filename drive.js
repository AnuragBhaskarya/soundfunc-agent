// Per-gate nonlinear stage. The previous soft path remains bit-identical
// for old projects. Only requested shapers pay for resampling and filters.
export function shaper(channel, sr) {
  const { shape, distortion = 0.5, splitHz, oversample, tailDrive } = channel;
  const factor = oversample ? 2 : 1;
  const split = splitHz ? 1 - Math.exp((-2 * Math.PI * splitHz) / (sr * factor)) : 0;
  const block = Math.exp((-2 * Math.PI * 12) / (sr * factor));
  let prior = 0,
    last = 0,
    high = 0,
    dc = 0,
    low = 0;
  function process(x, amount) {
    low += split * (x - low);
    const z = (x - low) * (1 + 6 * amount);
    let y;
    switch (shape) {
      case 'clip':
        y = Math.max(-1, Math.min(1, z));
        break;
      case 'fold':
        y = (2 / Math.PI) * Math.asin(Math.sin(z));
        break;
      case 'asymmetric': {
        const v = Math.tanh(z * (z > 0 ? 1.4 : 0.57));
        high = v - dc + block * high;
        dc = v;
        y = high;
        break;
      }
      default:
        y = Math.tanh(z);
    }
    return low + y;
  }
  return (x, progress) => {
    const wet = tailDrive == null ? distortion : distortion + (tailDrive - distortion) * progress;
    let driven;
    if (oversample) {
      // Linear midpoint reconstruction and triangular lowpass before decimation.
      const mid = process((prior + x) * 0.5, wet);
      const now = process(x, wet);
      driven = (last + 2 * mid + now) * 0.25;
      prior = x;
      last = now;
    } else driven = process(x, wet);
    return x + wet * (driven - x);
  };
}
