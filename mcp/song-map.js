// Paste this whole file into the browser page that plays the song. It measures
// the playing audio in memory and returns note tables. It never saves audio.
//   await SF.start()   play and listen once at normal speed
//   await SF.wait()    repeat until done:true (40 s at most per call)
//   SF.map()           tempo, exact loop, sections in order
//   SF.all()           notes, slides, chords, hits and references for every section
// Correct the map first if it is wrong: SF.map({ bpm, start: seconds, bars }).
window.SF = (() => {
  const TAU = 2 * Math.PI, LOG = Math.log2, db = (v) => 20 * Math.log10(v + 1e-9);
  const midi = (f) => 69 + 12 * LOG(f / 440), hz = (m) => 440 * 2 ** ((m - 69) / 12);
  const r1 = (v) => Math.round(v * 10) / 10, r2 = (v) => Math.round(v * 100) / 100;
  const S = { SR: 24000 };

  const pause = (ms) => new Promise((r) => setTimeout(r, ms)), advert = () => document.querySelector('.ad-showing,.ad-interrupting');
  async function start({ rate = 1, from = 0, to } = {}) {
    for (let i = 0; i < 70 && advert(); i++) await pause(500);
    if (advert()) return { advert: true, next: 'call SF.start() again' };
    const v = [...document.querySelectorAll('video,audio')].filter((e) => e.duration > 1).sort((a, b) => b.duration - a.duration)[0];
    // One element can feed only one context, so a second start reuses the first.
    if (S.v !== v) { S.v = v; S.ac = new AudioContext({ sampleRate: S.SR * rate }); S.src = S.ac.createMediaElementSource(v); }
    S.src.disconnect(); S.node?.disconnect(); rate = S.ac.sampleRate / S.SR;
    const node = S.node = S.ac.createScriptProcessor(4096, 2, 1), mute = S.ac.createGain();
    mute.gain.value = 0;
    S.L = []; S.R = []; S.M = S.info = S.tops = null; S.done = S.spoiled = false; S.from = from; S.to = Math.min(to ?? 1e9, v.duration - 0.35);
    v.pause(); v.currentTime = from; v.muted = false; v.volume = 1; v.preservesPitch = false; v.playbackRate = rate;
    const length = v.duration;
    node.onaudioprocess = (e) => {
      if (S.done || v.paused) return;
      if (advert() || Math.abs(v.duration - length) > 1) { S.spoiled = S.done = true; return; }
      S.L.push(e.inputBuffer.getChannelData(0).slice()); S.R.push(e.inputBuffer.getChannelData(1).slice());
      if (v.currentTime >= S.to) { S.done = true; v.pause(); }
    };
    S.src.connect(node); node.connect(mute); mute.connect(S.ac.destination);
    await pause(500); S.error = undefined; v.play().catch((e) => { S.error = e.message; }); await pause(1500);
    return { songSeconds: Math.round(length), playing: !v.paused, audio: S.ac.state, waitSeconds: Math.ceil((S.to - from) / rate), error: S.error };
  }
  async function wait() {
    for (let i = 0; i < 80 && !S.done; i++) await pause(500);
    if (S.spoiled) return { advert: true, next: 'an advert cut in, call SF.start() again' };
    if (S.done && !S.M) {
      const join = (a) => { const o = new Float32Array(a.length * 4096); a.forEach((b, i) => o.set(b, i * 4096)); return o; };
      S.L = join(S.L); S.R = join(S.R); S.M = S.L.map((v, i) => (v + S.R[i]) / 2); S.v.playbackRate = 1;
    }
    return { done: S.done, at: S.v.currentTime };
  }

  // ---------------------------------------------------------------- Spectra
  const tables = {}, windows = {};
  function fft(re, im) {
    const n = re.length, half = n / 2;
    const T = tables[n] ??= { c: Float64Array.from({ length: half }, (_, k) => Math.cos(-TAU * k / n)), s: Float64Array.from({ length: half }, (_, k) => Math.sin(-TAU * k / n)) };
    for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { let x = re[i]; re[i] = re[j]; re[j] = x; x = im[i]; im[i] = im[j]; im[j] = x; } }
    for (let l = 2; l <= n; l <<= 1) for (let i = 0, step = n / l, h = l / 2; i < n; i += l) for (let k = 0, w = 0; k < h; k++, w += step) {
      const c = T.c[w], s = T.s[w], p = i + k, j = p + h, x = re[j] * c - im[j] * s, y = re[j] * s + im[j] * c; re[j] = re[p] - x; im[j] = im[p] - y; re[p] += x; im[p] += y;
    }
  }
  // Magnitudes of a window centred on a sample. Loops wrap around.
  function mag(sig, mid, W, P, wrap = true) {
    const re = new Float64Array(P), im = new Float64Array(P), n = sig.length, at = Math.round(mid - W / 2), w = windows[W] ??= Float64Array.from({ length: W }, (_, i) => 0.5 - 0.5 * Math.cos(TAU * i / W));
    for (let i = 0; i < W; i++) re[i] = (wrap ? sig[((at + i) % n + n) % n] : sig[at + i] || 0) * w[i];
    fft(re, im);
    const m = new Float64Array(P / 2);
    for (let i = 0; i < P / 2; i++) m[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]) * 4 / W;
    return m;
  }
  const at = (m, f) => { const b = f * m.length * 2 / S.SR, i = Math.floor(b); return i + 1 < m.length ? m[i] + (m[i + 1] - m[i]) * (b - i) : 0; };
  function fine(m, i) {
    const a = Math.log(m[i - 1] + 1e-9), b = Math.log(m[i] + 1e-9), c = Math.log(m[i + 1] + 1e-9);
    return midi((i + 0.5 * (a - c) / (a - 2 * b + c)) * S.SR / 2 / m.length);
  }
  const energy = (m, lo, hi) => { let s = 0; for (let i = Math.max(1, Math.round(lo * m.length * 2 / S.SR)); i < Math.min(m.length, hi * m.length * 2 / S.SR); i++) s += m[i] ** 2; return s; };
  const cor = (a, b, lag = 0, from = 0, n = a.length, skip = 1) => { let x = 0, y = 0, z = 0; for (let i = from; i < from + n; i += skip) { const u = a[i] || 0, v = b[i + lag] || 0; x += u * v; y += u * u; z += v * v; } return x / Math.sqrt(y * z + 1e-12); };
  const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / (a.length || 1));

  // ---------------------------------------------------------------- Map
  function map({ bpm, start: first, bars } = {}) {
    const fixed = bars;
    const { M, SR } = S, hop = 240, F = Math.floor(M.length / hop) - 5;
    const bands = [[25, 130], [1500, 6000], [6000, 11500]], flux = bands.map(() => new Float32Array(F));
    let past;
    for (let f = 0; f < F; f++) {
      const m = mag(M, f * hop, 1024, 1024, false), e = bands.map(([a, b]) => Math.log1p(3000 * energy(m, a, b)));
      if (past) e.forEach((v, q) => { flux[q][f] = Math.max(0, v - past[q]); });
      past = e;
    }
    const sum = flux[0].map((v, i) => v * 1.5 + flux[1][i] + flux[2][i]), mean = sum.reduce((a, b) => a + b) / F;
    // Sample-based songs repeat their waveform. Find that repeat first: it fixes
    // the tempo up to doubling, where a pulse alone also confuses 100 with 150.
    const D = 16, low = S.low = new Float32Array(Math.floor(M.length / D));
    for (let i = 0; i < low.length; i++) { let v = 0; for (let j = 0; j < D; j++) v += M[i * D + j]; low[i] = v / D; }
    const beats = (lag) => [1, 2, 4].map((b) => [b, b * 240 / (lag / SR)]).find(([, t]) => t >= 76 && t < 152);
    const spots = []; for (let p = 0; p + SR / 2 < M.length; p += SR / 2) if (rms(M.subarray(p, p + SR / 2)) > 0.01) spots.push(p);
    const refine = (guess) => {
      const some = spots.filter((p) => p + guess + SR + 80 < M.length), pick = some.filter((_, i) => i % Math.max(1, Math.floor(some.length / 12)) === 0);
      const found = pick.map((p) => { let top = [-1, guess]; for (let l = guess - 40; l <= guess + 40; l++) { const c = cor(M, M, l, p, SR, 3); if (c > top[0]) top = [c, l]; } return top; }).sort((x, y) => y[0] - x[0]);
      const good = found.slice(0, Math.ceil(found.length / 2)).map((g) => g[1]).sort((x, y) => x - y);
      return good[good.length >> 1] ?? guess;
    };
    // How much of the song comes back after this lag. Half of it may be under vocals.
    const comes = (lag) => { const all = spots.filter((p) => p + lag + SR / 2 < M.length).map((p) => Math.max(0, cor(M, M, lag, p, SR / 2, 3))).sort((x, y) => y - x), half = all.slice(0, Math.ceil(all.length / 2)); return [half.reduce((x, y) => x + y, 0) / (half.length || 1), all.reduce((x, y) => x + y, 0) / (all.length || 1)]; };
    const size2 = 2 ** Math.ceil(Math.log2(low.length * 2)), re = new Float64Array(size2), im = new Float64Array(size2); re.set(low); fft(re, im);
    for (let i = 0; i < size2; i++) { re[i] = re[i] ** 2 + im[i] ** 2; im[i] = 0; } fft(re, im);
    const sums = new Float64Array(low.length + 1); low.forEach((v, i) => { sums[i + 1] = sums[i] + v * v; });
    const back = (l) => re[l] / size2 / Math.sqrt(sums[low.length - l] * (sums[low.length] - sums[l]) + 1e-12);
    const rate = SR / D, tops = []; for (let l = Math.round(1.2 * rate); l < Math.min(low.length * 0.6, 12.7 * rate); l++) if (back(l) > back(l - 1) && back(l) >= back(l + 1)) tops.push([back(l), l * D]);
    let family = tops.sort((x, y) => y[0] - x[0]).slice(0, 3).flatMap(([, l]) => [1, 1 / 2, 1 / 3, 1 / 4, 2].map((k) => Math.round(l * k))).filter((l) => l > 1.55 * SR && l < 12.7 * SR);
    if (bpm) family = [1, 2, 4].map((b) => Math.round(b * 240 / bpm * SR));
    if (bars) family = bpm ? [Math.round(bars * 240 / bpm * SR)] : family.filter((l) => beats(l)?.[0] === bars);
    family = family.sort((x, y) => x - y).filter((l, i, all) => !i || l - all[i - 1] > 60);
    const tries = family.map((l) => { const lag = refine(l), [half, all] = comes(lag); return { lag, half, all }; });
    const best = Math.max(0, ...tries.map((t) => t.all)), use = tries.find((t) => t.all >= best - 0.03);
    const exact = !!use && use.half > 0.6;
    if (exact) { S.loop = use.lag; if (bpm) { bars = Math.max(1, Math.round(use.lag / SR * bpm / 240)); bpm = bars * 240 / (use.lag / SR); } else [bars, bpm] = beats(use.lag) ?? [1, 240 / (use.lag / SR)]; }
    else {
      if (!bpm) {
        let top = [-1e9];
        for (let t = 76; t < 152; t += 0.1) {
          let q = 0;
          for (const beat of [1, 2, 4, 8]) { const lag = 6000 / t * beat, l = Math.floor(lag), w = lag - l; let v = 0; for (let i = 0; i + l + 1 < F; i++) v += (sum[i] - mean) * ((sum[i + l] - mean) * (1 - w) + (sum[i + l + 1] - mean) * w); q += v / (F - l); }
          if (q > top[0]) top = [q, t];
        }
        bpm = top[1];
      }
      bars ??= 2; S.loop = bars * 240 / bpm * SR;
    }
    const step = 1500 / bpm, near = (q, f) => { let v = 0; for (let j = -1; j <= 2; j++) v = Math.max(v, flux[q][Math.round(f) + j] || 0); return v; };
    let phase = [-1];
    for (let o = 0; o < step * 16; o += 0.5) { let s = 0; for (let f = o; f + step * 12 < F; f += step * 16) s += 1.4 * near(0, f) + near(1, f + step * 4) + near(1, f + step * 12) + 0.3 * near(0, f + step * 8); if (s > phase[0]) phase = [s, o]; }
    // The song starts at the bar line with the biggest lift in level.
    const level = (f) => db(rms(M.subarray(Math.max(0, f * hop), Math.max(1, (f + step * 16) * hop))) + 1e-3);
    let lift = [-1e9, phase[1]];
    for (let f = phase[1] + step * 8; f + step * 32 < F && f < F * 0.6; f += step * 8) { const d = Math.min(level(f), level(f + step * 16)) - level(f - step * 16) + 4 * near(0, f) / (Math.max(...flux[0]) || 1); if (d > lift[0]) lift = [d, f]; }
    // Cut at the right beat, sections repeat cleanly. Elsewhere loops straddle a change.
    let sure = true;
    if (exact && first === undefined) {
      const beat = S.loop / bars / 4, size = Math.floor(S.loop / D), ranked = [], away = (x) => Math.min(Math.abs(x) % S.loop, S.loop - Math.abs(x) % S.loop);
      const accent = (from) => { let v = 0, n = 0; for (let f = from / hop; f + step * 12 < F; f += step * 16, n++) v += 1.4 * near(0, f) + near(1, f + step * 4) + near(1, f + step * 12) + 0.3 * near(0, f + step * 8); return v / Math.max(1, n); };
      for (let h = 0; h < 4 * bars; h++) {
        const from = (phase[1] * hop + h * beat) % S.loop, cuts = []; for (let p = Math.round(from / D); p + size < low.length; p += S.loop / D) { const q = Math.round(p); if (rms(low.subarray(q, q + size)) > 0.005) cuts.push(q); }
        // A loop with a twin elsewhere is a whole section, not a seam.
        const twins = cuts.map((a) => Math.max(...cuts.map((b) => a === b ? -1 : cor(low, low, b - a, a, size, 3))));
        const heard = twins.filter((c) => c > 0.3);
        ranked.push({ from, clean: heard.length ? heard.reduce((x, y) => x + y, 0) / heard.length + 0.5 * heard.filter((c) => c > 0.985).length / heard.length : 0, accent: accent(from), lift: away(lift[1] * hop - from) < beat / 3 ? 1 : 0 });
      }
      const loudest = Math.max(...ranked.map((x) => x.accent), 1e-9);
      for (const x of ranked) x.score = x.clean + 0.12 * x.accent / loudest + 0.04 * x.lift;
      ranked.sort((x, y) => y.score - x.score); lift[1] = ranked[0].from / hop;
      sure = !ranked[1] || ranked[0].score - ranked[1].score > 0.015;
    }
    let zero = (first !== undefined ? (first - S.from) * SR : lift[1] * hop);
    if (first === undefined) { // Snap to the attack itself.
      let top = [-1]; for (let d = -900; d <= 900; d += 24) { let s = 0; for (let b = 0; b < 8; b++) { const p = Math.round(zero + d + b * S.loop / bars); s += Math.log((rms(M.subarray(p, p + 240)) + 1e-4) / (rms(M.subarray(p - 300, p - 24)) + 1e-4)); } if (s > top[0]) top = [s, d]; } zero += top[1] - 24;
    }
    while (zero - S.loop > 0) zero -= S.loop;
    const n = S.n = Math.round(S.loop), cut = (sig, p) => { const o = new Float32Array(n), i0 = Math.floor(p), w = p - i0; for (let i = 0; i < n; i++) o[i] = (sig[i0 + i] || 0) * (1 - w) + (sig[i0 + i + 1] || 0) * w; return o; };
    S.bpm = bpm; S.bars = bars; S.loops = []; for (let p = zero; p + n < M.length + SR / 2; p += S.loop) S.loops.push({ at: p / SR + S.from, l: cut(S.L, p), r: cut(S.R, p) });
    for (const o of S.loops) { o.m = o.l.map((v, i) => (v + o.r[i]) / 2); o.db = db(rms(o.m)); }
    if (!S.loops.some((o) => o.db > -50)) throw new Error('There is no whole loop to hear. The recording is silent or shorter than one loop of ' + r1(S.loop / SR) + ' seconds.');
    // Join the two most alike groups until every section differs from the others.
    const usual = S.loops.map((o) => o.db).sort((a, b) => a - b)[S.loops.length >> 1], loud = S.loops.filter((o) => o.db > Math.max(-50, usual - 20)), close = loud.map((a) => loud.map((b) => exact ? cor(a.m, b.m, 0, 0, n, 3) : 0));
    const groups = loud.map((_, i) => [i]), alike = (a, b) => a.reduce((s, i) => s + b.reduce((q, j) => q + close[i][j], 0), 0) / a.length / b.length;
    for (;;) {
      let top = [-1]; groups.forEach((a, i) => groups.forEach((b, j) => { if (j > i) { const c = alike(a, b); if (c > top[0]) top = [c, i, j]; } }));
      if (top[0] < 0.945 && (groups.length <= 8 || top[0] < 0.6)) break;
      if (top.length < 3) break;
      groups[top[1]].push(...groups.splice(top[2], 1)[0]);
    }
    groups.forEach((g, i) => { groups[i] = g.sort((a, b) => a - b).map((k) => loud[k]); });
    // The repeated section with the least in the melody range is the bed. Others are measured against it.
    const middle = (g) => energy(mag(average(g, 'm'), n / 2, 32768, 32768), 300, 5000), repeated = groups.filter((g) => g.length > 1 && exact);
    const base = S.base = repeated.sort((a, b) => middle(a) / a.length - middle(b) / b.length)[0] ?? [];
    S.bed = base.length ? { l: average(base, 'l'), r: average(base, 'r') } : null;
    groups.sort((a, b) => a[0].at - b[0].at);
    S.parts = {}; groups.forEach((g, i) => { S.parts[String.fromCharCode(65 + i)] = g; });
    const name = (o) => Object.keys(S.parts).find((k) => S.parts[k].includes(o)) ?? '-';
    // A B A B is one phrase twice as long.
    const names = S.loops.map(name), swaps = names.filter((n, i) => names[i + 2] !== undefined && n === names[i + 2] && n !== names[i + 1]).length;
    if (exact && !fixed && bars < 4 && swaps > names.length * 0.3) return map({ bpm, bars: bars * 2, start: first });
    return { bpm: Math.round(bpm * 1000) / 1000, bars, exactLoop: exact, startSure: first !== undefined || (exact && sure), repeat: tries.map((t) => r2(t.lag / SR) + 's ' + r2(t.all)), start: Math.max(0, r2(S.loops[0].at)), loopSeconds: r2(S.loop / SR),
      order: S.loops.map(name).join(' '), bed: S.bed ? name(base[0]) : 'none', sections: Object.entries(S.parts).map(([k, g]) => k + ': ' + g.length + 'x from ' + r1(g[0].at) + 's, ' + r1(g[0].db) + ' dB') };
  }
  function average(g, key) { const o = new Float32Array(S.n); for (const p of g) for (let i = 0; i < S.n; i++) o[i] += p[key][i] / g.length; return o; }

  // ---------------------------------------------------------------- Lead
  // Follow one voice and fit slides. Times are sixteenth steps from the loop start.
  function lead(sig, { lo = 62, hi = 98 } = {}) {
    const steps = S.steps, T = steps * 8, st = S.n / steps, q = 8, C = Math.round((hi - lo) * q) + 1, mags = [], back = [];
    let prev = new Float64Array(C);
    for (let t = 0; t < T; t++) {
      const m = mag(sig, (t + 0.5) * st / 8, 1100, 8192), cur = new Float64Array(C), b = new Int16Array(C);
      mags.push(m);
      for (let c = 0; c < C; c++) {
        const f = hz(lo + c / q); let top = [-1e9, 0];
        for (let d = -24; d <= 24; d++) if (prev[c + d] !== undefined) { const v = prev[c + d] - 0.035 * Math.abs(d); if (v > top[0]) top = [v, c + d]; }
        cur[c] = top[0] + Math.log(at(m, f) + 1e-3) + 0.7 * Math.log(at(m, 2 * f) + 1e-3) - 0.5 * Math.log(at(m, f / 2) + 1e-3); b[c] = top[1];
      }
      prev = cur; back.push(b);
    }
    let c = prev.indexOf(Math.max(...prev)); const path = [];
    for (let t = T - 1; t >= 0; t--) { path[t] = lo + c / q; c = back[t][c]; }
    const top = (m, p, w) => { let b = [0, 1]; const k = m.length * 2 / S.SR; for (let i = Math.max(1, Math.floor(hz(p - w) * k)); i <= hz(p + w) * k; i++) if (m[i] > b[0]) b = [m[i], i]; return [fine(m, b[1]), db(b[0])]; };
    const p = [], d = []; for (let t = 0; t < T; t++) { const [x, y] = top(mags[t], path[t], 0.35); p.push(x); d.push(y); }
    const loud = [...d].sort((a, b) => b - a)[Math.floor(T * 0.1)], on = d.map((v) => v > loud - 12.5);
    // Phrases end at rests, and at a dip where the same voice is struck again.
    const phrases = []; let run = null;
    for (let t = 0; t <= T; t++) {
      const rest = t === T || (!on[t] && !on[t + 1] && !on[t + 2]);
      const struck = run && t - run > 5 && d[t] < d[t - 2] - 4.5 && d[t + 3] > d[t] + 3.5 && Math.abs(p[t + 1] - p[t - 3]) > 0.6 && Math.abs(p[Math.min(T - 1, t + 9)] - p[t - 3]) < 0.4;
      if (run !== null && (rest || struck)) { if (t - run > 3) phrases.push([run, t]); run = null; }
      if (run === null && !rest && on[t]) run = t;
    }
    const x = (t) => (t + 0.5) / 8, notes = [], plan = []; let good = 0, total = 0;
    for (const [a, z] of phrases) {
      const holds = [];
      for (let t = a; t < z;) { const s = Math.round(p[t]); let e = t; while (e < z && Math.abs(p[e] - s) < 0.24) e++; if (e - t >= 3) { const last = holds.at(-1); if (last?.s === s) last.e = e; else holds.push({ s, b: t, e }); } t = Math.max(t + 1, e); }
      if (!holds.length) continue;
      const slides = []; let from = holds[0].b > a + 1 ? Math.round(p[a]) : holds[0].s, begin = a / 8;
      const origin = from;
      holds.forEach((h, i) => {
        if (h.s === from) return;
        const e1 = i ? holds[i - 1].e : a, limit = (holds[i + 1] ? h.e : z); let fit = [1e9];
        for (let s = Math.max(a, e1 - 3); s <= e1 + 1; s += 0.5) for (const len of [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4]) {
          let err = 0; for (let t = Math.max(a, e1 - 3); t < Math.min(limit, h.b + 6); t++) { const u = Math.max(0, Math.min(1, (x(t) - s / 8) / len)); err += Math.abs(from + (h.s - from) * (1 - (1 - u) ** 4) - p[t]); }
          if (err < fit[0]) fit = [err, s / 8, len];
        }
        slides.push({ at: i || h.b > a + 1 ? fit[1] : begin, to: h.s, len: fit[2] }); from = h.s;
      });
      const end = z / 8; let now = origin, clock = begin;
      const push = (s, e, m, bend) => { if (e - s > 0.04) notes.push(bend ? [r2(s), r2(e), m, 118, bend] : [r2(s), r2(e), m, 118]); };
      slides.forEach((s, i) => { const stop = slides[i + 1]?.at ?? end, begins = Math.max(clock, s.at); push(clock, begins, now); let g = Math.min(stop, begins + s.len); if (stop - g < 0.12) g = stop; push(begins, g, now, s.to - now); clock = g; now = s.to; });
      push(clock, end, now); plan.push([a, z]);
    }
    const model = (u) => { const k = notes.find(([s, e]) => u >= s && u < e); return k && k[2] + (k[4] ?? 0) * (1 - (1 - (u - k[0]) / (k[1] - k[0])) ** 4); };
    for (const [a, z] of plan) for (let t = a; t < z; t++) { total++; const m = model(x(t)); if (m !== undefined && Math.abs(m - p[t]) < 0.5) good++; }
    const steady = d.map((v, t) => [v, t]).filter(([v]) => v > loud - 6), partials = [1, 2, 3, 4, 5].map((h) => h === 1 ? [1, 1] : [h, r2(Math.min(1.5, 10 ** (steady.reduce((s, [v, t]) => s + top(mags[t], p[t] + 12 * LOG(h), 0.3)[1] - v, 0) / steady.length / 20)))]);
    const levels = Array.from({ length: steps / 2 }, (_, k) => { const w = d.slice(k * 16, k * 16 + 16).filter((_, i) => on[k * 16 + i]); return w.length ? Math.round(w.reduce((a, b) => a + b) / w.length - loud + 4) : 0; });
    return { notes, within50cents: Math.round(100 * good / Math.max(1, total)) + '%', levelDb: Math.round(loud), partials, levels };
  }

  // ---------------------------------------------------------------- The rest
  // A piano roll of steady tones: pitch: start-end(level, w = wide).
  function held(l, r, skip = []) {
    const steps = S.steps, st = S.n / steps, M = l.map((v, i) => (v + r[i]) / 2), D = l.map((v, i) => (v - r[i]) / 2), rows = {};
    let peak = 0;
    for (let k = 0; k < steps; k++) {
      const m = mag(M, (k + 0.5) * st, 3600, 16384), s = mag(D, (k + 0.5) * st, 3600, 16384), sum = m.map((v, i) => Math.hypot(v, s[i]));
      for (let i = Math.round(hz(47.5) * 32768 / S.SR / 2); i < hz(104) * 16384 / S.SR; i++) if (sum[i] > sum[i - 1] && sum[i] >= sum[i + 1] && sum[i] > 0.0018) {
        const p = fine(sum, i), q = Math.round(p); if (Math.abs(p - q) > 0.3 || skip.some(([a, b, n]) => k + 0.5 > a && k + 0.5 < b && [0, 12, 19, 24].includes(q - n))) continue;
        (rows[q] ??= []).push([k, db(sum[i]), s[i] > m[i] * 0.5]); peak = Math.max(peak, sum[i]);
      }
    }
    const spans = [];
    for (const [q, list] of Object.entries(rows)) { let run = []; const end = () => { if (run.length >= 2) spans.push([+q, run[0][0], run.at(-1)[0] + 1, Math.round(run.reduce((s, x) => s + x[1], 0) / run.length), run.filter((x) => x[2]).length > run.length / 2]); run = []; }; for (const x of list) { if (run.length && x[0] - run.at(-1)[0] > 1) end(); run.push(x); } end(); }
    const keep = spans.filter((s) => s[3] > db(peak) - 27).sort((a, b) => (b[3] + 3 * LOG(b[2] - b[1])) - (a[3] + 3 * LOG(a[2] - a[1]))).slice(0, 34).sort((a, b) => a[0] - b[0]);
    const text = {}; for (const [q, a, b, v, w] of keep) (text[q] ??= []).push(a + '-' + b + '(' + v + (w ? 'w' : '') + ')');
    return Object.entries(text).map(([q, v]) => q + ': ' + v.join(' ')).join(' | ');
  }
  function bass(sig, tops) {
    const steps = S.steps, st = S.n / steps, picks = [];
    for (let k = 0; k < steps * 2; k++) {
      const m = mag(sig, (k + 0.5) * st / 2, 2800, 16384); let top = [0, 0];
      for (let q = 21; q <= 56; q++) { const f = hz(q), score = at(m, f) + 0.8 * at(m, 2 * f) + 0.7 * at(m, 3 * f) + 0.4 * at(m, 4 * f) - 0.7 * at(m, 1.5 * f) - 0.7 * at(m, 2.5 * f) - 0.5 * at(m, f / 2), solid = at(m, f) / Math.max(at(m, f), at(m, 2 * f), 1e-9); if (score * solid > top[0]) top = [score * solid, q]; }
      picks.push(energy(m, 25, 130) > Math.max(0.0002, ((tops?.[0] ?? 0) * 0.09) ** 2) ? top[1] : 0);
    }
    const smooth = picks.map((v, i) => picks[i - 1] === picks[i + 1] ? picks[i + 1] : v), out = [];
    for (let i = 0; i < smooth.length;) { let e = i; while (e < smooth.length && smooth[e] === smooth[i]) e++; if (smooth[i] && e - i >= 2) out.push([i / 2, e / 2, smooth[i]]); i = e; }
    return out;
  }
  // Quiet sections are judged by the song's loudest hit, or a soft pad would read as drums.
  function hits(sig, tops) {
    const steps = S.steps, F = steps * 24, env = (W, ...bands) => { const out = bands.map(() => new Float64Array(F)); for (let x = 0; x < F; x++) { const m = mag(sig, x * S.n / F, W, 512); bands.forEach(([lo, hi], b) => { out[b][x] = Math.sqrt(energy(m, lo, hi)); }); } return out; };
    // A drum fills the gaps between a tone's harmonics, the click of a piano or synth does not.
    // A click is written with a third number: it may hide a drum, it does not prove one.
    const noise = (at, lo, hi) => { const m = mag(sig, at * S.n / steps + 1024, 2048, 2048), k = 2048 / S.SR, v = [...m.slice(Math.round(lo * k), Math.round(hi * k))].sort((a, b) => a - b); return v[v.length >> 2] / (Math.sqrt(v.reduce((x, y) => x + y * y, 0) / v.length) || 1); };
    // A hit is as loud as its peak, which comes after the moment it is noticed.
    const peakFrom = (e, i, span) => { let v = 0; for (let j = 0; j < span; j++) v = Math.max(v, e[(i + j) % F]); return v; };
    const find = (e, ratio, gap = 1, top, late = 1.6, noisy) => { const max = top || Math.max(...e), out = []; for (let i = 0; i < F; i++) { const pre = (e[(i + F - gap) % F] + e[(i + F - gap - 1) % F]) / 2, pk = Math.max(e[i], e[(i + 1) % F], e[(i + 2) % F]); if (pk > max * 0.07 && pk > pre * ratio && (!out.length || i / 24 - out.at(-1)[0] > 0.45)) out.push([r2(((i + late) / 24) % steps), Math.round(db(peakFrom(e, i, late > 2 ? 18 : 5) / max))]); } // One hit rings on, also across the loop point. Its loudest moment is the hit.
      const apart = late > 2 ? 0.9 : 0.3, kept = []; if (noisy) for (const h of out) if (h[1] > -14 && noise(h[0], ...noisy) < noisy[2]) h.push(0);
      for (const h of [...out].sort((a, b) => a.length - b.length || b[1] - a[1])) if (!kept.some(([x]) => Math.min(Math.abs(x - h[0]), steps - Math.abs(x - h[0])) < apart)) kept.push(h);
      // The long window blurs a thump. Its place is the steepest rise in a short one.
      if (late > 2) for (const h of kept) { let best = -1, x = 0; const c = Math.round(h[0] * 24); for (let i = c - 20; i <= c + 6; i++) { const at = (i + F) % F, rise = quick[(at + 2) % F] - quick[(at + F - 2) % F]; if (rise > best) { best = rise; x = at; } } h[0] = r2(x / 24 % steps); }
      return kept.sort((a, b) => a[0] - b[0]).map((x) => x.join(':')).join(' '); };
    // A long window for the lows: a deep 808 wobbles 30 times a second, which is not 30 kicks.
    // Lows need an eighth of the samples, so their bands are written eight times higher.
    const N = sig.length, small = Float32Array.from({ length: Math.floor(N / 8) }, (_, i) => { let v = 0; for (let j = -4; j < 12; j++) v += sig[(i * 8 + j + N) % N]; return v / 16; });
    const low = (W, lo, hi) => Array.from({ length: F }, (_, x) => Math.sqrt(energy(mag(small, x * small.length / F, W, 256), lo * 8, hi * 8)));
    const rows = [low(300, 35, 110), ...env(256, [1500, 6000], [8000, 11800]), ...env(512, [300, 1500])], quick = low(112, 35, 250);
    const ref = tops === 'peak' ? null : tops;
    const all = { low: find(rows[0], 1.35, 9, ref?.[0], 5), snare: find(rows[1], 1.8, 1, ref?.[1], 1.6, [1500, 6000, 0.26]), hat: find(rows[2], 1.8, 1, ref?.[2], 1.6, [8000, 11500, 0.2]), tune: find(rows[3], 1.45, 2, ref?.[3]) };
    // The loudest real hit of each kind. A riser or a held chord is loud too, but it is not one.
    if (tops === 'peak') return Object.values(all).map((text, i) => { const sure = text.split(' ').map((w) => w.split(':')).filter((w) => w.length === 2); return sure.length ? Math.max(...rows[i]) * 10 ** (Math.max(...sure.map((w) => Number(w[1]))) / 20) : 0; });
    return all;
  }
  // Loudness of 16 half-octave bands per step, for the scoring tool.
  const print = (sig) => Array.from({ length: S.steps }, (_, t) => { const m = mag(sig, (t + 0.5) * S.n / S.steps, 2048, 4096); let s = ''; for (let b = 0; b < 16; b++) { const f = hz(28 + 6 * b), k = 4096 / S.SR; let e = 0; for (let i = Math.max(1, Math.floor(f * k)); i <= Math.min(2047, f * Math.SQRT2 * k); i++) e += m[i] ** 2; s += Math.max(0, Math.min(35, Math.round((10 * Math.log10(e + 1e-9) + 75) / 2))).toString(36); } return s; }).join('');

  // What a listener could name at every step: the three strongest tones below and
  // above middle C, one character each, strongest first. `judge` compares two of these.
  const ABC = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  function tones(sig) {
    const st = S.n / S.steps, P = 16384; let out = '';
    for (let k = 0; k < S.steps; k++) {
      const m = mag(sig, (k + 0.5) * st, 3600, P), list = [];
      for (let i = Math.round(hz(44.6) * P / S.SR); i < hz(100.4) * P / S.SR; i++) if (m[i] > m[i - 1] && m[i] >= m[i + 1] && m[i] > 0.001) list.push([Math.round(fine(m, i)), m[i]]);
      list.sort((a, b) => b[1] - a[1]);
      const top = list[0]?.[1] ?? 0;
      for (const low of [true, false]) out += [...new Set(list.filter(([q, v]) => q < 61 === low && q >= 45 && q <= 100 && v > top * 0.02).map(([q]) => q))].slice(0, 3).map((q) => ABC[q - 45]).join('').padEnd(3, '.');
    }
    return out;
  }
  /** Everything `judge` needs from one loop. */
  function ears(sig, tops) {
    const low = bass(sig, tops), h = hits(sig, tops);
    return { tones: tones(sig), low: Array.from({ length: S.steps }, (_, k) => { const n = low.find(([a, b]) => k + 0.5 >= a && k + 0.5 < b); return n && n[2] <= 50 ? (n[2] - 21).toString(36) : '.'; }).join(''), hits: h, bass: low };
  }

  function part(name, { range, full } = {}) {
    const g = S.parts[name]; S.steps = S.bars * 16;
    const l = average(g, 'l'), r = average(g, 'r'), m = l.map((v, i) => (v + r[i]) / 2), same = S.bed ? cor(m, S.bed.l.map((v, i) => (v + S.bed.r[i]) / 2)) : 0, isBed = S.bed && g.includes(S.base[0]);
    // An intro without the beat has nothing to subtract.
    const alone = !S.bed || same < 0.35; full ||= alone;
    const out = { part: name, alone, of: isBed || full ? 'full mix' : 'only what this section adds to the bed' };
    let x = l, y = r; if (S.bed && !isBed && !full) { x = l.map((v, i) => v - S.bed.l[i]); y = r.map((v, i) => v - S.bed.r[i]); }
    const mono = x.map((v, i) => (v + y[i]) / 2);
    out.lead = lead(mono, range);
    out.held = held(x, y, parseInt(out.lead.within50cents) > 80 && !isBed ? out.lead.notes.map(([a, b, n, , bend]) => [a, b, n + (bend ?? 0)]) : []);
    // Hits are measured against the loudest of their section, so a loud intro cannot hide the drums of a quiet one.
    S.tops ??= Object.values(S.parts).map((o) => hits(average(o, 'm'), 'peak')).reduce((a, b) => a.map((v, i) => Math.max(v, b[i])));
    const tops = hits(m, 'peak').map((v, i) => Number(Math.max(v, S.tops[i] * 0.4, 0.004).toPrecision(3))), heard = ears(m, tops);
    Object.assign(out, { bass: heard.bass, hits: heard.hits, tones: heard.tones, low: heard.low, tops, db: r1(db(rms(m))) });
    out.ref = print(m);
    return out;
  }

  // Tones that start and stop together are one chord: start-end:pitch,pitch.
  function chords(held, steps) {
    const spans = held.split(' | ').flatMap((row) => { const [q, list] = row.split(': '); return (list ?? '').split(' ').filter(Boolean).map((t) => { const x = /(\d+)-(\d+)/.exec(t); return { q: +q, a: +x[1], b: +x[2] }; }); }).filter((x) => x.q > 58 && x.q < 89 && x.b - x.a > 2);
    const out = [];
    for (const x of spans.sort((x, y) => (y.b - y.a) - (x.b - x.a))) { const c = out.find((o) => Math.abs(o.a - x.a) < 2 && Math.abs(o.b - x.b) < 3 && !o.n.includes(x.q)); if (c) c.n.push(x.q); else out.push({ a: x.a, b: x.b, n: [x.q] }); }
    const kept = [];
    for (const c of out.filter((o) => o.n.length > 1).sort((x, y) => x.a - y.a)) { const last = kept.at(-1); if (last && c.a < last.b) { if (c.n.length <= last.n.length && c.b <= last.b + 2) continue; last.b = Math.max(last.a + 2, c.a); } kept.push(c); }
    return kept.map((c) => c.a + '-' + c.b + ':' + c.n.sort((x, y) => x - y).join(',')).join(' ');
  }
  // Everything `draft` needs, short enough to copy into a file.
  const text = (notes) => notes.map(([a, b, m, , d]) => a + '-' + b + ':' + m + (d ? (d > 0 ? '+' : '') + d : '')).join(' ');
  // How far the recording sits from A = 440, in semitones. Between two keys every note would round both ways.
  function tuning() {
    let x = 0, y = 0, all = 0;
    for (const g of Object.values(S.parts)) {
      const sig = average(g, 'm');
      for (let p = 0; p < S.n; p += 12000) {
        const m = mag(sig, p, 16384, 32768), k = m.length * 2 / S.SR, top = Math.max(...m.subarray(Math.round(200 * k), Math.round(1500 * k)));
        for (let i = Math.round(200 * k); i < 1500 * k; i++) if (m[i] > top * 0.1 && m[i] > m[i - 1] && m[i] >= m[i + 1]) { const a = TAU * fine(m, i); x += m[i] * Math.cos(a); y += m[i] * Math.sin(a); all += m[i]; }
      }
    }
    return { off: r2(Math.atan2(y, x) / TAU), sure: r2(Math.hypot(x, y) / (all || 1)) };
  }
  function all(options) {
    const top = S.info ?? (S.info = map(options)), real = S.SR, { off, sure } = tuning(), tune = Math.abs(off) > 0.2 && sure > 0.25 ? off : 0;
    // Reading the same samples at a slightly lower rate brings every note back to its key.
    try { S.SR = real * 2 ** (-tune / 12); return everything(top, tune); } finally { S.SR = real; S.tops = null; }
  }
  function everything(top, tune) {
    const parts = {}; let bed; S.tops = null;
    for (const k of Object.keys(S.parts)) {
      const p = part(k), g = S.parts[k], { lead: l } = p, o = parts[k] = {}, own = p.bass;
      if (parseInt(l.within50cents) >= 80 && l.levelDb > g[0].db - 13.5) Object.assign(o, { lead: text(l.notes), fit: l.within50cents, tone: l.partials.map((x) => x[1]).join(' '), levels: l.levels.join(' ') });
      const c = chords(p.held, S.steps); if (c) o.chords = c;
      o.bass = text(own); Object.assign(o, p.hits); o.heard = p.tones + ' ' + p.low + ' ' + p.db + ' ' + p.tops.join(); if (k === top.bed) bed = o; else if (p.alone) o.alone = true;
      // 8 octave bands per half beat, two decibels per digit.
      const w = [...p.ref].map((x) => 10 ** (parseInt(x, 36) / 5)); o.ref = '';
      for (let t = 0; t < S.steps; t += 2) for (let b = 0; b < 16; b += 2) o.ref += Math.min(35, Math.round(5 * Math.log10((w[t * 16 + b] + w[t * 16 + b + 1] + w[t * 16 + b + 16] + w[t * 16 + b + 17]) / 2))).toString(36);
    }
    // Bass that matches the bed is not repeated.
    const at = (b, u) => +(b.split(' ').find((n) => { const [x, y] = n.split(/[-:]/); return u >= +x && u < +y; })?.split(':')[1] ?? 0);
    for (const o of Object.values(parts)) if (bed && o !== bed && !o.alone) { let same = 0; for (let u = 0; u < S.steps; u++) same += at(o.bass, u + 0.5) === at(bed.bass, u + 0.5); if (same > S.steps * 0.7) delete o.bass; }
    // A copying mistake would become a wrong note, so every section carries its own sum.
    for (const o of Object.values(parts)) o.sum = sum(o);
    return JSON.stringify({ bpm: top.bpm, bars: top.bars, exact: top.exactLoop, startSure: top.startSure, order: top.order, bed: top.bed, ...(tune && { tune }), parts });
  }
  const sum = ({ sum: _, ...o }) => { let h = 7; for (const c of JSON.stringify(o)) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0; return h.toString(36); };
  return { S, start, wait, map: (o) => { S.tops = null; return (S.info = map(o)); }, part, all, tuning, ears, sum, peaks: (sig) => hits(sig, 'peak') };
})();
'ready';
