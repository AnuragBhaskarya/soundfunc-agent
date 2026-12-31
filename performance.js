import { roomReturn } from './space-return.js';
import { Engine, build, SR, F_BASE, K_EXP, F_MIN, F_MAX } from './engine.js';
import { programText } from './program.js';
import { carrier, graphPitches, mixRack } from './rack.js';

const frequency = (midi) => 440 * 2 ** ((midi - 69) / 12);
const lengthOf = (score) => Math.round((score.bars * 240 * SR) / score.bpm);

export function offsetMs(track, at, ms = 0) {
  return (
    ms + (Math.abs(at * 4 - Math.round(at * 4)) < 1e-7 && Math.round(at * 4) % 2 ? (track.swingMs ?? 0) : 0)
  );
}

function schedule(score, track) {
  const result = [];
  const beat = (60 * SR) / score.bpm;
  const ratio = carrier(track.instrument);
  for (const [at, length, midi, velocity, ms = 0, bend = 0] of track.notes) {
    const start = Math.round(at * beat + (offsetMs(track, at, ms) * SR) / 1000);
    const end = Math.round((at + length) * beat + (offsetMs(track, at, ms) * SR) / 1000);
    const previous = result.at(-1);
    const error = (message) => {
      throw new Error(track.id + ' at beat ' + at + ' — ' + message);
    };
    if (at < 0 || !Number.isInteger(velocity) || velocity < 1 || velocity > 127 || Math.abs(ms) > 250)
      error('Use a nonnegative beat, velocity 1–127 and offset within 250 ms.');
    if (start < 0 || end > lengthOf(score) || end - start < SR * 0.005)
      error('Keep notes inside the loop and at least 5 ms long.');
    if (previous?.end > start) error('Order notes by onset and split overlaps across tracks.');
    if (
      frequency(Math.min(midi, midi + bend)) * ratio < F_MIN ||
      frequency(Math.max(midi, midi + bend)) * ratio > F_MAX
    )
      error('Pitch outside this instrument’s graph range.');
    // The last sample of a release is already zero. Mark it as a closed
    // gate so consecutive notes of identical pitch retrigger in the graph.
    if (!track.connected && !track.legato && previous?.end === start) previous.end--;
    result.push({ start, end, midi, velocity, bend });
  }
  return result;
}

export function validateTiming(score) {
  if (new Set(score.tracks.map((t) => t.id)).size !== score.tracks.length)
    throw new Error('Use unique track ids.');
  for (const track of score.tracks) schedule(score, track);
}

// Pitch belongs to the score. The rack only receives the final oscillator
// frequency, including the kick transient, so changes to y change the sound.
function channel(track, score) {
  const { instrument, gainDb, drive, movement, delay, notes } = track;
  // Legato notes share one gate, so only the first of each phrase has a velocity.
  const gates = schedule(score, track);
  const heard = track.legato ? notes.filter((_, i) => gates[i].start !== gates[i - 1]?.end) : notes;
  const mix = { instrument, gainDb, drive, movement, delay, velocities: heard.map((n) => n[3]) };
  for (const key of [
    'stepTrace', 'partials', 'partialsByNote', 'levelCurve', 'automation', 'room', 'pan', 'rebound',
    'attackMs',
    'releaseMs',
    'cutoff',
    'duck',
    'delayBeats',
    'decay',
    'distortion',
    'shape',
    'splitHz',
    'tailDrive',
    'oversample',
  ])
    if (track[key] !== undefined) mix[key] = track[key];
  // Retain attacks and pitch-specific colors without drawing a hole in a slide.
  // Fractions keep the attacks aligned when the player changes tempo.
  if (track.connected && !track.legato) {
    const frames = lengthOf(score);
    mix.retrigger = gates.flatMap(({start}, i) =>
      i && start === gates[i - 1].end ? [start / frames] : []);
  }
  if (instrument === 'kick') mix.graphSweep = true;
  return mix;
}

export const glideShapes = ['linear', 'smooth', 'late', 'early'];
function curve(p, shape) {
  if (shape === 'smooth') return (1 - Math.cos(Math.PI * p)) / 2;
  if (shape === 'late') return p ** 4;
  if (shape === 'early') return 1 - (1 - p) ** 4;
  return p;
}

