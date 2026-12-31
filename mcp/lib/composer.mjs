import { loadInstrument, checkPlacement, expression } from './instruments.mjs';
import { replyVoice, percussionVoice, percussionPitch, telephoneReply, checkVoice, defaultBass, leadVoice, bassVoice, spaceSchema, rhythmSchema, shapeLead, roleFormula } from './sounds.mjs';
import { programText, rawScore } from '../../program.js';
import { Engine, F_BASE, F_MIN, K_EXP, build, audible, ymaxOf } from '../../engine.js';

const PITCH_NAMES = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const NOTE_LABELS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const A440_OFFSET = 0.41;
const SEMITONE_DIV = 7.79;
const MIN_AUDIBLE_SEMI = Math.log(F_MIN / F_BASE) / K_EXP * SEMITONE_DIV;

export function midiToSemi(midi) {
  return midi - 53; // F3 = MIDI 53 -> 0 (then -0.41 gives 174.56 Hz)
}

export function semiToMidi(semi) {
  return Math.round(semi + 53);
}

export function semiToNote(semi) {
  if (!Number.isFinite(semi)) return 'REST';
  const m = semiToMidi(semi);
  return `${NOTE_LABELS[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}

export function parseNoteToken(tok, mode = 'auto') {
  if (tok === null || tok === undefined) return { kind: 'rest' };
  if (typeof tok === 'string') {
    const t = tok.trim();
    const u = t.toUpperCase();
    if (!t || u === 'REST' || u === 'R' || u === '-' || u === '--' || u === '00') return { kind: 'rest' };
    if (u === 'HOLD' || u === 'TIE' || u === '=' || u === '_') return { kind: 'hold' };
    const m = /^([A-Ga-g])([#b♯♭]?)(-?\d)$/.exec(t);
    if (m) {
      let pc = PITCH_NAMES[m[1].toUpperCase()];
      if (m[2] === '#' || m[2] === '♯') pc += 1;
      else if (m[2] === 'b' || m[2] === '♭') pc -= 1;
      const oct = Number(m[3]);
      const midi = (oct + 1) * 12 + pc;
      return { kind: 'note', semi: midiToSemi(midi) };
    }
    const num = Number(t);
    if (Number.isFinite(num)) return parseNoteToken(num, mode);
    throw new Error(`Unrecognized note token: "${tok}". Use note names like "B4", "F#5", "REST", or "HOLD".`);
  }
  if (typeof tok === 'number' && Number.isFinite(tok)) {
    const semi = mode === 'midi' ? midiToSemi(tok) : mode === 'semi' ? tok : tok >= 28 ? midiToSemi(tok) : tok;
    return { kind: 'note', semi };
  }
  throw new Error(`Unsupported note value: ${String(tok)}`);
}

/**
 * Packs an array of 0..99 integers into safe <=16-digit piecewise arms (strictly < Number.MAX_SAFE_INTEGER).
 */
export function packDecimalTable(codes) {
  const n = codes.length;
  if (!n || codes.some(c => !Number.isInteger(c) || c < 0 || c > 99)) {
    throw new Error('Table codes must be integers in 0..99');
  }
  // 99...99 exceeds MAX_SAFE_INTEGER at 16 digits. Shorten all arms together.
  const width = codes.some(c => c >= 90) ? 7 : 8;
  const chunks = [];
  for (let i = 0; i < n; i += width) {
    const slice = codes.slice(i, i + width);
    while (slice.length < width) slice.push(0);
    chunks.push(slice.map((c) => String(c).padStart(2, '0')).join(''));
  }
  const size = Math.min(width, n);
  const values = chunks.map(c => c.slice(0, 2 * size).replace(/^0+(?=\d)/, ''));
  const arms = values.map((v, i) => i + 1 === values.length ? v : `i < ${(i + 1) * size}, ${v}`);
  const table = arms.length === 1 ? arms[0] : `piecewise(${arms.join(', ')})`;
  return `mod(floor(${table}/10^(${2 * (size - 1)} − 2 · mod(i, ${size}))), 100)`;
}

function normalizeBassRoot(tok, mode, offset) {
  const parsed = parseNoteToken(tok, mode);
  if (parsed.kind !== 'note') throw new Error(`Bass root must be a pitch, got "${tok}"`);
  let s = parsed.semi;
  let shifted = false;
  if (!Number.isInteger(s) || s < -53 || s > 74) throw new Error('Bass must be a MIDI pitch from 0 to 127');
  while (s - offset < MIN_AUDIBLE_SEMI) {
    s += 12;
    shifted = true;
  }
  return { semi: s, shifted };
}

function checkHits(hits, cycle) {
  if (!hits.length || hits.some((v, i) => !Number.isInteger(v * 2) || v < 0 || v >= cycle || (i && v <= hits[i - 1]))) {
    throw new Error(`Hits must increase in eighths (half steps allowed) from 0 to below ${cycle}`);
  }
}

/**
 * Deterministically compiles clean musical arrays into verified soundfunc math formulas.
 */
export async function composeFormula({
  melody,
  style = 'rage_heavy_808',
  bpm = 138,
  bars,
  subdiv = '8th',
  duty,
  pluck,
  bass, lead, reply, percussion, rhythm, space, support, hats, hatVoice, glide,
  tuningCents = 0,
  snares = [],
  noteMode = 'auto', verifyGates = false,
}) {
  if (!Array.isArray(melody) || melody.length < 2 || melody.length > 64) {
    throw new Error('Provide "melody" as an array of 2 to 64 step tokens (e.g. ["B4","A4","G#4","C#5",...]).');
  }
  if (!Number.isFinite(bpm) || bpm < 30 || bpm > 260) {
    throw new Error(`BPM must be between 30 and 260, got ${bpm}.`);
  }

  if (reply !== undefined) reply = replyVoice.parse(reply);
  if (percussion !== undefined) {
    percussion = percussionVoice.parse(percussion);
    if (!snares.length) throw new Error('Supply snares hit positions for percussion');
  }
  if (lead !== undefined) lead = leadVoice.parse(lead);
  if (space !== undefined) space = spaceSchema.parse(space);
  if (rhythm !== undefined) rhythm = rhythmSchema.parse(rhythm);
  if (lead && style === 'arc') throw new Error('Arc has its own pitch function. Remove lead or change style');
  if (rhythm && style !== 'interleaved') throw new Error('rhythm requires interleaved');
  const floorKick = style === 'hardtekk' || style === 'metal';
  const layered = floorKick || style === 'rage_heavy_808';
  const voice = bassVoice.parse(bass?.voice ?? defaultBass(style));
  if (lead?.kind === 'lab') lead.instrument = await loadInstrument(lead.instrument, 'lead');
  const low = voice.instrument && await loadInstrument(voice.instrument, 'bass');
  const drum = percussion?.instrument && await loadInstrument(percussion.instrument, 'percussion');
  const moving = voice === 'pulse' || voice === 'undertow';
  const hard = moving || voice === 'tekk' || voice === 'steel';
  const wave = lead?.kind === 'cowbell' ? (moving ? voice + '-bell' : 'cowbell') : hard ? voice : style === 'backroom' ? 'room' : 'raw';
  if ((floorKick || (layered && bass?.voice)) && !bass?.roots?.length && bass?.note == null) throw new Error('Supply bass.roots or bass.note');
  if (!layered && style !== 'interleaved' && bass) throw new Error(`${style} has no bass layer`);
  if (style === 'interleaved' && bass && Object.keys(bass).some(key => key !== 'note')) {
    throw new Error('Use bass.note and a rhythm row per bar for interleaved, or choose a layered style');
  }
  const stepsPerBeat = subdiv === '16th' ? 4 : 2;
  const totalSteps = melody.length;
  const inferredBars = totalSteps / (4 * stepsPerBeat);
  const useBars = bars ?? (inferredBars <= 2 ? 2 : 4);
  if (![1, 2, 3, 4].includes(useBars) || !['8th', '16th'].includes(subdiv) ||
      !Number.isFinite(tuningCents) || Math.abs(tuningCents) > 100 ||
      (duty != null && !(duty > 0 && duty <= 1)) || (pluck != null && !(pluck >= 0 && pluck <= 12))) {
    throw new Error('Expected 1..4 bars, 8th/16th, tuning ±100 cents, duty (0,1], pluck 0..12');
  }
  const offset = Number((A440_OFFSET - tuningCents / 100).toFixed(4));
  const unit = (useBars * 4 * 60) / (16 * bpm); // 16 x-units = useBars bars
  const stepsPerX = (useBars * stepsPerBeat) / 4; // exact ticks per x unit across [-8, 8)

  // Resolve holds and detect rests/ties
  const parsedSteps = melody.map((t) => parseNoteToken(t, noteMode));
  const resolvedSemi = [];
  let hasHold = false;
  let hasRest = false;
  for (let i = 0; i < totalSteps; i++) {
    const p = parsedSteps[i];
    if (p.kind === 'rest') {
      resolvedSemi.push(null);
      hasRest = true;
    } else if (p.kind === 'hold') {
      if (i === 0 || resolvedSemi[i - 1] === null) {
        throw new Error(`HOLD at step ${i} needs a preceding note`);
      } else {
        resolvedSemi.push(resolvedSemi[i - 1]);
        hasHold = true;
      }
    } else {
      resolvedSemi.push(p.semi);
      if (!Number.isInteger(p.semi)) throw new Error('Use integer notes and tuningCents for detuning');
    }
  }

  // Shift table so every finite note sits strictly in 1..99 and 00 stays reserved for REST
  const finite = resolvedSemi.filter((v) => v !== null);
  const minSemi = finite.length ? Math.min(...finite) : 12;
  const maxSemi = finite.length ? Math.max(...finite) : 24;
  let tableBias = 0;
  if (minSemi < 1) tableBias = Math.ceil(1 - minSemi);
  if (maxSemi + tableBias > 99) {
    throw new Error(`Melody span (${minSemi}..${maxSemi}) exceeds 99-semitone decimal table range.`);
  }
  const codes = resolvedSemi.map((v) => (v === null ? 0 : Math.round(v + tableBias)));
  const pitchOffset = Number((offset + tableBias).toFixed(4));
  const offsetTerm = pitchOffset >= 0 ? `− ${pitchOffset}` : `+ ${Math.abs(pitchOffset)}`;

  // Detect whether pattern repeats seamlessly or runs once
  const period = totalSteps;
  const totalGridSteps = Math.round(16 * stepsPerX);
  if (totalGridSteps % period) throw new Error(`Melody length ${period} must divide ${totalGridSteps} steps exactly`);
  const phaseVar = subdiv === '16th' ? 'u' : 'v';
  const multStr = stepsPerX === 1 ? 'x' : Number.isInteger(stepsPerX) ? `${stepsPerX} · x` : `${Number(stepsPerX.toFixed(6))} · x`;
  const phaseExpr = `mod(${multStr}, 1)`;
  const idxVar = subdiv === '16th' ? 'q' : 'k';
  const exactFullSpan = period === totalGridSteps;
  const idxExpr = exactFullSpan
    ? `floor(${multStr}) + ${Math.round(8 * stepsPerX)}`
    : `mod(floor(${multStr}) + ${totalGridSteps / 2}, ${period})`;

  const useDuty = duty ?? (reply ? .8 : undefined) ?? ({ arc: .98, hardtekk: .62, metal: .55, backroom: .78 }[style]
    ?? (style === 'dreamcore' || subdiv === '16th' ? .88 : .84));
  const usePluck = pluck ?? (reply ? 0 : undefined) ?? ({ arc: 8, backroom: .65 }[style] ?? (subdiv === '16th' ? 1.4 : 2.2));
  if (lead?.kind === 'octave' && useDuty <= .5) throw new Error('Octave needs duty > .5 to hear the jump');
  const holds = parsedSteps.map(p => p.kind === 'hold');
  if (style === 'arc' && (hasHold || useDuty <= .5)) throw new Error('Arc needs distinct peaks, no holds and duty > 0.5');
  if ((hard || floorKick) && !finite.length) throw new Error('Add a lead before building a heavy take');
  let bassPlan, kick;
  const warnings = [];
  const defs = [];
  let display;
  const mCall = `M(${idxVar})`;
  const gate = hasHold
    ? `((${phaseVar} < ${useDuty}) + H(mod(${idxVar} + 1, ${period})) > 0.5)`
    : `(${phaseVar} < ${useDuty})`;
  const leadCond = hasRest ? `(${mCall} > 0.5) · ${gate} > 0.5` : gate;
  const attack = hasHold ? `(1 − H(${idxVar})) · ` : '';
  const root = `${mCall} ${offsetTerm}`;
  const plucked = `${root}${usePluck ? ` + ${attack}${usePluck} · exp(−18 · ${phaseVar})` : ''}`;
  let leadPitch = reply
    ? telephoneReply({ style, bars: useBars, subdiv, rhythm, lead, space, duty: useDuty, pluck: usePluck, pitches: resolvedSemi, holds, root, defs })
    : shapeLead({ lead, root, plucked, phase: phaseVar, unit, attack, bars: useBars, defs });
  if (lead?.on) {
    const mask = Array(totalGridSteps).fill(0);
    for (const [i, step] of lead.on.entries()) {
      if (step >= totalGridSteps || (i && step <= lead.on[i-1]) || parsedSteps[step % period].kind !== 'note') {
        throw new Error(`lead.on needs increasing attack indices in 0..${totalGridSteps-1}. Check step ${step}`);
      }
      mask[step] = 1;
    }
    defs.push(['L(i)', packDecimalTable(mask)]);
    leadPitch = `piecewise(L(floor(${stepsPerX} · (x + 8))) > 0.5, ${leadPitch}, ${plucked})`;
  }
  if (lead?.kind === 'lab') {
    const attacks = lead.on ?? Array.from({ length: totalGridSteps }, (_,i) => i)
      .filter(i => parsedSteps[i % period].kind === 'note');
    checkPlacement(lead.instrument, style, bpm, useBars*8, attacks.map(i => i * 2 / stepsPerBeat));
  }
  if (style === 'backroom') leadPitch += ' + 0.12 · sin(π · x / 4) + 0.04 · sin(7 · π · x)';
  if (style === 'arc') leadPitch = `${mCall} ${offsetTerm} − ${usePluck} · cos(π · ${phaseVar})^2`;
  if (glide) {
    if (reply || style==='arc' || glide.fromStep >= totalGridSteps) throw new Error('Glide needs an in-range start and a regular melody');
    // A constant semitone rate is exponential in Hz. Use absolute phase
    // so the drift continues across repeats of a short melodic cell.
    leadPitch += ` + (${glide.bend}) · max(0, ${stepsPerX} · (x + 8) − ${glide.fromStep}) / ${totalGridSteps-glide.fromStep}`;
  }
  if (layered || ['dreamcore', 'arc', 'backroom'].includes(style)) {
    display = `piecewise(${leadCond}, ${leadPitch}, 0/0)/${SEMITONE_DIV}`;
  }
  if (layered) {
    const bassConf = bass || {};
    if (bassConf.note != null && bassConf.roots) throw new Error('Use either bass.note or bass.roots');
    if (bassConf.cycle != null && (!Number.isInteger(bassConf.cycle) || bassConf.cycle < 1 || bassConf.cycle > 32)) {
      throw new Error('Bass cycle must be 1..32 eighths');
    }
    const hits = bassConf.hits ?? (floorKick
      ? Array.from({ length: (bassConf.cycle ?? useBars * 8) / 2 }, (_, i) => i * 2)
      : [0, 3, 6, 9, 12].filter(i => i < (bassConf.cycle ?? useBars * 8)));
    const cycle8ths = bassConf.cycle ?? (useBars === 4 && !hits.some(h => h >= 16) ? 16 : 8 * useBars);
    if (!Number.isInteger(cycle8ths) || cycle8ths < 1 || (8 * useBars) % cycle8ths) {
      throw new Error('Bass cycle must divide the phrase in eighths');
    }
    checkHits(hits, cycle8ths);
    const mBassExpr = `mod(${useBars / 2} · (x + 8), ${cycle8ths})`;
    const rawRoots = bassConf.roots ?? [bassConf.note ?? 'F#2'];
    if (![1, hits.length].includes(rawRoots.length)) throw new Error('Provide one root or one per hit');
    const normRoots = rawRoots.map((r) => normalizeBassRoot(r, noteMode, offset));
    if (normRoots.some((r) => r.shifted)) {
      warnings.push('Transposed sub-50 Hz bass root(s) up +12 semitones so engine F_MIN (50 Hz) does not mute 808.');
    }
    const rootList = normRoots.map((r) => r.semi);
    while (rootList.length < hits.length) rootList.push(rootList[rootList.length - 1]);

    // Map each interval to elapsed time, gate length and root (B = -semi).
    const sustain = bassConf.sustain ?? (voice === 'steel' ? .68 : hard ? .86 : .95);
    if (hard && sustain === 1) throw new Error('Leave a gap between hard kicks (sustain < 1)');
    bassPlan = { cycle: cycle8ths, hits, roots: rootList.map(semiToNote), sustain };
    const stop = bassConf.end ?? cycle8ths;
    if (!(stop > hits.at(-1) && stop <= cycle8ths)) throw new Error('Bass end must follow the last hit within the cycle');
    const tArms = [];
    const durArms = [];
    if (!(sustain > 0 && sustain <= 1)) throw new Error('Bass sustain must be in (0,1]');
    for (let h = 0; h < hits.length; h++) {
      const start = hits[h];
      const next = h + 1 < hits.length ? hits[h + 1] : cycle8ths;
      const gap = next - start;
      const holdDur = Number((gap * sustain).toFixed(4));
      if (h < hits.length - 1) {
        tArms.push(`m < ${next}, m − ${start}`);
        durArms.push(`m < ${next}, ${holdDur}`);
      } else {
        tArms.push(`m − ${start}`);
        durArms.push(`${holdDur}`);
      }
    }

    const classic = cycle8ths === 16 && hits.join(',') === '0,3,6,9,12';
    const piece = arms => arms.length === 1 ? arms[0] : `piecewise(${arms.join(', ')})`;
    const even = hits[0] === 0 && hits.every((hit, i) => hit === i * cycle8ths / hits.length);
    const tExpr = hard && even ? `mod(m, ${cycle8ths / hits.length})` : classic ? 'piecewise(m < 12, mod(m, 3), m − 12)' : piece(tArms);
    const durExpr = hard && even
      ? durArms.at(-1) : classic && sustain === .95 ? '2.85 + 0.95 · (m >= 12)' : piece(durArms);

    // Compact B when adjacent hits share root (e.g. F#,F#,D,D,C#)
    const compactB = [];
    for (let h = 0; h < hits.length; h++) {
      const next = h + 1 < hits.length ? hits[h + 1] : cycle8ths;
      const bVal = Number((-rootList[h]).toFixed(4));
      if (compactB.length && compactB[compactB.length - 1].bVal === bVal) {
        compactB[compactB.length - 1].end = next;
      } else {
        compactB.push({ bVal, end: next });
      }
    }
    const bExpr = compactB.length === 1
      ? `${compactB[0].bVal}`
      : `piecewise(${compactB.slice(0, -1).map((c) => `m < ${c.end}, ${c.bVal}`).join(', ')}, ${compactB[compactB.length - 1].bVal})`;

    const guard = (stop < cycle8ths ? `m >= ${stop}, 0/0, ` : '') + (hits[0] ? `t < 0, 0/0, ` : '');
    const bassOffset = offset < 0 ? `+ ${-offset}` : `− ${offset}`;
    // A fast pitch drop supplies the attack. A second, smaller motion gives
    // the body weight. Convert the eighth phase to seconds at the recipe tempo.
    let pitch = `−B ${bassOffset} + (B + ${Number((8 + offset).toFixed(4))}) · exp(−8 · t)`;
    if (low) {
      const allHits = Array.from({length: useBars*8 / cycle8ths}, (_,i) => hits.map(h => i*cycle8ths + h)).flat();
      checkPlacement(low, style, bpm, useBars*8, allHits);
      pitch = `−B ${bassOffset} + ${expression(low, 't')}`;
    }
    if (voice === 'sub') pitch = `−B ${bassOffset} + 3 · exp(−12 · t)`;
    if (voice === 'rubber') pitch = `−B ${bassOffset} + 15 · exp(−16 · t) + 9 · sin(1.5 · π · t)^2 · exp(−1.8 · t)`;
    if (voice === 'growl') pitch = `−B ${bassOffset} + 18 · exp(−18 · t) + 10 · sin(4 · π · t)^2 · exp(−1.3 · t)`;
    if (hard) {
      const metal = voice === 'steel';
      const start = metal ? 15 : 12;
      const grit = metal ? '2.4 · sin(146 · π · z) · exp(−18 · z)' : '1.1 · sin(82 · π · z) · exp(−22 · z)';
      pitch = `−B ${bassOffset} + (B + ${Number((start + offset).toFixed(4))}) · exp(−90 · z) + 4 · exp(−32 · z) + ${grit}`;
      if (moving) {
        const deep = voice === 'undertow';
        // Absolute attack time, tempo-relative tail. The accent changes on
        // beats one and three, with a lighter sweep for the pickup.
        const ring = deep ? '1.65 · sin(4 · π · t)' : '2.35 · sin(6 · π · t)';
        const lift = deep ? '3.6 · sin(π · t / 2)^4' : '2.7 · sin(π · t)^2';
        pitch = `−B ${bassOffset} + (B + 10 + 3 · (mod(m − t, 4) < 0.1)) · exp(−103 · z) + 5 · exp(−30 · z) + ${ring} · exp(−5 · z) + ${lift}`;
      }
      defs.push(['z', `t · 30 / ${bpm}`]);
    }
    defs.unshift(['y2', `piecewise(${guard}t < ${durExpr}, ${pitch}, 0/0)/${SEMITONE_DIV}`]);
    defs.push(['m', mBassExpr]);
    defs.push(['t', tExpr]);
    defs.push(['B', bExpr]);
  } else if (style === 'interleaved') {
    const bassConf = bass || {};
    const bassRoot = normalizeBassRoot(bassConf.note ?? 'E2', noteMode, offset);
    if (bassRoot.shifted) warnings.push('Transposed interleaved bass note up +12 semitones above F_MIN (50 Hz).');
    const bNeg = Number((bassRoot.semi - offset).toFixed(2));
    kick = bNeg;
    const kickSweep = Number((8 - bNeg).toFixed(2));
    display = `piecewise(d < 0.5, 0/0, d < 1.5, piecewise(v < 0.8, ${bNeg} + ${kickSweep} · exp(−8 · v), 0/0), d < 2.5, piecewise(v < 0.75, 7 + 6 · exp(−6 · v) + 2.5 · sin(170 · π · v), 0/0), d < 3.5, piecewise(${leadCond}, ${leadPitch}, 0/0), piecewise(u < 0.8, 15 + 4 · exp(−6 · u) + 2 · sin(90 · π · u), 0/0))/${SEMITONE_DIV}`;

    defs.push(['d', rhythm ? roleFormula(rhythm, useBars) : 'mod(floor(piecewise(x < -6, 11333311, x < -4, 22333333, x < -2, 11333311, x < 0, 22333333, x < 2, 11333311, x < 4, 22333333, x < 6, 11333311, 22334444)/10^(7 − floor(4 · mod(x, 2)))), 10)']);
    defs.push(['u', `mod(${useBars} · x, 1)`]);
    defs.push(['v', `mod(${useBars / 2} · x, 1)`]);
  } else if (!display) {
    throw new Error(`Unknown style "${style}"`);
  }

  if (snares.length) {
    if (!layered) throw new Error('Snares require a layered bass style');
    checkHits(snares, useBars * 8);
    const arms = snares.map((hit, i) => i === snares.length - 1 ? `p − ${hit}` : `p < ${snares[i+1]}, p − ${hit}`);
    if (drum) checkPlacement(drum, style, bpm, useBars*8, snares);
    const percussionExpr = drum ? `s < ${drum.duration}, ${drum.pitch} + ${expression(drum, 's')}` : percussionPitch[percussion ?? 'snare'];
    defs.push(['y3', `piecewise(s < 0, 0/0, ${percussionExpr}, 0/0)/7.79`]);
    defs.push(['p', `${useBars / 2} · (x + 8)`], ['s', arms.length === 1 ? arms[0] : `piecewise(${arms.join(', ')})`]);
  }
  if (hats && !layered) throw new Error('Hats require a layered style');
  if (support) {
    const notes = support.notes.map(v => parseNoteToken(v, noteMode));
    if (totalGridSteps % notes.length) throw new Error('Support needs a repeating note/rest grid');
    const ties = notes.map(n => Number(n.kind==='hold'));
    for (let i=0;i<notes.length;i++) if (ties[i]) {
      if (!i || notes[i-1].kind!=='note') throw new Error('Support tie needs a preceding note');
      notes[i]=notes[i-1];
    }
    const bias = 1 - Math.min(0, ...notes.map(n => n.semi ?? 0));
    const table = packDecimalTable(notes.map(n => n.kind === 'rest' ? 0 : n.semi + bias));
    const index = `mod(floor(${stepsPerX} · (x + 8)), ${notes.length})`;
    let gate = `(${phaseVar} < ${support.duty})`, attack = '';
    if (ties.includes(1)) {
      defs.push(['Tied(i)',packDecimalTable(ties)]);
      gate = `(${gate} + Tied(mod(${index} + 1, ${notes.length})) > 0.5)`;
      attack = `(1 − Tied(${index})) · `;
    }
    defs.push(['N(i)', table], ['n', `N(${index})`],
      ['y4', `piecewise((n > 0.5) · ${gate} > 0.5, n − ${Number((bias+offset).toFixed(4))} + ${attack}0.85 · exp(−16 · ${phaseVar}), 0/0)/7.79`]);
  }
  if (hatVoice && !hats) throw new Error('Supply hats for the hat voice');
  if (hats) {
    const hat = percussionVoice.parse(hatVoice ?? 'tick');
    const spec = hat.instrument && await loadInstrument(hat.instrument, 'percussion');
    if (spec) checkPlacement(spec, style, bpm, useBars*8, hats);
    const hit = spec ? `w < ${spec.duration}, ${spec.pitch} + ${expression(spec, 'w')}` : percussionPitch[hat].replace(/\bs\b/g,'w');
    checkHits(hats, useBars * 8);
    const arms = hats.map((h,i) => i === hats.length-1 ? `j − ${h}` : `j < ${hats[i+1]}, j − ${h}`);
    defs.push(['j', `${useBars/2} · (x + 8)`], ['w', arms.length === 1 ? arms[0] : `piecewise(${arms.join(', ')})`],
      ['y5', `piecewise(w < 0, 0/0, ${hit}, 0/0)/7.79`]);
  }
  defs.push(['M(i)', packDecimalTable(codes)], [idxVar, idxExpr]);
  if (hasHold) defs.push(['H(i)', packDecimalTable(parsedSteps.map(p => Number(p.kind === 'hold')))]);
  if (style !== 'interleaved') defs.push([phaseVar, phaseExpr]);

  // Validate formula cleanly via Engine
  const scoreText = rawScore(display, defs);
  const code = programText(scoreText.display, scoreText.defs);
  const eng = new Engine();
  const built = await build(eng, null, code, { unit });
  let verification;
  try {
    if (verifyGates) {
      // The same compiled handle serves both validation and pitch checks.
      const n = useBars * 8 * 128;
      const xs = Float64Array.from({length:n},(_,i)=>16*(i+.5)/n-8);
      const layers = eng.evalLayers(built.h,xs);
      const ymax = ymaxOf(built.view);
      for (const lane of layers) {
        if (!lane.some(v=>audible(v,ymax))) throw new Error('A requested layer is silent');
        if (lane.some(v=>Number.isFinite(v) && !audible(v,ymax)))
          throw new Error('Pitch outside the playable range. Adjust register, tuning or attack.');
      }
      if (bassPlan) {
        const {cycle,hits,sustain} = bassPlan;
        if (sustain >= 1) throw new Error('Leave a gap between bass attacks (sustain < 1)');
        const observed = [];
        const ys = layers[1];
        for (let i=0;i<n;i++) {
          if (Number.isFinite(ys[i]) && (i+.5)/128%cycle >= bass.end) throw new Error('Bass release exceeds score');
          if (Number.isFinite(ys[i]) && (!i || !Number.isFinite(ys[i-1]))) observed.push(i/128);
        }
        const expected = Array.from({length:useBars*8/cycle},(_,i)=>hits.map(h=>i*cycle+h)).flat();
        if (observed.length!==expected.length || expected.some((h,i)=>h!==observed[i]))
          throw new Error('Bass gates disagree with the score. Shorten sustain.');
      }
    }
    if (lead || glide || style === 'interleaved' || (verifyGates && style !== 'arc')) {
      verification = checkVoice(eng, built.h, {
        lead, reply, glide, bars: useBars, unit, rhythm, kick, pitches: resolvedSemi, offset, style,
        holds, steps: totalGridSteps, duty: useDuty, pluck: usePluck,
      });
    }
  } finally {
    eng.release(built.h);
  }

  return {
    unit,
    bpm,
    bars: useBars,
    wave, space,
    durationSec: Number((16 * unit).toFixed(3)),
    ...scoreText,
    code,
    warnings,
    meta: {
      style, verification,
      tuningCents,
      subdiv,
      steps: totalSteps,
      bassPlan, bassVoice: layered ? voice : undefined, lead, reply, percussion, rhythm,
      notesDecoded: resolvedSemi.map(semiToNote),
    },
  };
}
