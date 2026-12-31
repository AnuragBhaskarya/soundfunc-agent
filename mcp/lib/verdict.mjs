// Decides whether a remake plays the recording's notes. Both are measured by the
// same ears (song-map.js), so a true copy scores 1 whatever its sounds are.
const ABC = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const pitch = (m) => `${m} (${NAMES[m % 12]}${Math.floor(m / 12) - 1})`;
const DRUMS = { kick: 'low', clap: 'snare', hat: 'hat' };
// Needed to pass: four fifths right, and the recording's loudest tones present.
export const PASS = { right: 0.8, judged: 0.4, heard: 0.75 };
const WEAK = 5, LOUD = 8; // A hit this many dB down is as good as missing. This many up drowns the rest.

/** `tones low db tops|low hits|snare hits|hat hits` as `draft` stores it. */
export function unpack(text) {
  const [head, ...rows] = text.split('|'), [tones, low, level, tops] = head.split(' ');
  const steps = low.length, hits = rows.map((r) => r.split(' ').filter(Boolean).map((w) => w.split(':').map(Number)));
  return {
    steps, db: Number(level), tops: tops?.split(',').map(Number),
    tones: Array.from({ length: steps }, (_, k) => [...tones.slice(k * 6, k * 6 + 6)].map((c) => (c === '.' ? null : ABC.indexOf(c) + 45))),
    low: [...low].map((c) => (c === '.' ? null : parseInt(c, 36) + 21)),
    hits: { low: hits[0] ?? [], snare: hits[1] ?? [], hat: hits[2] ?? [], tune: hits[3] ?? [] },
  };
}

// What a lane is written to play in the middle of every step. Slides are skipped while they move.
function lanePitches(track, steps) {
  const rows = Array.from({ length: steps }, () => []);
  for (const [at, length, midi, , , bend = 0] of track.notes) for (let k = Math.max(0, Math.floor(at * 4)); k < Math.min(steps, (at + length) * 4); k++) {
    const p = (k + 0.5 - at * 4) / (length * 4); if (p <= 0.05 || p >= 1) continue;
    const move = (x) => (track.glide === 'early' ? 1 - (1 - x) ** 4 : track.glide === 'late' ? x ** 4 : track.glide === 'smooth' ? (1 - Math.cos(Math.PI * x)) / 2 : x);
    if (bend && Math.abs(bend) * (move(Math.min(1, p + 0.1)) - move(Math.max(0, p - 0.1))) > 0.6) continue;
    const now = midi + bend * move(p), bank = track.partialsByNote?.[midi];
    // A held chord lives on one lane as a bank of tones.
    const list = bank ? [...new Set(bank.map(([ratio]) => Math.round(now + 12 * Math.log2(ratio))))] : [Math.round(now)];
    rows[k].push(...list);
  }
  return rows;
}
const spans = (list) => { const out = []; for (const [k, text] of list) { const last = out.at(-1); if (last && last.text === text && last.to === k) last.to = k + 1; else out.push({ from: k, to: k + 1, text }); } return out.sort((a, b) => (b.to - b.from) - (a.to - a.from)); };
const share = (a, b) => (b ? Number((a / b).toFixed(2)) : null);

function judgeNotes(track, rec, own) {
  let right = 0, wrong = 0, hidden = 0; const list = [];
  lanePitches(track, rec.steps).forEach((row, k) => row.forEach((q) => {
    if (q < 45 || q > 100) return;
    if (rec.tones[k].includes(q)) right++;
    // Ours stands out here and the recording has nothing at that pitch.
    else if (own.tones[k].includes(q)) { wrong++; const near = rec.tones[k].filter((v) => v !== null && Math.abs(v - q) <= 7).sort((a, b) => Math.abs(a - q) - Math.abs(b - q))[0]; list.push([k, `${track.id} plays ${pitch(q)}, the recording ${near ? 'has ' + pitch(near) : 'has nothing there (wrong or too loud)'}`]); }
    else hidden++;
  }));
  const total = right + wrong + hidden; if (!total) return null;
  const ok = share(right, right + wrong), state = ok !== null && ok < PASS.right ? 'wrong' : (right + wrong) / total < PASS.judged ? 'hidden' : 'ok';
  return { right: ok, state, hidden: share(hidden, total), fix: spans(list) };
}

function judgeBass(rec, own) {
  let right = 0, wrong = 0, missing = 0, extra = 0; const list = [];
  rec.low.forEach((r, k) => {
    const o = own.low[k];
    // Tails of a slide sit between two notes, so a neighbouring step may agree.
    if (r === null && o === null) return;
    // One lone step is the pitch of a drum. The kick lane judges that.
    const lone = (l) => l[k - 1] !== l[k] && l[k + 1] !== l[k];
    if ((o === null && lone(rec.low)) || (r === null && lone(own.low))) return;
    if (o === null && (own.low[k - 1] === r || own.low[k + 1] === r)) right++;
    else if (r === null && (rec.low[k - 1] === o || rec.low[k + 1] === o)) right++;
    else if (o === null) { missing++; list.push([k, `bass is missing, the recording has ${pitch(r)}`]); }
    else if (r === null) { extra++; list.push([k, `bass plays ${pitch(o)}, the recording has none`]); }
    else if (r === o || rec.low[k - 1] === o || rec.low[k + 1] === o) right++;
    else { wrong++; list.push([k, `bass plays ${pitch(o)}, the recording has ${pitch(r)}${(r - o) % 12 ? '' : ' (same note, other octave)'}`]); }
  });
  const total = right + wrong + missing + extra; if (total < rec.steps / 16) return null;
  const ok = share(right, total);
  return { right: ok, state: ok < PASS.right ? 'wrong' : 'ok', fix: spans(list) };
}