export function nativePitches(score, frames = lengthOf(score)) {
  return score.tracks.map((track) => {
    const lane = new Float64Array(Math.min(frames, lengthOf(score)));
    const { scoop = 0, snapMs = 30, vibrato = 0, rate = 6, arc = 0, glide } = track;
    const sweep = track.instrument === 'kick' ? (track.sweep ?? 1) : 0;
    const ratio = carrier(track.instrument);
    for (const { start, end, midi, bend } of schedule(score, track)) {
      if (start >= lane.length) break;
      if (!track.drift && !track.orbit && !bend && !scoop && !vibrato && !arc && !sweep) {
        lane.fill(frequency(midi), start, end);
        continue;
      }
      for (let i = start; i < Math.min(lane.length, end); i++) {
        const s = (i - start) / SR,
          p = (i - start) / (end - start);
        let pitch = midi + bend * curve(p, glide);
        if (scoop) pitch += scoop * Math.exp((-1000 * s) / snapMs);
        if (vibrato)
          pitch +=
            vibrato *
            Math.sin(2 * Math.PI * rate * s) *
            (track.vibratoRise ? Math.min(1, s / track.vibratoRise) : 1);
        if (track.drift) {
          const { from, bend } = track.drift;
          pitch += (bend * Math.max(0, i / lengthOf(score) - from)) / (1 - from);
        }
        if (arc) pitch += arc * Math.sin(Math.PI * p);
        if (track.orbit) {
          const { period, shape, phase, depth } = track.orbit;
          const time =
            (i / lengthOf(score)) * score.bars * 4 * { half: 2, beat: 1, pair: 0.5 }[period] + phase;
          const c = time % 1;
          const wave =
            shape === 'mirror'
              ? Math.sin((Math.PI * c) / 2) * Math.cos(Math.PI * c)
              : shape === 'coil'
                ? Math.sin(2 * Math.PI * c) * (1 - 0.65 * c)
                : Math.sin(Math.PI * c) ** 2;
          pitch += depth * (1 - 2 * (Math.floor(time / 2) % 2)) * wave;
        }
        const f = frequency(pitch) * (1 + sweep * (5.4 * Math.exp(-135 * s) + 0.56 * Math.exp(-27 * s)));
        if (!(f * ratio >= F_MIN && f * ratio <= F_MAX))
          throw new Error(
            track.id + ' — pitch curve outside the graph range. Reduce the depth or transpose.',
          );
        lane[i] = f;
      }
    }
    return lane;
  });
}

/** One group of lanes, still pushed down by a kick that is not heard. */
export function playGroup(score, ids) {
  const rack = score.tracks.map(t => channel(t, score)), picked = score.tracks.map(t => ids.includes(t.id));
  let data, send, side, pump;
  mixRack(nativePitches(score), rack, score.bars, true, true, (j, stem, duck, amount) => {
    data ??= new Float32Array(stem.length); send ??= new Float32Array(stem.length); side ??= new Float32Array(stem.length); pump = duck;
    if (picked[j]) for (let i = 0; i < stem.length; i++) { data[i] += stem[i] * (1 - amount * duck[i]); send[i] += (rack[j].room ?? 0) * stem[i]; }
  });
  roomReturn(send, data, side, pump, true);
  return data;
}

export function playNative(score, lanes = nativePitches(score)) {
  return mixRack(lanes, score.tracks.map(t => channel(t, score)), score.bars, true, score.linear);
}

// Fold exact repeats only. Even one sample of human timing prevents a fold.
// Accents may change on each pass because the mixer reads them per attack.
function cycle(events, frames) {
  for (let repeats = events.length; repeats > 1; repeats--) {
    if (events.length % repeats || frames % repeats) continue;
    const count = events.length / repeats,
      period = frames / repeats;
    if (events[count - 1].end > period) continue;
    if (
      events.every(({ start, end, midi, bend }, i) => {
        const a = events[i % count],
          shift = Math.floor(i / count) * period;
        return start === a.start + shift && end === a.end + shift && midi === a.midi && bend === a.bend;
      })
    )
      return { events: events.slice(0, count), period };
  }
  return { events };
}

function glideFormula(p, shape) {
  if (shape === 'smooth') return '(1-cos(pi*' + p + '))/2';
  if (shape === 'late') return p + '^4';
  if (shape === 'early') return '(1-(1-' + p + ')^4)';
  return p;
}

