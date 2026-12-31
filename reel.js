// Sequenced videos: "hook" (simple graphs, then the song) and "stems" (the
// lead first, every other instrument alone, then together). One plan feeds the browser and the CLI.
import { Engine, SR, build, audible, freqOf, ymaxOf } from './engine.js';
import { compileProgram, programText } from './program.js';
import { FRAME, lockUnit } from './video-timing.js';

const db = (n) => 10 ** (n / 20);
const LAYER = /^y[2-9]$/;

// Every hook gets at least this long to cross the screen, whatever the tempo.
// It is rounded up to an even number of beats, so cuts still land on the pulse.
export const HOOK_SECONDS = 3;
export const hookBeats = (beat, asked = 0) => Math.max(asked, 2 * Math.ceil(HOOK_SECONDS / beat / 2 - 1e-6));
// `fill` fits a drawn shape to the graph instead of the usual headroom.
const HEART = '2*abs(x/8)^(2/3)';
export const HOOKS = [
  { id: 'line', label: 'Straight line', src: 'x' },
  { id: 'wave', label: 'Sine wave', src: '2*sin(x)+1' },
  { id: 'chirp', label: 'Speeding wave', src: '2*sin(x^2/4)+1' },
  { id: 'tan', label: 'Tangent', src: 'tan(x^3/20)' },
  { id: 'stairs', label: 'Staircase', src: 'floor(x)/2+1.6' },
  { id: 'heart', label: 'Heart', fill: 1.08, even: true,
    src: `${HEART}+2*sqrt(1-(x/8)^2); y2=${HEART}-2*sqrt(1-(x/8)^2)` },
];
export const DEFAULT_HOOKS = ['line', 'tan', 'heart'];

// ---------------------------------------------------------------- Instruments

const NAMES = {
  kick: 'KICK', clap: 'CLAP', hat: 'HI-HAT', rim: 'RIM', cowbell: 'COWBELL', bell: 'BELL', pluck: 'PLUCK',
  808: '808 BASS', sub: 'SUB BASS', reese: 'REESE BASS', reverseBass: 'REVERSE BASS', gliss: 'GLIDE LEAD', reed: 'SYNTH LEAD',
};
// A written track ID is only a better name when it is a word viewers know.
const WORDS = [
  [/guitar/, 'GUITAR'], [/snare/, 'SNARE'], [/piano|keys/, 'PIANO'], [/string/, 'STRINGS'], [/organ/, 'ORGAN'],
  [/brass|horn/, 'BRASS'], [/flute/, 'FLUTE'], [/choir|vocal|voice/, 'VOCAL'], [/chord|pad/, 'CHORDS'], [/whistle/, 'WHISTLE'],
  [/^bass/, 'BASS'], [/lead|riff|melody|hook/, 'LEAD'],
];
// Playing order of the solos: tunes people recognise, their backing, then the
// beat. Hats and ticks say nothing alone, so they only play in the full mix.
const BACKING = /CHORD|STRING|PAD/, KICK = /KICK/, LOW = /BASS|808/, SNARE = /SNARE|CLAP/, UNNAMED = /^LAYER/, FILLER = /HAT|RIM|TICK/;
const ORDER = [BACKING, KICK, LOW, SNARE, UNNAMED, FILLER];
const rank = (name) => 1 + ORDER.findIndex((r) => r.test(name));
// What stays when there is no room for everything. Tunes match none of ORDER.
const KEEP = [KICK, LOW, { test: (name) => !rank(name) }, SNARE, BACKING, UNNAMED];
const MAX_STEMS = 4, STEM_SECONDS = 16.5;

const laneYs = (cur, i) => (i ? cur.curve.extraYs[i - 1] : cur.curve.ys);
function medianHz(cur, i) {
  const hz = laneYs(cur, i).filter((y) => audible(y, ymaxOf(cur.view), cur.view[2])).map(freqOf).sort((a, b) => a - b);
  return hz.length ? hz[hz.length >> 1] : 0;
}

