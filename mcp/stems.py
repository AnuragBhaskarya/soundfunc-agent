"""Rebuild the drop of a song from its separated instruments.

Demucs splits the recording. The beat comes from the drum stem, the sung line and
the bass from a pitch tracker, chords from Basic Pitch. Every sound is then shaped
and judged against its own stem, never against the whole mix.

stems.py read SONG WORK OUT.json [--at S] [--as-bpm B] [--bars 8]   split, read, shape, judge
stems.py judge WORK REMAKE.json                                     judge again after an edit
"""
import argparse, copy, json, logging, pathlib, re, struct, subprocess, sys
import numpy as np
import scipy.signal as ss

logging.disable(50)
SR, FPS4 = 44100, 4  # Four looks per sixteenth step.
STEMS = ('drums', 'bass', 'other', 'vocals')
HERE = pathlib.Path(__file__).parent
say = lambda *a: print(*a, file=sys.stderr, flush=True)
db = lambda x: 20 * np.log10(np.maximum(x, 1e-7))
rms = lambda x: float(np.sqrt(np.mean(np.square(x)) + 1e-14))


def split(song, work):
    if all((work / f'{k}.npy').exists() for k in STEMS):
        return
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model
    say('Splitting the song into drums, bass, vocals and the rest. About as long as the song lasts.')
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', str(song), '-vn', '-ac', '2', '-ar', str(SR), '-f', 'f32le', '-'], capture_output=True, check=True).stdout
    x = torch.from_numpy(np.frombuffer(raw, np.float32).copy().reshape(-1, 2).T)
    model = get_model('htdemucs').eval()
    mean, sd = x.mean(), x.std()
    with torch.no_grad():
        out = apply_model(model, ((x - mean) / sd)[None], device='cpu', split=True, overlap=.25, shifts=0)[0] * sd + mean
    work.mkdir(parents=True, exist_ok=True)
    for name, y in zip(model.sources, out):
        np.save(work / f'{name}.npy', y.mean(0).numpy().astype(np.float32))


def band(x, lo, hi, sr=SR):
    return ss.sosfiltfilt(ss.butter(4, [lo, min(hi, sr * .49)], 'band', fs=sr, output='sos'), x)


def envelope(x, hop=64, width=512):
    return np.sqrt(np.convolve(x ** 2, np.ones(width) / width, 'same'))[::hop]


def grid(drums, bass, at=None, bpm=None):
    """Tempo from the kick, the drop where drums and bass arrive together."""
    fps = SR / 64
    e = envelope(band(drums, 30, 120))
    loud = np.array([rms(drums[i:i + SR]) + rms(bass[i:i + SR]) for i in range(0, len(drums) - SR, SR)])
    top = np.percentile(loud, 90)
    if at is None:
        at = next((i for i in range(4, len(loud) - 12) if loud[i:i + 8].min() > .6 * top and loud[i - 4:i - 1].mean() < .5 * top), int(np.argmax(loud > .6 * top))) - 1
    span = e[int(max(0, at) * fps):int((at + 60) * fps)]
    k = np.diff(np.log(span + 1e-3)).clip(0)
    k = np.convolve(k, np.hanning(9), 'same')
    ac = lambda L: float(np.dot(k[:-L], k[L:])) / (len(k) - L)
    beats = [(ac(L) + ac(2 * L) + ac(4 * L), L) for L in (range(int(fps * 60 / 180), int(fps * 60 / 70)) if not bpm else range(int(fps * 60 / bpm * .97), int(fps * 60 / bpm * 1.03) + 1))]
    beat = max(beats)[1]
    bar4 = max((ac(L), L) for L in range(int(beat * 16 * .985), int(beat * 16 * 1.015)))[1] / fps
    first = at + int(np.argmax(span > .4 * span.max())) / fps - .008
    end = first
    while end + bar4 < len(drums) / SR and rms(drums[int(end * SR):int((end + bar4) * SR)]) > .5 * rms(drums[int(first * SR):int((first + bar4) * SR)]):
        end += bar4
    return 960 / bar4, first, max(1, round((end - first) / bar4))


class Song:
    def __init__(self, work, info=None, **want):
        self.x = {k: np.load(work / f'{k}.npy') for k in STEMS}
        if info:
            self.__dict__.update(info)
        else:
            heard, self.first, self.loops = grid(self.x['drums'], self.x['bass'], want.get('at'), want.get('bpm'))
            self.heard = heard
            self.bpm = want.get('as_bpm') or round(heard * 2) / 2
            self.shift = 12 * np.log2(self.bpm / heard)
            self.shift -= self.tuning()
            self.at = 0
        self.bar = 240 / self.heard

    def info(self):
        return {k: float(getattr(self, k)) for k in ('heard', 'first', 'loops', 'bpm', 'shift', 'at')}

    def tuning(self):
        import librosa
        y = self.x['other'][int(self.first * SR):int((self.first + 30) * SR)]
        return float(librosa.estimate_tuning(y=librosa.resample(y, orig_sr=SR * 2 ** (self.shift / 12), target_sr=22050), sr=22050))

    def cut(self, stem, bar, bars, tail=0):
        a = int(round((self.first + bar * self.bar) * SR))
        n = int(round(bars * self.bar * SR)) + tail
        y = self.x[stem][max(0, a):a + n]
        return np.pad(y, (0, n - len(y)))

    def key(self, x, sr=22050):
        """The same samples in the target key."""
        import librosa
        return librosa.resample(x, orig_sr=SR * 2 ** (self.shift / 12), target_sr=sr)