export function translate(score) {
  const frames = lengthOf(score);
  const defs = [
    ['t', score.tracks.some(t => t.connected || t.legato) ? 'mod(floor((x+8)*' + frames + '/16+0.5),' + frames + ')' : 'floor((x+8)*' + frames + '/16+0.5)'],
    ['P(m)', '(ln(440/' + F_BASE + ')+(m-69)*ln(2)/12)/' + K_EXP],
  ];
  // Detuned doubles and held chords often share an entire gate schedule.
  // Reuse identical tables without rounding event times or pitches.
  const shared = new Map();
  function define(name, expression) {
    if (shared.has(expression)) return shared.get(expression);
    shared.set(expression, name);
    defs.push([name, expression]);
    return name;
  }
  const lanes = score.tracks.map((track, j) => {
    const { events, period } = cycle(schedule(score, track), frames);
    const clock = period ? 'q' + j : 't';
    if (period) defs.push([clock, 'mod(t,' + period + ')']);
    // Select the upcoming event until its end. A negative age is a rest.
    const table = (map, fallback) => {
      const values = events.map(map);
      if (fallback === undefined && values.every((v) => v === values[0])) return String(values[0]);
      const terms = [];
      events.forEach(({ end }, i) => {
        if (values[i] !== values[i + 1]) terms.push(clock + '<' + end, values[i]);
      });
      if (fallback === undefined) fallback = terms.splice(-2)[1];
      return 'piecewise(' + terms.join(',') + ',' + fallback + ')';
    };
    const age = define('abcdfghj'[j], '(' + clock + '-' + table((n) => n.start, '0/0') + ')/' + SR);
    const param = (prefix, fn) => {
      const expr = table(fn);
      if (!expr.startsWith('piecewise')) return expr;
      return define(prefix + j, expr);
    };
    const transpose = carrier(track.instrument) === 2 ? 12 : 0;
    let midi = param('N', (n) => n.midi + transpose);
    const bend = param('B', (n) => n.bend);
    if (bend !== '0' || track.arc) {
      const length = param('L', (n) => n.end - n.start);
      const phase = define('r' + j, age + '*' + SR + '/' + length);
      if (bend !== '0') midi += '+(' + bend + ')*' + glideFormula(phase, track.glide);
      if (track.arc) midi += '+(' + track.arc + ')*sin(pi*' + phase + ')';
    }
    if (track.scoop) midi += '+(' + track.scoop + ')*exp(-1000*' + age + '/' + (track.snapMs ?? 30) + ')';
    if (track.vibrato) midi += '+' + track.vibrato + '*sin(2*pi*' + (track.rate ?? 6) + '*' + age + ')';
    if (track.vibrato && track.vibratoRise) midi += '*min(1,' + age + '/' + track.vibratoRise + ')';
    if (track.drift) {
      const { from, bend } = track.drift;
      midi += '+(' + bend + ')*max(0,t/' + frames + '-' + from + ')/(1-' + from + ')';
    }
    if (track.orbit) {
      const { period, shape, phase, depth } = track.orbit;
      const rate = score.bars * 4 * { half: 2, beat: 1, pair: 0.5 }[period];
      const c = 'C' + j,
        o = 'O' + j;
      defs.push([o, 't/' + frames + '*' + rate + '+' + phase], [c, 'mod(' + o + ',1)']);
      const wave =
        shape === 'mirror'
          ? 'sin(pi*' + c + '/2)*cos(pi*' + c + ')'
          : shape === 'coil'
            ? 'sin(2*pi*' + c + ')*(1-0.65*' + c + ')'
            : 'sin(pi*' + c + ')^2';
      midi += '+' + depth + '*(1-2*mod(floor(' + o + '/2),2))*' + wave;
    }
    let y = 'P(' + midi + ')';
    if (track.instrument === 'kick' && track.sweep !== 0)
      y += '+ln(1+' + (track.sweep ?? 1) + '*(5.4*exp(-135*' + age + ')+0.56*exp(-27*' + age + ')))/' + K_EXP;
    return 'piecewise(' + age + '>=0,' + y + ',0/0)';
  });
  return {
    id: 'drop',
    label: 'Drop',
    unit: (15 * score.bars) / score.bpm,
    display: lanes[0],
    defs: [...lanes.slice(1).map((lane, i) => ['y' + (i + 2), lane]), ...defs],
    tone: { bars: score.bars, ...(score.linear && { linear: score.linear }), rack: score.tracks.map(t => channel(t, score)) },
  };
}

// Recompile the actual serialized program. Compare every gate, pitch and
// output sample, including rests, delay taps and the end of the loop.
export async function compare(score, part = translate(score)) {
  const engine = new Engine();
  const built = await build(engine, null, programText(part.display, part.defs), { unit: part.unit });
  try {
    const expected = nativePitches(score);
    const actual = graphPitches(engine, built.h, built.unit, part.tone.rack);
    if (expected.length !== actual.length || expected[0].length !== actual[0].length)
      throw new Error('Translated length or lane count changed.');
    let gateErrors = 0,
      maxCents = 0,
      maxDelta = 0,
      peak = 0,
      power = 0;
    for (const [j, lane] of expected.entries()) {
      for (let i = 0; i < lane.length; i++) {
        const a = lane[i],
          b = actual[j][i];
        if (!!a !== !!b) gateErrors++;
        else if (a) maxCents = Math.max(maxCents, Math.abs(1200 * Math.log2(a / b)));
      }
    }
    const { data: native, side: nativeSide } = playNative(score, expected);
    const { data: graph, side } = mixRack(actual, part.tone.rack, part.tone.bars, true, part.tone.linear);
    for (let i = 0; i < native.length; i++) {
      peak = Math.max(peak, Math.abs(graph[i]) + Math.abs(side?.[i] ?? 0));
      power += graph[i] ** 2;
      maxDelta = Math.max(maxDelta, Math.abs(native[i] - graph[i]) + Math.abs((side?.[i] ?? 0) - (nativeSide?.[i] ?? 0)));
    }
    if (!(peak > 0 && peak < 1 && gateErrors === 0 && maxCents < 0.001 && maxDelta < 0.00001))
      throw new Error('Translation failed ' + JSON.stringify({ gateErrors, maxCents, maxDelta, peak }));
    return {
      part,
      lanes: actual,
      native,
      graph,
      report: {
        frames: native.length,
        gateErrors,
        maxCents,
        maxDelta,
        peak,
        rms: Math.sqrt(power / native.length),
      },
    };
  } finally {
    engine.release(built.h);
  }
}