// `written` are the steps where our lane strikes. A bright chord can sound like a hat without being one.
function judgeHits(name, rec, own, steps, written) {
  const near = (at, list) => { const d = (b) => Math.min(Math.abs(at - b), steps - Math.abs(at - b)); return list.filter(([b]) => d(b) < (name === 'kick' ? 0.8 : 0.45)).sort((p, q) => q[1] - p[1])[0]; };
  // Loud hits must be there at about the same strength.
  const sure = (list) => list.filter((h) => h.length < 3), strong = (list) => sure(list).filter(([, db = 0]) => db > -13), a = strong(rec), b = strong(own);
  const missing = a.filter(([at, db]) => !((near(at, sure(own))?.[1] ?? -99) > db - WEAK)), invented = b.filter(([at, db]) => written.some((w) => Math.min(Math.abs(w - at), steps - Math.abs(w - at)) < 0.6) && !((near(at, name === 'snare' ? sure(rec) : rec)?.[1] ?? -99) > db - LOUD));
  // Loud hits carry the beat, so they count for more.
  const power = (l) => l.reduce((sum, [, db]) => sum + 10 ** (db / 10), 0), ok = power(a) + power(b) ? Number(Math.max(0, 1 - Math.max(power(missing) / (power(a) || 1), power(invented) / (power(b) || 1))).toFixed(2)) : 1;
  if (!a.length && !b.length) return null;
  const at = (l) => l.map(([x]) => x).join(' ');
  // Voices and pick noise read as snares and hats. Only our own extra hits prove a mistake there.
  const proven = name === 'kick' || power(invented) > (1 - PASS.right) * power(b);
  return { right: ok, state: ok >= PASS.right ? 'ok' : proven ? 'wrong' : 'unsure', fix: [...(missing.length ? [`${name} missing or too quiet at steps ${at(missing)}`] : []), ...(invented.length ? [`${name} not in the recording, or far too loud, at steps ${at(invented)}`] : [])].map((text) => ({ from: 0, to: 9, text })) };
}

// The tune is struck where the recording strikes it.
function judgeRhythm(score, rec) {
  const starts = score.tracks.flatMap((t) => t.notes.map(([at]) => at * 4)), loud = rec.hits.tune.filter(([, db]) => db > -9).map(([at]) => at);
  if (loud.length < 2) return null;
  const missing = loud.filter((x) => !starts.some((y) => Math.min(Math.abs(x - y), rec.steps - Math.abs(x - y)) < 0.6)), ok = share(loud.length - missing.length, loud.length);
  return { right: ok, state: ok >= PASS.right ? 'ok' : 'unsure', fix: missing.length ? [{ from: 0, to: 9, text: 'rhythm: the recording strikes a note at steps ' + missing.join(' ') }] : [] };
}
/** Compare one section. `own` is the remake measured by the same ears. */
export function judge(score, rec, own) {
  const lanes = {}, drums = new Set(score.tracks.map((t) => DRUMS[t.instrument]).filter(Boolean));
  const tuned = score.tracks.filter((t) => !DRUMS[t.instrument] && t.notes.some((n) => n[2] >= 45));
  for (const t of tuned) { const r = judgeNotes(t, rec, own); if (r) lanes[t.id] = r; }
  const bass = judgeBass(rec, own); if (bass) lanes.bass = bass;
  // A snare may be brighter than theirs. That is its sound, not a wrong hat.
  const snares = score.tracks.filter((t) => t.instrument === 'clap').flatMap((t) => t.notes.map((n) => n[0] * 4));
  for (const [name, key] of [['kick', 'low'], ['snare', 'snare'], ['hat', 'hat']]) {
    const written = score.tracks.filter((t) => DRUMS[t.instrument] === key).flatMap((t) => t.notes.map((n) => n[0] * 4)).filter((x) => name !== 'hat' || !snares.some((y) => Math.abs(x - y) < 0.3));
    const r = judgeHits(name, rec.hits[key], own.hits[key], rec.steps, written); if (r) lanes[name] = r;
  }
  const rhythm = judgeRhythm(score, rec); if (rhythm) lanes.rhythm = rhythm;
  // The loudest tone of the recording should be somewhere in ours, or a tune is missing.
  let there = 0, gone = []; rec.tones.forEach((row, k) => { const q = row[3] ?? row[0]; if (q === null) return; if (own.tones[k].includes(q)) there++; else gone.push([k, `the recording has ${pitch(q)}, nothing plays it`]); });
  if (there + gone.length > rec.steps / 8) { const ok = share(there, there + gone.length); lanes.missing = { right: ok, state: ok < PASS.heard ? 'unsure' : 'ok', fix: ok < PASS.right ? spans(gone) : [] }; }
  const states = Object.values(lanes).map((l) => l.state);
  return { state: states.includes('wrong') ? 'wrong' : states.includes('unsure') || !states.includes('ok') ? 'unsure' : 'ok', drums: [...drums], lanes };
}
