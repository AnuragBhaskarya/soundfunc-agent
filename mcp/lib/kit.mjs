// Instruments tuned against a real recording. Levels are starting points, `remake --fit` sets them.
// `glide` is a mono synth lead, `chords` holds a whole chord on one lane.
const drum = { movement: 0, delay: 0 };
export const KIT = {
  glide: { instrument: 'reed', gainDb: -17, drive: 0.1, movement: 0, delay: 0.1, delayBeats: 0.75, room: 0.2, duck: 0, attackMs: 9, releaseMs: 26, cutoff: 11000, legato: true, glide: 'early', partials: [[1, 1], [2, 0.62], [3, 0.33], [4, 0.12], [5, 0.06]] },
  keys: { instrument: 'reed', gainDb: -19, drive: 0.3, movement: 0, delay: 0.16, delayBeats: 0.75, room: 0.34, duck: 0, attackMs: 4, releaseMs: 50, cutoff: 9000, decay: 1.1, distortion: 0.2, partials: [[0.5, 0.45, 0.5], [1, 1], [2, 0.55], [3, 0.5, 1], [4, 0.3], [5, 0.5, 2], [6, 0.28]] },
  bass: { instrument: 'sub', gainDb: -10, scoop: 5, snapMs: 22, drive: 0.4, movement: 0, delay: 0, duck: 0.3, attackMs: 4, releaseMs: 24, cutoff: 700, distortion: 0.1, shape: 'asymmetric', partials: [[1, 1], [2, 0.25], [3, 0.15], [4, 0.06]] },
  kick: { ...drum, instrument: 'kick', gainDb: -6, drive: 0.75, distortion: 0.3, shape: 'clip', oversample: true, cutoff: 330, movement: 0.1, attackMs: 0.4, releaseMs: 16, decay: 7.5, sweep: 0.32, levelCurve: [[0, 1.25], [0.03, 1.15], [0.09, 1], [0.2, 0.8]], pitch: 31, length: 1.45 },
  snare: { ...drum, instrument: 'clap', gainDb: -8, scoop: 11, snapMs: 34, drive: 0.6, distortion: 0.45, movement: 0.7, room: 0.3, duck: 0, attackMs: 0.4, releaseMs: 40, cutoff: 15000, decay: 2.5, pitch: 57, length: 1.9 },
  hat: { ...drum, instrument: 'hat', gainDb: -13, scoop: 5, snapMs: 26, drive: 0.3, movement: 0.55, room: 0.1, pan: 0.18, attackMs: 0.4, releaseMs: 14, cutoff: 12000, decay: 3, pitch: 94, length: 0.7 },
  openhat: { ...drum, instrument: 'noise', gainDb: -16, drive: 0, room: 0.1, pan: 0.12, attackMs: 0.6, releaseMs: 30, cutoff: 16000, decay: 11, pitch: 94, length: 1.8 },
  crash: { ...drum, instrument: 'noise', gainDb: -20, drive: 0, room: 0.25, attackMs: 4, releaseMs: 60, cutoff: 15000, decay: 2.2, pitch: 92, length: 11 },
  stab: { instrument: 'reed', gainDb: -30, drive: 0, movement: 0, delay: 0, room: 0.15, duck: 0.6, attackMs: 4, releaseMs: 25, cutoff: 9000, saw: 1 },
  chords: { instrument: 'reed', gainDb: -34, drive: 0.2, movement: 0, delay: 0, room: 0.55, duck: 0.15, attackMs: 30, releaseMs: 90, cutoff: 7500, scoop: -1.2, snapMs: 60, vibrato: 0.12, rate: 5.2, vibratoRise: 0.5 },
  riser: { instrument: 'reed', gainDb: -14, drive: 0.3, movement: 0, delay: 0.1, room: 0.6, attackMs: 120, releaseMs: 12, cutoff: 9000, glide: 'linear', vibrato: 0.3, rate: 7, partials: [[0.836, 0.35, 0], [0.867, 0.5, 1.7], [0.898, 0.7, 0.52], [0.931, 0.8, 2.74], [0.965, 0.95, 2.08], [1, 1, 4.82], [1.036, 0.95, 4.68], [1.074, 0.8, 1.66], [1.113, 0.7, 2.04], [1.154, 0.5, 5.82], [1.196, 0.35, 0.44]] },
  whistle: { instrument: 'reed', gainDb: -26, scoop: -2, snapMs: 60, vibrato: 0.12, rate: 6, vibratoRise: 0.5, drive: 0.1, movement: 0, delay: 0.08, room: 0.4, duck: 0, attackMs: 30, releaseMs: 60, cutoff: 12000, partials: [[1, 1], [2, 0.1]] },
};