# ---------------------------------------------------------------- Reading

def looks(x, steps):
    """Peak level four times per step."""
    n = steps * FPS4
    return np.array([x[int(i * len(x) / n):int((i + 1) * len(x) / n)].max() for i in range(n)])


def in_order(hits):
    """Sorted by step. Of two hits on one step the louder stays."""
    best = {}
    for at, level in hits:
        best[at] = max(level, best.get(at, level))
    return [[at, best[at]] for at in sorted(best)]


def read_drums(song, bars):
    steps = bars * 16
    loops = [song.cut('drums', b, bars) for b in range(0, int(song.loops) * 4 - bars + 1, bars)][:8]
    e = {}
    for name, lo, hi in (('low', 25, 110), ('mid', 1200, 5000), ('top', 7000, 16000)):
        y = np.median([looks(envelope(band(x, lo, hi), 1, 400), steps) for x in loops], 0)
        e[name] = np.maximum(db(y / y.max()), -40)
    n = steps * FPS4
    hits = {'kick': [], 'snare': [], 'hat': [], 'crash': []}
    after = lambda y, i, a, b: float(np.mean([y[(i + j) % n] for j in range(a, b)]))
    def rises(y, floor, jump):
        for i in range(n):
            before = min(y[i - 1], y[i - 2])
            peak = max(y[i], y[(i + 1) % n])
            if peak > floor and peak - before > jump and y[i] - y[i - 1] >= jump * .4 and (y[i - 1] < y[i]):
                yield i, peak
    def put(name, i, level):
        at = i / FPS4
        # Machine-made music sits on the grid. Only a clear offset is kept.
        at = round(at) if abs(at - round(at)) <= .25 else at
        if not hits[name] or at - hits[name][-1][0] > .6:
            hits[name].append([at % steps, level])
    for i, level in rises(e['low'], -9, 12):
        put('kick', i, level)
    for i, level in rises(e['mid'], -9, 6):
        # A kick clicks and stops. A clap keeps ringing.
        if after(e['mid'], i, 1, 4) > -15 and any(abs(i / 4 - k) < .6 for k, _ in hits['kick']) and i % 16 in (15, 0, 1):
            put('snare', i, level)
    # A clap fills most backbeats, so noise on the other beats is not one.
    beats = [round(a) % 8 for a, _ in hits['snare']]
    if beats:
        main = max(set(beats), key=beats.count)
        hits['snare'] = [h for h in hits['snare'] if round(h[0]) % 8 == main]
    for i, level in rises(e['top'], -20, 6):
        at = i / FPS4
        if any(abs(at - s) < .8 for s, _ in hits['snare']):
            continue
        if after(e['top'], i, 4, 12) > level - 6 and after(e['top'], i, 2, 12) > -5:
            if not any(c == round(at) % steps for c, _ in hits['crash']):
                hits['crash'].append([round(at) % steps, level])
        elif not any(0 <= at - c < 3 for c, _ in hits['crash']):
            put('hat', i, level)
    # A hit just before the end rounds to step 0 of the next round, so it was added last.
    return {k: in_order(v) for k, v in hits.items() if v}


