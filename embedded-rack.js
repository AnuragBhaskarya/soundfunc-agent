// Read playback settings from old shared formulas without rewriting the graph.
import { splitProgram } from './program.js';
import { instruments } from './rack.js';

// A preset or an overlay owns its playback settings. A self-contained
// formula owns them only while its embedded instructions are present.
export function formulaPlayback(src, preset, previous) {
  if (preset) return { timing: preset, inherited: preset };
  const embedded = embeddedRack(src);
  if (embedded) return { timing: embedded, inherited: null };

  // Recheck restored drafts, old share links and partial edits that add or
  // remove layers. Never send a different graph to the previous track's rack.
  if (previous?.tone) {
    try {
      const layers = defs => defs.map(([name]) => name).filter(name => /^y[2-9]$/.test(name)).sort();
      const current = layers(splitProgram(src).defs);
      const count = previous.tone.rack?.length;
      if ((count && current.length + 1 !== count) || current.join() !== layers(previous.defs || []).join())
        previous = null;
    } catch {
      // The worker reports syntax errors. Keep the last valid edit context.
      return { timing: null, inherited: previous };
    }
  }
  return { timing: previous, inherited: previous };
}

export function embeddedRack(src) {
  if (!src.includes('sfBars')) return null;
  try {
    const { defs } = splitProgram(src);
    const values = new Map(defs.map(([key, , value]) => [key, Number(value)]));
    const bars = values.get('sfBars'),
      bpm = values.get('sfBpm');
    if (!Number.isInteger(bars) || bars < 1 || bars > 4 || !(bpm >= 60 && bpm <= 230)) return null;
    const rack = [];
    for (let i = 1; i <= 8 && values.has('freq' + i); i++) {
      const instrument = instruments.find((name) => values.has('voice_' + name + '_' + i));
      const gainDb = values.get('voice_' + instrument + '_' + i);
      const cycles = values.get('cycles' + i);
      const [drive, movement, delay] = ['drive', 'movement', 'delay'].map((k) => values.get(k + i));
      if (
        !instrument ||
        !(gainDb >= -60 && gainDb <= 3) ||
        !Number.isInteger(cycles) ||
        cycles < 1 ||
        cycles > 64 ||
        ![drive, movement, delay].every((v) => v >= 0 && v <= 1)
      )
        return null;
      rack.push({
        instrument,
        gainDb,
        drive,
        movement,
        delay,
        directHz: true,
        graphSweep: true,
        velocities: Array.from({ length: cycles }, (_, j) => (j % 4 === 0 ? 123 : j % 2 ? 95 : 110)),
      });
    }
    if (!rack.length || rack.length !== 1 + defs.filter(([k]) => /^y[2-9]$/.test(k)).length) return null;
    return { bars, bpm, unit: (15 * bars) / bpm, tone: { bars, rack } };
  } catch {
    return null;
  }
}
