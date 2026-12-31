import { offsetMs } from '../../performance.js';

// Leave the transient to the drum. Only the bass follows this envelope.
export function shortSaw(score, { kick, roots, id = 'grit', minVelocity = 90 }) {
  const source = score.tracks.find((t) => t.id === kick && t.instrument === 'kick');
  if (!source) throw Error('Choose a kick track for shortSaw.');
  if (roots.length !== score.bars) throw Error('Supply one bass MIDI root per bar.');
  if (score.tracks.some((t) => t.id === id)) throw Error('Choose an unused bass track ID.');
  const beatMs = 60000 / score.bpm;
  const hits = source.notes.map(([at, , , velocity, ms]) => ({
    at: at + offsetMs(source, at, ms) / beatMs,
    velocity,
  }));
  const notes = [];
  for (const [i, { at, velocity }] of hits.entries()) {
    if (velocity < minVelocity) continue;
    const bar = Math.floor(at / 4);
    const gap = Math.min(hits[i + 1]?.at ?? Infinity, 4 * (bar + 1)) - at;
    const anchor = at % 4 < 0.125;
    const reply = !anchor && gap <= 1.125;
    const lag = Math.min(anchor ? 40 : reply ? 20 : 30, gap * beatMs * 0.2);
    const gate = Math.min(anchor ? 280 : reply ? 140 : 230, gap * beatMs - lag - 12);
    if (gate < 50) continue;
    notes.push([
      at + lag / beatMs,
      gate / beatMs,
      roots[bar] + (reply ? 12 : 0),
      Math.max(1, Math.min(127, velocity + (anchor ? 1 : reply ? -11 : 0))),
    ]);
  }
  if (!notes.length) throw Error('No eligible kick gaps. Check minVelocity and kick spacing.');
  return {
    id,
    instrument: 'rawSaw',
    notes,
    gainDb: -2.3,
    drive: 0.95,
    distortion: 0.5,
    movement: 0,
    delay: 0,
    duck: 0.18,
    attackMs: 1,
    releaseMs: 9,
    cutoff: 1350,
    scoop: 20,
    snapMs: 14,
    levelCurve: [
      [0, 1],
      [0.06, 1],
      [0.125, 0.95],
      [0.195, 0.85],
      [0.23, 0.66],
      [0.28, 0.05],
    ],
  };
}
