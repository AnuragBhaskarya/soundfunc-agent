import { Engine, build, audible, freqOf, ymaxOf } from '../../engine.js';
import { programText } from '../../program.js';
import { getProject } from '../lib/projects.mjs';
import { indexStore } from './index-store.mjs';
import { signature } from './theory.mjs';
import { carrier } from '../../rack.js';

const unit = (x) => +Math.min(1, Math.max(0, x)).toFixed(3);
// Descriptive only. Segment bends before quantising intervals and timing.
// Never infer an exact grid donor from an arbitrary equation.
export async function graphProfile(project, part) {
  const eng = new Engine(),
    n = 1536;
  const b = await build(eng, null, programText(part.display, part.defs), { unit: part.unit });
  try {
    const bars = part.tone?.bars ?? Math.max(1, (16 * part.unit * (project.bpm ?? 120)) / 240);
    const lanes = eng.evalLayers(
      b.h,
      Float64Array.from({ length: n }, (_, i) => (16 * (i + 0.5)) / n - 8),
    );
    const rack = part.tone?.rack ?? [];
    function scan(k) {
      const seq = [];
      const ratio = rack[k] && !rack[k].directHz ? carrier(rack[k].instrument) : 1;
      let last,
        held = 0,
        moving = 0;
      for (let i = 0; i < n; i++) {
        const y = lanes[k][i];
        if (!audible(y, ymaxOf(b.view), b.view[2])) {
          last = undefined;
          continue;
        }
        const pitch = 69 + 12 * Math.log2(freqOf(y) / ratio / 440);
        if (last == null || (k === 0 && Math.abs(last - pitch) > 1.05))
          seq.push([Math.round((i * 16 * bars) / n), Math.round(pitch)]);
        else if (Math.abs(last - pitch) > 0.015) moving++;
        held++;
        last = pitch;
      }
      return { seq, held, moving };
    }
    const { seq, held, moving } = scan(0);
    const voices = rack.map((v, i) => ({ ...v, i })).slice(1);
    const low = voices.filter((v) => carrier(v.instrument) === 2);
    const kick = low.find((v) => v.instrument === 'kick') ?? low[0];
    const saw = low.find((v) => v.instrument === 'rawSaw');
    const bass = kick ? scan(kick.i) : { seq: [], held: 0 };
    const onsets = new Set(bass.seq.map((v) => v[0]));
    const traits = {
      density: unit(seq.length / (8 * bars)),
      silence: unit(1 - held / n),
      leadColor: rack[0]?.instrument ?? part.wave ?? 'plain',
      offbeat: unit(seq.filter(([t]) => t % 4).length / Math.max(1, seq.length)),
      overlap: unit(seq.filter(([t]) => onsets.has(t)).length / Math.max(1, onsets.size)),
      lowDensity: unit(onsets.size / (8 * bars)),
      lowTail: unit(bass.held / n),
      sawLevel: Number(!!saw),
      grit: saw?.drive ?? kick?.distortion ?? kick?.drive ?? 0,
      kickDrive: kick?.drive ?? 0,
      delay: rack[0]?.delay ?? 0,
      continuous: unit(moving / Math.max(1, held)),
    };
    const first = seq.filter(([t]) => t < 16);
    let common = 0,
      changed = 0;
    for (let i = 1; i < Math.round(bars); i++) {
      const row = seq.filter(([t]) => Math.floor(t / 16) === i);
      const hits = first.filter(([t, p]) => row.some(([s, q]) => s % 16 === t && p === q)).length;
      common += (2 * hits) / Math.max(1, first.length + row.length);
      changed += Number(hits !== row.length || hits !== first.length);
    }
    traits.recall = unit(common / Math.max(1, Math.round(bars) - 1));
    traits.variation = unit(changed / Math.max(1, Math.round(bars) - 1));
    return { project: project.id, part: part.id, pattern: signature(seq), traits };
  } finally {
    eng.release(b.h);
  }
}

export async function graphRows(project, version) {
  version = 'v1:' + version;
  const store = indexStore();
  const match = store
    .prepare('SELECT traits FROM graphs WHERE project=? AND version=?')
    .get(project, version);
  if (match) return JSON.parse(match.traits);
  const p = await getProject(project),
    rows = [];
  for (const part of p.parts) {
    if (!part.display) continue;
    try {
      rows.push(await graphProfile(p, part));
    } catch {
      /* A legacy part cannot block indexing other active parts. */
    }
  }
  store.prepare('INSERT OR REPLACE INTO graphs VALUES(?,?,?)').run(project, version, JSON.stringify(rows));
  return rows;
}