def track_pitch(x, sr, lo, hi, steps, frame, hop, floor):
    import librosa
    f, _, _ = librosa.pyin(x, fmin=lo, fmax=hi, sr=sr, frame_length=frame, hop_length=hop, resolution=.1)
    level = librosa.feature.rms(y=x, frame_length=frame // 2, hop_length=hop)[0]
    m = librosa.hz_to_midi(f)
    n, out = steps * FPS4, []
    for i in range(n):
        a, b = int(i * len(m) / n), max(int(i * len(m) / n) + 1, int((i + 1) * len(m) / n))
        q, v = m[a:b], level[a:b]
        ok = ~np.isnan(q) & (v > floor * level.max())
        out.append(np.median(q[ok]) if ok.mean() > .34 else np.nan)
    return np.array(out)


def to_notes(line, shortest=.5):
    """A pitch curve as held notes. A quick move between two of them is a slide."""
    n, runs = len(line), []
    for i, v in enumerate(line):
        if np.isnan(v):
            continue
        q = round(float(v))
        if runs and runs[-1][1] == i and (runs[-1][2] == q or abs(v - runs[-1][2]) < .62):
            runs[-1][1] = i + 1
        else:
            runs.append([i, i + 1, q])
    runs = [r for r in runs if (r[1] - r[0]) / FPS4 >= shortest]
    out = []
    for r in runs:
        if out and r[2] == out[-1][2] and r[0] - out[-1][1] <= 1:
            out[-1][1] = r[1]
        else:
            out.append(r[:])
    # Notes that nearly touch are sung in one breath.
    for a, b in zip(out, out[1:]):
        if 0 < b[0] - a[1] <= 2:
            a[1] = b[0]
    return [[a / FPS4, b / FPS4, q] for a, b, q in out]


def read_bass(song, bars):
    loops = [song.cut('bass', b, bars) for b in range(0, int(song.loops) * 4 - bars + 1, bars)][:8]
    lines = [track_pitch(song.key(x, 11025), 11025, 27, 220, bars * 16, 2048, 64, .06) for x in loops[:4]]
    stack = np.array(lines)
    line = np.where(np.isnan(stack).mean(0) > .5, np.nan, np.nanmedian(np.where(np.isnan(stack).all(0), 0, stack), 0))
    return to_notes(line, .75)


def read_voice(song, bars):
    """The phrase that is sung most, starting on a whole phrase after the drop."""
    best = None
    for b in range(0, int(song.loops) * 4 - bars + 1, bars):
        x = song.cut('vocals', b, bars)
        if rms(x) < .15 * max(rms(song.cut('other', b, bars)), 1e-6):
            continue
        line = track_pitch(song.key(x), 22050, 110, 900, bars * 16, 2048, 256, .1)
        sung = float((~np.isnan(line)).mean())
        if best is None or sung > best[0] * 1.08:
            best = (sung, b, line)
        if best and b >= best[1] + 4 * bars:
            break
    if not best or best[0] < .12:
        return None, 0
    return to_notes(best[2]), best[1]


def basic_pitch(x):
    import basic_pitch as bp
    import onnxruntime
    global _model
    try:
        _model
    except NameError:
        _model = onnxruntime.InferenceSession(str(next(pathlib.Path(bp.__file__).parent.rglob('nmp.onnx'))))
    x = (x / (np.abs(x).max() + 1e-9)).astype(np.float32)
    W, lap = 43844, 15
    pad = np.concatenate([np.zeros(lap * 256, np.float32), x, np.zeros(W, np.float32)])
    names = [o.name for o in _model.get_outputs()]
    note = [n for n in names if n.endswith(':1')][0]
    rows = [_model.run([note], {_model.get_inputs()[0].name: pad[i:i + W][None, :, None]})[0][0][lap:-lap] for i in range(0, len(x), W - 2 * lap * 256)]
    return np.concatenate(rows)[:len(x) // 256]


def read_chords(song, bars, kicks):
    steps, n = bars * 16, bars * 16 * FPS4
    loops = [song.cut('other', b, bars) for b in range(0, int(song.loops) * 4 - bars + 1, bars)][:8]
    levels = np.array([[np.mean(y[int(i * len(y) / n):int((i + 1) * len(y) / n)] ** 2) for i in range(n)] for y in (band(x, 500, 8000) for x in loops)]) ** .5
    # A loop with a fill or another part in it is left out.
    alike = np.corrcoef(levels)
    keep = np.argsort(-np.median(np.atleast_2d(alike), 0))[:4]
    loops, level = [loops[i] for i in keep], np.median(levels[keep], 0)
    level = db(level / np.percentile(level, 97))
    notes = np.mean([(lambda r: np.array([r[int(i * len(r) / n):max(int(i * len(r) / n) + 1, int((i + 1) * len(r) / n))].mean(0) for i in range(n)]))(basic_pitch(song.key(x))) for x in loops], 0)
    on, spans = False, []
    for i in range(n):
        beat = i % 16 in (0, 1)  # The kick pushes held chords down for a moment.
        if not on and level[i] > -9:
            a = max([round(k * FPS4) for k in kicks if 0 <= i - k * FPS4 <= 2], default=i)
            spans.append([a, n])
            on = True
        elif on and level[i] < -14 and not (beat and level[min(n - 1, i + 2)] > -9):
            spans[-1][1] = i
            on = False
    # A held chord may still change its notes.
    cuts = []
    for a, b in spans:
        edges = [a]
        for i in range(a + 4, b - 3):
            u, v = notes[max(edges[-1], i - 6):i].mean(0)[24:64], notes[i:min(b, i + 6)].mean(0)[24:64]
            move = 1 - np.dot(u, v) / (np.linalg.norm(u) * np.linalg.norm(v) + 1e-9)
            if i % 4 == 0 and move > .16 and i - edges[-1] >= 4:
                edges.append(i)
        cuts += [[p, q] for p, q in zip(edges, edges[1:] + [b])]
    out = []
    for a, b in cuts:
        if b - a < 3:
            continue
        row = notes[a:b].mean(0)
        low = 55 - 21
        top = row[low:86 - 21].max()
        if top < .12:
            continue
        keep = [i + 21 for i in np.argsort(-row) if low <= i < 86 - 21 and row[i] > .42 * top][:6]
        out.append([a / FPS4, b / FPS4, [int(q) for q in sorted(keep)]])
    return out


# ---------------------------------------------------------------- Writing

def text(notes, a, b):
    words = []
    for i, (s, e, q) in enumerate(notes):
        s, e = max(s, a) - a, min(e, b) - a
        if e - s < .3:
            continue
        words.append(f'{s:g}-{min(e, b - a) - (.03 if e == b - a else 0):g}:{q}')
        # The end of a note leans into the next one when they touch.
        if i + 1 < len(notes) and abs(notes[i + 1][0] - notes[i][1]) < .01 and 0 < abs(notes[i + 1][2] - q) <= 7 and e - s > .8 and notes[i][1] <= b:
            words[-1] = f'{s:g}-{e - .25:g}:{q} {e - .25:g}-{e:g}:{q}{notes[i + 1][2] - q:+d}'
    return ' '.join(words)


def overtones(x, line, sr=22050):
    """How loud each overtone of the voice is."""
    n, sums = len(line), np.zeros(16)
    for i, q in enumerate(line):
        if np.isnan(q):
            continue
        mid = int((i + .5) * len(x) / n)
        y = x[max(0, mid - 1024):mid + 1024]
        if len(y) < 2048:
            continue
        s = np.abs(np.fft.rfft(y * np.hanning(2048), 8192))
        f = 440 * 2 ** ((q - 69) / 12)
        for h in range(16):
            c = int(f * (h + 1) * 8192 / sr)
            if c + 12 < len(s):
                sums[h] += s[max(0, c - 10):c + 10].max()
    sums /= sums.max() + 1e-9
    return [[h + 1, round(float(v), 3)] for h, v in enumerate(sums) if v > .003]


def spectrum(clips, root, most, sr=22050, harmonic=False):
    """The sine waves that make up a sound: [ratio to the written note, level, phase]."""
    size, f0 = 65536, 440 * 2 ** ((root - 69) / 12)
    # What only one repeat has, such as a voice leaking in, is not part of the sound.
    m = np.sqrt(np.median([np.abs(np.fft.rfft(y * np.hanning(len(y)), size)) ** 2 / len(y) ** 2 for y in clips], 0))
    f = np.fft.rfftfreq(size, 1 / sr)
    # A tone also stands for the hiss around it, up to halfway to its neighbours.
    total = np.concatenate([[0], np.cumsum(m ** 2)])
    reach = lambda lo, hi: float(np.sqrt(total[min(len(m), int(hi * size / sr))] - total[int(lo * size / sr)]))
    if harmonic:
        rows = []
        for h in range(1, most + 1):
            if f0 * h * 1.03 < sr / 2:
                rows.append([h, reach(f0 * (h - .5), f0 * (h + .5))])
    else:
        wide = max(3, int(1.3 * size / np.median([len(y) for y in clips])))
        tops = ss.argrelmax(m, order=wide)[0]
        tops = tops[(f[tops] > 50) & (f[tops] < 10500) & (f[tops] / f0 < 63)]
        # Quiet treble matters more to the ear than its level says.
        tops = tops[np.argsort(-m[tops] * f[tops] ** .6)][:most]
        tops = np.sort(tops)
        edge = np.sqrt(np.concatenate([[40 ** 2 / f[tops[0]]], f[tops], [10800 ** 2 / f[tops[-1]]]])[:-1] * np.concatenate([f[tops], [10800 ** 2 / f[tops[-1]]]]))
        rows = [[float(f[i] / f0), reach(a, b)] for i, a, b in zip(tops, edge, edge[1:])]
    top = max(v for _, v in rows)
    return [[round(q, 4), round(v / top, 4), round((k * 2.4 + k * k * .37) % 6.28, 2)] for k, (q, v) in enumerate(rows) if v > top * .0008]


def measured_tones(song, doc, bars):
    """Give every chord, bass note and sung note the tone it has in the recording."""
    size, look = doc['bars'] * 16, lambda x, a, b: x[int(a * len(x) / (bars * 16)):int(b * len(x) / (bars * 16))]
    cycle = 64
    loops = {k: [song.key(song.cut(k, b, 4)) for b in range(0, int(song.loops) * 4 - 3, 4)][:8] for k in ('other', 'bass')}
    voice = song.key(song.cut('vocals', song.at, bars))
    found = {}
    for p, part in enumerate(doc['parts']):
        for name in part['use']:
            lane, t = name.split('_')[0], doc['tracks'][name]
            if lane not in ('chords', 'bass', 'lead') or name in found:
                continue
            clips = {}
            for w in t['notes'].split():
                m = re.match(r'([\d.]+)-([\d.]+):(\d+)([+-]\d+)?$', w)
                a, b, q = float(m[1]) + p * size, float(m[2]) + p * size, int(m[3])
                if b - a < .5 or m[4]:
                    continue
                if lane == 'lead':
                    clips.setdefault(q, []).append(look(voice, a, b))
                else:
                    a, b = a % cycle, (b - .01) % cycle
                    n = len(loops['other'][0]) / cycle
                    clips.setdefault(q, []).append([y[int(a * n):int(b * n)] for y in loops['other' if lane == 'chords' else 'bass']])
            found[name] = lane, clips
    # The same written note shares one tone in the bass and the voice.
    for lane, most in (('bass', 14), ('lead', 24)):
        pool = {}
        for l, clips in found.values():
            if l == lane:
                for q, c in clips.items():
                    pool.setdefault(q, []).extend(c)
        if lane == 'bass':
            pool = {q: max(c, key=lambda e: len(e[0])) for q, c in pool.items()}
        else:
            pool = {q: [max(c, key=len)] for q, c in pool.items()}
        bank = {str(q): spectrum(c, q, most, harmonic=True) for q, c in pool.items()}
        for name, (l, _) in found.items():
            if l == lane and bank:
                doc['tracks'][name]['partialsByNote'] = bank
                doc['tracks'][name].pop('partials', None)
    for name, (lane, clips) in found.items():
        if lane == 'chords':
            doc['tracks'][name]['partialsByNote'] = {str(q): spectrum(max(c, key=lambda e: len(e[0])), q, 96) for q, c in clips.items()}


def follow(doc, song, play, bars):
    """Every held sound swells, dips and fades as it does in the recording."""
    import librosa
    steps, size = bars * 16, doc['bars'] * 16
    for stem, lane in (('other', 'chords'), ('bass', 'bass'), ('vocals', 'lead')):
        names = [k for k in doc['tracks'] if k.split('_')[0] == lane]
        if not names:
            continue
        for k in names:
            doc['tracks'][k].update(duck=0, levels=' '.join(['0'] * size * FPS4))
        # Every repeat but the sung one agrees on what the band plays.
        if lane == 'lead':
            want = looks_rms(target(song, stem, bars, True), steps)
        else:
            one = np.median([looks_rms(song.key(song.cut(stem, b, 4)), 64) for b in range(0, int(song.loops) * 4 - 3, 4)], 0)
            want = np.tile(one, bars // 4) if bars >= 4 else one[:steps * FPS4]
        for _ in range(3):
            got = looks_rms(librosa.resample(play(doc, (lane,)), orig_sr=48000, target_sr=22050), steps)
            move = db(want / want.max()) - db(got / got.max())
            for k in names:
                spots = [i for i, p in enumerate(doc['parts']) if k in p['use']]
                step = np.mean([move[i * size * FPS4:(i + 1) * size * FPS4] for i in spots], 0)
                heard = np.mean([got[i * size * FPS4:(i + 1) * size * FPS4] for i in spots], 0) > got.max() * .003
                now = np.array([float(v) for v in doc['tracks'][k]['levels'].split()]) + np.where(heard, step, 0) * .8
                doc['tracks'][k]['levels'] = ' '.join(f'{v:.1f}' for v in np.clip(now, -40, 5.9))


def looks_rms(x, steps):
    n = steps * FPS4
    return np.array([rms(x[int(i * len(x) / n):int((i + 1) * len(x) / n)]) for i in range(n)])


def write(song, bars, part_bars, title, slug):
    say('Reading the drums, bass, voice and chords.')
    cycle = 4
    drums, bass = read_drums(song, cycle), read_bass(song, cycle)
    voice, at = read_voice(song, bars)
    song.at = at
    chords = read_chords(song, cycle, [k for k, _ in drums.get('kick', [])])
    steps, size = bars * 16, part_bars * 16
    tracks, parts = {}, []
    if voice:
        x = song.key(song.cut('vocals', at, bars))
        tone = overtones(x, track_pitch(x, 22050, 110, 900, steps, 2048, 256, .1))
    for p in range(bars // part_bars):
        a, use = p * size, []
        tag = '' if p == 0 else '_' + chr(97 + p)
        b = a % (cycle * 16)
        def lane(name, body):
            # Equal bars share one track.
            twin = next((k for k, v in tracks.items() if k.split('_')[0] == name and v == body), None)
            if not twin:
                twin = name + tag
                tracks[twin] = body
            use.append(twin)
        if voice and (notes := text(voice, a, a + size)):
            lane('lead', {'kit': 'glide', 'notes': notes, 'partials': tone, 'cutoff': 20000, 'delay': .06, 'room': .22, 'gainDb': -12, 'lock': True})
        stabs = [[max(s, b) - b, min(e, b + size) - b, q] for s, e, q in chords if min(e, b + size) - max(s, b) > .5]
        if stabs:
            names, words = {}, []
            for s, e, q in stabs:
                k = next((k for k, v in names.items() if v == q), None)
                if k is None:
                    k = q[0]
                    while k in names:
                        k += 1
                    names[k] = q
                words.append(f'{s:g}-{e - .03:g}:{k}')
            lane('chords', {'kit': 'stab', 'cutoff': 20000, 'attackMs': 3, 'releaseMs': 12, 'notes': ' '.join(words), 'chords': {str(k): v for k, v in names.items()}, 'gainDb': -30, 'lock': True})
        if notes := text(bass, b, b + size):
            lane('bass', {'kit': 'bass', 'notes': notes, 'scoop': 0, 'cutoff': 20000, 'distortion': 0, 'drive': 0, 'gainDb': -8, 'lock': True})
        for name, kit in (('kick', 'kick'), ('snare', 'snare'), ('hat', 'openhat'), ('crash', 'crash')):
            mine = [(s - b, v) for s, v in drums.get(name, []) if b <= s < b + size]
            if mine:
                top = max(v for _, v in drums[name])
                body = {'kit': kit, 'hits': ' '.join(f'{s:g}:{min(0, v - top):.0f}' for s, v in mine), 'gainDb': -6, 'lock': True}
                lane(name, body)
        parts.append({'label': f'Part {p + 1}', 'use': use})
    return {'id': slug, 'title': title, 'bpm': song.bpm, 'bars': part_bars, 'loud': 0, 'linear': 'knee', 'stems': song.info(), 'tracks': tracks, 'parts': parts}


# ---------------------------------------------------------------- Hearing ourselves

class Player:
    def __init__(self):
        self.p = subprocess.Popen(['node', str(HERE / 'render-lanes.mjs')], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def __call__(self, doc, only, parts=None):
        name = lambda u: u.split('_')[0]
        # The kick comes along unheard, because it pushes the others down.
        chosen = [{'label': q['label'], 'use': [u for u in q['use'] if name(u) in only or name(u) == 'kick']} for i, q in enumerate(doc['parts']) if parts is None or i in parts]
        silent = [not any(name(u) in only for u in q['use']) for q in chosen]
        ask = {'bpm': doc['bpm'], 'bars': doc['bars'], 'tracks': doc['tracks'], 'play': [u for u in doc['tracks'] if name(u) in only], 'parts': [q for q, s in zip(chosen, silent) if not s]}
        if not ask['parts']:
            return None
        self.p.stdin.write((json.dumps(ask) + '\n').encode())
        self.p.stdin.flush()
        n = struct.unpack('<I', self.p.stdout.read(4))[0]
        if not n:
            raise RuntimeError('This lane could not be played.')
        y = np.frombuffer(self.p.stdout.read(n), np.float32)
        size = len(y) // len(ask['parts'])
        out, k = [], 0
        for s in silent:
            out.append(np.zeros(size, np.float32) if s else y[k * size:(k + 1) * size])
            k += not s
        return np.concatenate(out)


GROUPS = {'drums': ('kick', 'snare', 'hat', 'crash'), 'bass': ('bass',), 'other': ('chords',), 'vocals': ('lead',)}
_mel = {}


def picture(x, steps, sr=22050):
    """Loudness in 40 bands, four times per step, in decibels."""
    import librosa
    if sr not in _mel:
        _mel[sr] = librosa.filters.mel(sr=sr, n_fft=1024, n_mels=40, fmin=30, fmax=10500)
    s = np.abs(librosa.stft(x, n_fft=1024, hop_length=128)) ** 2
    m = _mel[sr] @ s
    n = steps * FPS4
    return 10 * np.log10(np.array([m[:, int(i * m.shape[1] / n):max(int(i * m.shape[1] / n) + 1, int((i + 1) * m.shape[1] / n))].mean(1) for i in range(n)]) + 1e-9)


def far(a, b):
    """Average difference of two pictures, where either is audible. Treble counts as ears count it."""
    import librosa
    tilt = 4 * np.log2(librosa.mel_frequencies(n_mels=42, fmin=30, fmax=10500)[1:-1] / 200)
    a, b = a + tilt, b + tilt
    top = max(a.max(), b.max())
    a, b = np.maximum(a, top - 45), np.maximum(b, top - 45)
    w = np.maximum(a, b) - (top - 45)
    return float((np.abs(a - b) * w).sum() / (w.sum() + 1e-9))


KNOBS = {
    'kick': {'gainDb': (2, -20, 0), 'decay': (1.5, 1, 20), 'cutoff': (80, 90, 6000), 'sweep': (.08, 0, 1.2), 'pitch': (2, 24, 45), 'drive': (.2, 0, 1), 'length': (.4, .5, 3)},
    'snare': {'gainDb': (2, -24, 3), 'decay': (.8, .3, 14), 'cutoff': (3000, 2000, 19000), 'pitch': (4, 40, 90), 'length': (.5, .4, 3.5), 'room': (.15, 0, .8)},
    'hat': {'gainDb': (2, -36, 3), 'decay': (4, 2, 60), 'cutoff': (3000, 4000, 19000), 'length': (.3, .2, 2), 'room': (.1, 0, .6)},
    'crash': {'gainDb': (2, -40, 3), 'decay': (1, .3, 14), 'cutoff': (3000, 4000, 19000), 'attackMs': (30, 1, 180)},
    # Bass, chords and voice already have their measured tone.
}


def target(song, stem, bars, voiced):
    """What each stem plays while the chosen phrase is sung."""
    return song.key(song.cut(stem, song.at if voiced else 0, bars))


def shape(doc, song, play, bars):
    import librosa  # noqa: F401  Loaded once, before the threads need it.
    from concurrent.futures import ThreadPoolExecutor
    kits = json.loads(subprocess.run(['node', '--input-type=module', '-e', f"import {{KIT}} from {json.dumps(str(HERE / 'lib/kit.mjs'))};console.log(JSON.stringify(KIT))"], capture_output=True, check=True, text=True).stdout)
    mine = lambda name: [t for k, t in doc['tracks'].items() if k.split('_')[0] == name]
    # The groups do not depend on each other, so they are shaped side by side.
    work = [(stem, [n for n in names if mine(n) and n in KNOBS]) for stem, names in GROUPS.items()]
    with ThreadPoolExecutor(3) as pool:
        for stem, names, tracks in pool.map(lambda w: (*w, shape_group(copy.deepcopy(doc), song, bars, kits, *w)), [w for w in work if w[1]]):
            for k in doc['tracks']:
                if k.split('_')[0] in names:
                    doc['tracks'][k] = tracks[k]


def shape_group(doc, song, bars, kits, stem, names):
    import librosa
    steps, size, play = bars * 16, doc['bars'] * 16, Player()
    mine = lambda name: [t for k, t in doc['tracks'].items() if k.split('_')[0] == name]
    full = picture(target(song, stem, bars, True), steps)
    # Two parts are enough to shape a sound. The judge hears all of them.
    heard = sorted(sorted(range(len(doc['parts'])), key=lambda i: -len({u.split('_')[0] for u in doc['parts'][i]['use']} & set(names)))[:2])
    want = np.concatenate([full[i * size * FPS4:(i + 1) * size * FPS4] for i in heard])

    def score():
        got = picture(librosa.resample(play(doc, names, heard), orig_sr=48000, target_sr=22050), len(heard) * size)
        # Equal loudness first, so only the character counts.
        return far(want, got + 10 * np.log10(np.mean(10 ** (want / 10)) / np.mean(10 ** (got / 10))))

    best = first = score()
    for scale in (2, 1, .5):
        for name in names:
            for knob, (step, lo, hi) in KNOBS[name].items():
                old = mine(name)[0].get(knob, kits[mine(name)[0]['kit']].get(knob, 2 if knob == 'saw' else 0))
                for d in (step * scale, -step * scale):
                    new = round(float(np.clip(old + d, lo, hi)), 3)
                    if new == old:
                        continue
                    for t in mine(name):
                        t[knob] = new
                    now = score()
                    if now < best - .01:
                        best = now
                        break
                    for t in mine(name):
                        t[knob] = old
    say(f'Shaped the {stem}: {first:.1f} dB away, now {best:.1f}')
    play.p.stdin.close()
    return doc['tracks']


def ceiling(y, kind):
    """The output stage of rack.js."""
    if kind == 'knee':
        a = np.abs(y)
        return np.where(a <= .7, y, np.sign(y) * (.7 + .28 * np.tanh((a - .7) / .28)))
    return np.clip(y, -1, 1) if kind else .95 * np.tanh(y)


def squashed(y, kind):
    out = ceiling(y, kind)
    # A plain change of volume is not distortion.
    return rms(out - y * np.dot(out, y) / np.dot(y, y)) / rms(out)


def balance(doc, song, play, bars):
    """Every group is as loud against the drums as in the recording."""
    mine = lambda name: [t for k, t in doc['tracks'].items() if k.split('_')[0] == name]
    want = {s: db(rms(target(song, s, bars, True))) for s in GROUPS}
    for _ in range(3):
        got = {}
        for stem, names in GROUPS.items():
            y = play(doc, names)
            if y is not None:
                got[stem] = db(rms(y))
        for stem in got:
            if stem == 'drums':
                continue
            move = (want[stem] - want['drums']) - (got[stem] - got['drums'])
            for n in GROUPS[stem]:
                for t in mine(n):
                    t['gainDb'] = round(float(np.clip(t['gainDb'] + move, -58, 3)), 1)


    # As loud as it gets while the ceiling only touches the loudest peaks.
    everything = play(doc, sum(GROUPS.values(), ()))
    room = next(g for g in np.arange(12, -40, -.5) if squashed(everything * 10 ** (g / 20), 'knee') <= .03)
    for t in doc['tracks'].values():
        t['gainDb'] = round(float(np.clip(t['gainDb'] + room, -58, 3)), 1)


def judge(doc, song, play, bars):
    """Our instruments against the same instruments of the recording."""
    import librosa
    steps, out = bars * 16, {}
    ours = {s: play(doc, n) for s, n in GROUPS.items()}
    flat = lambda a, b: float(np.corrcoef(np.maximum(a, a.max() - 30).ravel(), np.maximum(b, b.max() - 30).ravel())[0, 1])
    level = {s: (db(rms(target(song, s, bars, True))), None if y is None else db(rms(y))) for s, y in ours.items()}
    for stem, y in ours.items():
        if y is None:
            if level[stem][0] > level['drums'][0] - 16:
                out[stem] = {'ok': False, 'why': 'The recording plays this and the remake does not.'}
            continue
        x, y = target(song, stem, bars, True), librosa.resample(y, orig_sr=48000, target_sr=22050)
        row = out[stem] = {'level': round(float((level[stem][1] - level['drums'][1]) - (level[stem][0] - level['drums'][0])), 1)}
        if stem == 'drums':
            for name, lo, hi, need in (('kick', 25, 110, .75), ('clap', 1200, 5000, .6), ('hats', 6000, 10800, .5)):
                a, b = (np.maximum(db((lambda q: q / q.max())(looks(envelope(band(z, lo, hi, 22050), 1, 200), steps))), -30) for z in (x, y))
                row[name] = round(float(np.corrcoef(a, b)[0, 1]), 2)
                row.setdefault('ok', True)
                row['ok'] &= row[name] >= need
        elif stem in ('bass', 'vocals'):
            lo, hi, sr, fr, hop, floor = (27, 220, 11025, 2048, 64, .06) if stem == 'bass' else (110, 900, 22050, 2048, 256, .1)
            z = [librosa.resample(v, orig_sr=22050, target_sr=sr) if sr != 22050 else v for v in (x, y)]
            a, b = (track_pitch(v, sr, lo, hi, steps, fr, hop, floor) for v in z)
            both = ~np.isnan(a) & ~np.isnan(b)
            row['notes'] = round(float((np.abs(a - b)[both] < .75).mean()), 2)
            row['when'] = round(float((np.isnan(a) == np.isnan(b)).mean()), 2)
            row['ok'] = row['notes'] >= .85 and row['when'] >= .75
        else:
            c = []
            for v in (x, y):
                k = np.abs(librosa.cqt(v, sr=22050, hop_length=256, fmin=librosa.midi_to_hz(55), n_bins=36, bins_per_octave=12))
                n = steps * 2
                c.append(np.array([k[:, int(i * k.shape[1] / n):int((i + 1) * k.shape[1] / n)].mean(1) for i in range(n)]))
            a, b = c
            on = a.sum(1) > .2 * np.percentile(a.sum(1), 95)
            row['notes'] = round(float(np.mean([np.dot(p, q) / (np.linalg.norm(p) * np.linalg.norm(q) + 1e-9) for p, q in zip(a[on], b[on])])), 2)
            row['when'] = round(float(np.corrcoef(a.sum(1), b.sum(1))[0, 1]), 2)
            row['ok'] = row['notes'] >= .8 and row['when'] >= .6
        row['ok'] = bool(row['ok'] and abs(row['level']) <= 2.5)
    y = play(doc, sum(GROUPS.values(), ()))
    crushed = round(squashed(y, doc.get('linear')), 3)
    a, b = picture(sum(target(song, s, bars, True) for s in GROUPS), steps), picture(librosa.resample(ceiling(y, doc.get('linear')), orig_sr=48000, target_sr=22050), steps)
    b += 10 * np.log10(np.mean(10 ** (a / 10)) / np.mean(10 ** (b / 10)))
    whole = round(float(np.corrcoef(np.maximum(a, a.max() - 45).ravel(), np.maximum(b, a.max() - 45).ravel())[0, 1]), 2)
    out['mix'] = {'level': 0, 'distortion': crushed, 'alike': whole, 'ok': crushed <= .08 and whole >= .75}
    return out


def main():
    p = argparse.ArgumentParser()
    p.add_argument('command', choices=['read', 'judge'])
    p.add_argument('paths', nargs='+')
    p.add_argument('--at', type=float)
    p.add_argument('--as-bpm', type=float)
    p.add_argument('--bpm', type=float)
    p.add_argument('--bars', type=int, default=8)
    p.add_argument('--title', default='')
    p.add_argument('--id', default='song')
    p.add_argument('--notes-only', action='store_true')
    o = p.parse_args()
    if o.command == 'read':
        source, work, out = o.paths
        work = pathlib.Path(work)
        split(source, work)
        song = Song(work, at=o.at, as_bpm=o.as_bpm, bpm=o.bpm)
        bars = min(o.bars, int(song.loops) * 4)
        doc = write(song, bars, 2, o.title, o.id)
        if o.notes_only:
            print(json.dumps({'heard': song.info(), 'doc': doc}))
            return
        play = Player()
        measured_tones(song, doc, bars)
        shape(doc, song, play, bars)
        follow(doc, song, play, bars)
        balance(doc, song, play, bars)
    else:
        work, out = o.paths
        doc = json.loads(pathlib.Path(out).read_text())
        song, play = Song(pathlib.Path(work), doc['stems']), Player()
        bars = doc['bars'] * len(doc['parts'])
        # Instruments the user asked to leave out are left out of the recording too.
        for stem in doc.get('leaveOut', []):
            GROUPS.pop(stem)
    scores = judge(doc, song, play, bars)
    if o.command == 'read':
        pathlib.Path(out).write_text(json.dumps(doc))
    print(json.dumps({'heard': song.info(), 'scores': scores}))


if __name__ == '__main__':
    main()