/** Lanes sharing a name (a guitar chord, doubled leads) count as one instrument. */
export function stemGroups(cur, tracks) {
  const rack = cur.tone?.rack;
  const groups = new Map();
  for (let i = 0; i <= cur.curve.extraYs.length; i++) {
    const hz = medianHz(cur, i);
    if (!hz) continue;
    const instrument = rack?.[i]?.instrument;
    const word = WORDS.find(([r]) => r.test(tracks?.[i]?.id ?? ''))?.[1];
    const name = word ?? NAMES[instrument] ??
      (instrument === 'rawSaw' ? (hz < 280 ? 'SAW BASS' : 'SAW LEAD') : hz < 160 ? 'BASS' : i ? 'LAYER ' + (i + 1) : 'MELODY');
    if (!groups.has(name)) groups.set(name, { name, lanes: [] });
    groups.get(name).lanes.push(i);
  }
  // The first lane carries the tune people know, so it always opens.
  return [...groups.values()].sort((a, b) => b.lanes.includes(0) - a.lanes.includes(0) || rank(a.name) - rank(b.name));
}

/**
 * The solos of a stems video with their length in bars. The lead opens with its
 * phrase, then only the instruments that hold a viewer, within STEM_SECONDS.
 */
export function pickStems(groups, bars, bar, stemBars = 0) {
  const fit = (seconds) => Math.min(bars, stemBars || ([4, 2, 1].find((n) => n <= bars && n * bar <= seconds) ?? 1));
  const [lead, ...others] = groups;
  const size = fit(4), picked = [{ ...lead, size: fit(6.6) }];
  const keep = (g) => KEEP.findIndex((r) => r.test(g.name));
  let seconds = picked[0].size * bar;
  for (const g of others.filter((g) => !FILLER.test(g.name)).sort((a, b) => keep(a) - keep(b))) {
    // One solo after the lead always fits, however slow the song.
    if (picked.length >= MAX_STEMS || (picked.length > 1 && seconds + size * bar > STEM_SECONDS)) break;
    picked.push({ ...g, size });
    seconds += size * bar;
  }
  return picked.sort((a, b) => (b.name === lead.name) - (a.name === lead.name) || rank(a.name) - rank(b.name));
}

/** The beat drop is where the drums play. A song without named drums drops with its bass. */
export function dropParts(names) {
  const drums = names.map((list) => list.some((n) => KICK.test(n) || SNARE.test(n)));
  return drums.includes(true) ? drums : names.map((list) => list.length > 1 && list.some((n) => LOW.test(n)));
}

// Keep only the lines this instrument needs. Its graph stays exactly where it
// will be in the full song because the view is shared.
function stemCur(engine, cur, lanes) {
  const base = (lhs) => lhs.replace(/\(.*$/, '').trim();
  const layers = cur.defs.filter(([lhs]) => LAYER.test(lhs)).sort(([a], [b]) => a.localeCompare(b));
  const sources = lanes.map((i) => (i ? layers[i - 1][1] : cur.display));
  const need = new Set(['sfLow']);
  const queue = [...sources];
  while (queue.length) {
    for (const word of queue.pop().match(/[\p{L}_][\p{L}\p{N}_]*/gu) ?? []) {
      const def = cur.defs.find(([lhs]) => base(lhs) === word);
      if (def && !need.has(word)) { need.add(word); queue.push(def[1]); }
    }
  }
  if ([...need].some((name) => LAYER.test(name))) return cur; // Layers defined from each other.
  const defs = [
    ...sources.slice(1).map((src, i) => ['y' + (i + 2), src]),
    ...cur.defs.filter(([lhs]) => need.has(base(lhs))),
  ];
  const src = programText(sources[0], defs);
  const prog = compileProgram(src);
  const h = engine.compile(prog.compiled, cur.domain);
  return {
    ...cur, src, h, display: prog.display, defs: prog.defs, curve: engine.curve(h), _curveCache: null,
    tone: cur.tone?.rack && { ...cur.tone, rack: lanes.map((i) => cur.tone.rack[i]) },
  };
}

// ---------------------------------------------------------------- Sound

// Loudness of the sounding parts only, so sparse hits are not over-boosted.
function activeRms(data, from = 0, to = data.length) {
  const size = Math.round(0.05 * SR), power = [];
  for (let i = from; i < to; i += size) {
    let sum = 0;
    const end = Math.min(to, i + size);
    for (let j = i; j < end; j++) sum += data[j] ** 2;
    power.push(sum / (end - i));
  }
  const gate = Math.max(...power) * 0.01;
  const heard = power.filter((p) => p > gate);
  return heard.length ? Math.sqrt(heard.reduce((a, b) => a + b) / heard.length) : 0;
}
function levelTo(loop, target, maxDb) {
  let peak = 0;
  for (let i = 0; i < loop.data.length; i++) peak = Math.max(peak, Math.abs(loop.data[i]) + Math.abs(loop.side?.[i] ?? 0));
  const rms = activeRms(loop.data);
  return rms ? Math.min(target / rms, db(maxDb), 0.89 / peak) : 1;
}

/** Compiles a saved project part into a section for `buildReel`. */
export async function songPart({ display, defs, unit, bars, wave, space, tone, tracks }) {
  const engine = new Engine();
  const src = programText(display, defs ?? []);
  const b = await build(engine, null, src, { unit });
  return { cur: { ...b, src, bars, space, curve: engine.curve(b.h) }, wave, space, tone, tracks };
}

/**
 * Plans the whole reel. `render(job)` returns one loop from studioLoop.
 * `parts` lists the song's sections in playing order, each repeated `passes`
 * times or by its own entry in `repeats`. Without it the open track is the song.
 * `flow` joins the last hook to the song. They share one scale and play as one
 * take, so lines that meet at a cut carry straight on.
 * Only scenes marked `drop` shake or invert: never a hook, a melody or a solo.
 * Every scene is a whole number of video frames, so its cuts are exact.
 */
export async function buildReel({
  mode, cur: song, wave, space, tone, parts, passes = 2, repeats, render, tracks,
  hooks = DEFAULT_HOOKS, tease = true, teaseBars = 0, flow = false, phrase = false, silence = 0, meme, stemBars = 0, names, bpmLabel = '',
}) {
  const engine = new Engine();
  const sections = [];
  for (const [i, p] of (parts ?? [{ cur: song, wave, space, tone, tracks }]).entries()) {
    const bars = Math.max(1, Math.round(p.cur.bars));
    const unit = lockUnit(p.cur.unit, bars);
    const cur = { ...p.cur, unit, tone: p.tone };
    cur.h = engine.compile(cur.src, cur.domain);
    const job = { src: cur.src, unit, bars: p.cur.bars, wave: p.wave, space: p.space, tone: p.tone };
    const loop = await render(job);
    sections.push({ cur, bars, job, loop, tone: p.tone, groups: stemGroups(cur, p.tracks), times: repeats?.[i] ?? passes });
  }
  dropParts(sections.map((s) => s.groups.map((g) => g.name))).forEach((drop, i) => { sections[i].drop = drop && !flow; });
  const hasDrop = sections.some((s) => s.drop);
  // Solo from the fullest section. It has every instrument.
  const main = sections.reduce((a, b) => (b.groups.length > a.groups.length ? b : a));
  const { cur, bars, job, loop } = main;
  const length = loop.data.length, bar = length / bars, beat = bar / 4;
  const target = activeRms(loop.data);
  const groups = (mode === 'stems' ? pickStems(main.groups, bars, bar / SR, stemBars) : main.groups)
    .map((g, i) => ({ ...g, label: names?.[i]?.trim() || g.name }));

  const scenes = [], clips = [];
  let at = 0;
  function add(scene, clip) {
    const start = at;
    at += clip.length;
    scenes.push({ ...scene, start, end: at });
    clips.push({ start, ...clip });
  }
  const solo = async (group, s = main) => render({ ...s.job, muted: Array.from({ length: 1 + s.cur.curve.extraYs.length }, (_, i) => !group.lanes.includes(i)) });
  // Start on the first beat where the instrument is already playing, in a
  // window with most of its notes. No solo then opens on a rest.
  function entry(data, size) {
    const windows = [];
    const energy = (from, n) => {
      let sum = 0;
      for (let i = Math.round(from); i < from + n; i++) sum += data[i] ** 2;
      return sum;
    };
    for (let from = 0; from + size * bar <= length + 1; from += beat) {
      windows.push({ from, all: energy(from, size * bar), start: energy(from, 0.06 * SR) / (0.06 * SR) });
    }
    const most = Math.max(...windows.map((w) => w.all));
    const full = windows.filter((w) => w.all >= most / 2);
    return Math.round((full.find((w) => w.start > most / (size * bar) / 4) ?? full[0]).from);
  }
  // The tune has just played alone, so a quiet intro would only delay the drop.
  const toDrop = () => { if (hasDrop) sections.splice(0, sections.findIndex((s) => s.drop)); };
  const quiet = (seconds) => Math.max(1, Math.round(seconds * SR / FRAME)) * FRAME;

  if (mode === 'stems') {
    if (main.groups.length < 2) throw new Error('Stems need a track with at least two instruments.');
    // A few at a time keeps phones and small laptops responsive.
    for (let i = 0; i < groups.length; i += 3) {
      const batch = groups.slice(i, i + 3);
      const loops = await Promise.all(batch.map((group) => solo(group)));
      for (const [j, group] of batch.entries()) {
        const { size } = group, from = entry(loops[j].data, size);
        add({ cur: stemCur(engine, cur, group.lanes), loop: loops[j], from, part: { box: group.label } },
          { loop: loops[j], from, length: size * bar, gain: levelTo(loops[j], target * db(-3), 18), cut: true });
      }
    }
    toDrop();
  } else if (mode === 'hook') {
    for (const id of hooks) {
      // A saved graph comes in whole. The built-in ones are picked by name.
      const hook = id.src ? id : HOOKS.find((h) => h.id === id);
      if (!hook) throw new Error('Unknown hook ' + id);
      const samples = quiet(hookBeats(beat / SR, hook.beats) * beat / SR);
      const hookUnit = samples / (16 * SR);
      const b = await build(engine, null, hook.src, { unit: hookUnit });
      const curve = engine.curve(b.h);
      if (hook.fill) {
        let lo = 0, hi = 0;
        for (const ys of [curve.ys, ...curve.extraYs]) for (const y of ys) if (y < lo) lo = y; else if (y > hi) hi = y;
        const s = 1506 / (hook.fill * (hi - lo));
        b.view = [s, 1648 + (lo + hi) / 2 * s];
      }
      const voice = await render({ src: hook.src, unit: hookUnit, bars: 4, wave: 'raw' });
      add({ cur: { ...b, src: hook.src, bars: 4, curve, even: hook.even }, loop: voice, from: 0, part: '' },
        { loop: voice, from: 0, length: samples, gain: levelTo(voice, target * db(-6), 6), cut: true });
    }
    // A song that already opens on one instrument is its own teaser.
    const lead = sections[0].groups.length > 1 && groups[0];
    if (tease && lead && phrase) {
      // Parts of one phrase share one melody. Its first bars play in order, before the drop has to wait too long.
      const opening = [], enough = teaseBars || 4;
      for (let i = 0, bars = 0; i < sections.length && bars < enough; bars += sections[i++].bars) opening.push(sections[i]);
      const voices = await Promise.all(opening.map((s) => solo(s.groups[0], s)));
      // A singer breathes. Where that leaves a hole, the chords play along.
      const chords = opening.map((s) => s.groups.find((g, i) => i && /CHORD|STAB|PAD|KEYS|SYNTH/.test(g.name)));
      const holes = voices.some((v) => restIn(v.data) > SR / 2);
      for (const [i, s] of opening.entries()) {
        const lanes = [...s.groups[0].lanes, ...(holes && chords[i] ? chords[i].lanes : [])];
        const voice = lanes.length > s.groups[0].lanes.length ? await solo({ lanes }, s) : voices[i];
        add({ cur: stemCur(engine, s.cur, lanes), loop: voice, from: 0, part: bpmLabel },
          { loop: voice, from: 0, length: voice.data.length, gain: levelTo(voice, target * db(-5), 9), cut: true });
      }
      toDrop();
    } else if (tease && lead) {
      const size = Math.min(bars, teaseBars) || ([4, 2, 1].find((n) => n <= bars && n * bar <= 4.6 * SR) ?? 1);
      const voice = await solo(lead);
      add({ cur: stemCur(engine, cur, lead.lanes), loop: voice, from: 0, part: bpmLabel },
        { loop: voice, from: 0, length: size * bar, gain: levelTo(voice, target * db(-5), 9), cut: true });
      toDrop();
    }
    if (meme) add({ meme }, { loop: meme.sound, from: 0, length: quiet(meme.seconds), gain: meme.sound ? levelTo(meme.sound, target, 6) : 1, cut: true });
    // The full wall of math appears in silence, then the beat lands.
    if (silence) add({ cur: sections[0].cur, loop: sections[0].loop, from: 0, part: bpmLabel, still: true }, { length: quiet(silence * beat / SR) });
  } else throw new Error('Unknown video mode ' + mode);

  // A wrapped loop starts with the echo of its own ending. The song has not
  // played yet, so its very first pass begins dry.
  const [opening] = sections;
  const dry = opening.tone?.rack && opening.tone.wrap !== false
    ? await render({ ...opening.job, tone: { ...opening.tone, wrap: false } }) : null;
  const first = dry && {
    data: join(dry.data, opening.loop.data), ...(opening.loop.side && { side: join(dry.side, opening.loop.side) }),
  };
  // Halves of one phrase take turns: A B A B. Other parts finish their passes first: A A B B.
  const order = phrase ? Array.from({ length: Math.max(...sections.map((s) => s.times)) }, () => sections).flat() : sections;
  for (const [turn, s] of order.entries()) {
    const start = at, n = s.loop.data.length;
    for (let pass = 0; pass < (phrase ? 1 : s.times); pass++, at += n) {
      clips.push({ start: at, loop: (!turn && !pass && first) || s.loop, from: 0, length: n, gain: 1 });
    }
    scenes.push({ cur: s.cur, loop: s.loop, from: 0, part: mode === 'stems' && (s.drop || !hasDrop) ? { box: 'ALL TOGETHER' } : bpmLabel, drop: s.drop, start, end: at });
  }

  if (flow) {
    if (mode !== 'hook' || !hooks.length || scenes.length !== hooks.length + sections.length) throw new Error('A flow needs a hook that runs straight into the song.');
    if (sections.some((s) => s.job.tone || s.job.space || (s.job.wave ?? 'raw') !== 'raw')) throw new Error('A flow needs plain graph lines.');
    const joined = scenes.slice(hooks.length - 1), links = clips.splice(hooks.length - 1);
    const curves = joined.map((s) => s.cur.curve);
    const lanes = [0, ...curves[0].extraYs.keys()].map((_, i) => curves.flatMap((c) => Array.from(i ? c.extraYs[i - 1] ?? [] : c.ys)));
    const view = engine.autoView(joined[0].cur.h, lanes);
    for (const s of joined) s.cur = { ...s.cur, view, _curveCache: null };
    const take = { data: engine.chain(links.map((c) => ({ h: joined.find((s) => c.start >= s.start && c.start < s.end).cur.h, n: c.length })), view) };
    const gain = levelTo(take, target, 6), level = gain * activeRms(take.data);
    // Stacked lines peak early, so the hooks before them follow the level they reach.
    for (const c of clips) c.gain = levelTo(c.loop, level * db(-1), 6);
    clips.push({ start: links[0].start, loop: take, from: 0, length: take.data.length, gain, cut: true });
  }

  const data = new Float32Array(at);
  const side = clips.some((c) => c.loop?.side) ? new Float32Array(at) : null;
  // Leaves room for the peaks AAC adds.
  const ceiling = 0.84;
  let peak = ceiling;
  for (const { start, loop: src, from, length: n, gain, cut } of clips) {
    if (!src) continue;
    for (let i = 0; i < n; i++) {
      const fade = cut ? Math.min(1, (i + 1) / 48, (n - i) / 288) : 1;
      const j = from + i;
      data[start + i] = (src.data[j] ?? 0) * gain * fade;
      if (src.side) side[start + i] = (src.side[j] ?? 0) * gain * fade;
      peak = Math.max(peak, Math.abs(data[start + i]) + Math.abs(side?.[start + i] ?? 0));
    }
  }
  if (peak > ceiling) for (let i = 0; i < at; i++) { data[i] *= ceiling / peak; if (side) side[i] *= ceiling / peak; }
  return {
    data, ...(side && { side }),
    reel: {
      engine, scenes,
      // Authorizes exactly this sequence on the hosted studio.
      spec: [mode, passes, ...(mode === 'hook' ? [hooks, tease, silence, !!meme, ...(flow ? ['flow'] : []), ...(phrase ? ['phrase'] : [])] : [stemBars, groups.map((g) => g.label)]),
        sections.map((s) => [s.job.src, s.job.unit, s.times])],
    },
  };
}

// The longest stretch in samples where nothing can be heard.
function restIn(data) {
  let most = 0, run = 0;
  for (let i = 0; i < data.length; i++) { run = Math.abs(data[i]) < .004 ? run + 1 : 0; if (run > most) most = run; }
  return most;
}

// The two renders only differ in early tails. Cross over in the middle.
function join(a, b) {
  const out = b.slice(), mid = out.length >> 1, fade = 480;
  for (let i = 0; i < mid + fade; i++) {
    const mix = i < mid ? 0 : (i - mid) / fade;
    out[i] = a[i] * (1 - mix) + b[i] * mix;
  }
  return out;
}
