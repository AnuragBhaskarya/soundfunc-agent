#!/usr/bin/env python3
"""
Lightweight audio intelligence worker for soundfunc-mcp.
Uses Python stdlib + numpy + ffmpeg (+ yt-dlp when URL given).
"""

import hashlib
import json
import math
import os
import shutil
import struct
import subprocess
import sys
import wave
import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

CACHE_DIR = '/tmp/soundfunc-mcp-cache'
NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']


def m2n(m):
    if m <= 0:
        return 'REST'
    return f'{NOTES[m % 12]}{m // 12 - 1}'


def ensure_ytdlp():
    os.makedirs(CACHE_DIR, exist_ok=True)
    path = shutil.which('yt-dlp')
    if path:
        return path
    raise RuntimeError('Give an audio file. Links are not downloaded.')


def resolve_audio_source(source):
    if os.path.isfile(source):
        return source
    if not (source.startswith('http://') or source.startswith('https://')):
        raise FileNotFoundError(f'Audio source not found: {source}')
    os.makedirs(CACHE_DIR, exist_ok=True)
    key = hashlib.sha1(source.encode('utf-8')).hexdigest()[:16]
    for ext in ('m4a', 'webm', 'opus', 'mp3', 'wav', 'ogg'):
        cand = os.path.join(CACHE_DIR, f'{key}.{ext}')
        if os.path.isfile(cand) and os.path.getsize(cand) > 1000:
            return cand
    ytd = ensure_ytdlp()
    out_tpl = os.path.join(CACHE_DIR, f'{key}.%(ext)s')
    proc = subprocess.run(
        [ytd, '-f', 'bestaudio[ext=m4a]/bestaudio', '--no-playlist', '-o', out_tpl, source],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    for fn in os.listdir(CACHE_DIR):
        if fn.startswith(key + '.'):
            return os.path.join(CACHE_DIR, fn)
    raise RuntimeError(f'yt-dlp failed: {proc.stderr[-300:]}')


def decode_slice(src_path, start_sec=0.0, dur_sec=None, sr=44100, channels=2):
    os.makedirs(CACHE_DIR, exist_ok=True)
    tmp_wav = os.path.join(CACHE_DIR, f'slice_{os.getpid()}.wav')
    cmd = ['ffmpeg', '-y', '-v', 'error']
    if start_sec and start_sec > 0:
        cmd += ['-ss', f'{start_sec:.4f}']
    cmd += ['-i', src_path]
    if dur_sec is not None:
        cmd += ['-t', f'{dur_sec:.4f}']
    cmd += ['-ar', str(sr), '-ac', str(channels), tmp_wav]
    subprocess.run(cmd, check=True)
    try:
        with wave.open(tmp_wav, 'rb') as w:
            actual_sr = w.getframerate()
            ch = w.getnchannels()
            raw = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
            if ch > 1:
                raw = raw.reshape(-1, ch)
        return raw, actual_sr
    finally:
        if os.path.exists(tmp_wav):
            os.remove(tmp_wav)


def compute_hpss(sig_1d, sr=44100, n_fft=4096, hop=441):
    if len(sig_1d) < n_fft + hop:
        sig_1d = np.pad(sig_1d, (0, n_fft + hop - len(sig_1d)))
    win = np.hanning(n_fft).astype(np.float32)
    frames = sliding_window_view(sig_1d, n_fft)[::hop] * win
    mag = np.abs(np.fft.rfft(frames, axis=1)).astype(np.float32)
    ph = np.pad(mag, ((7, 7), (0, 0)), mode='edge')
    h_mag = np.median(sliding_window_view(ph, 15, axis=0), axis=2)
    pv = np.pad(mag, ((0, 0), (5, 5)), mode='edge')
    p_mag = np.median(sliding_window_view(pv, 11, axis=1), axis=2)
    h_mask = (h_mag ** 2) / (h_mag ** 2 + p_mag ** 2 + 1e-6)
    harm = mag * h_mask
    perc = mag * (1.0 - h_mask)
    fr = np.fft.rfftfreq(n_fft, 1.0 / sr)
    return harm, perc, fr, n_fft / 1.0


def estimate_grid(sig, sr, requested_bpm=None):
    """Rank constant 4/4 grids. Phase is an onset anchor, not a downbeat detector."""
    hop = round(sr * .005)
    size = 1024
    if len(sig) < size * 3:
        raise ValueError('Too little audio to estimate a grid')
    frames = sliding_window_view(sig[:45 * sr], size)[::hop]
    # Compress before differencing so a loud sub does not drown out the hats.
    mag = np.sqrt(np.abs(np.fft.rfft(frames * np.hanning(size), axis=1)))
    flux = np.maximum(0, mag[2:] - mag[:-2]).sum(axis=1)
    threshold = np.median(flux) + .12 * (flux.max() - np.median(flux))
    peaks = np.flatnonzero((flux > threshold) & (flux == sliding_window_view(
        np.pad(flux, 8), 17).max(axis=1)))
    times = (size / 2 + (peaks + 1) * hop) / sr
    weights = flux[peaks]
    # A cropped file can start on the beat, before the first FFT centre.
    if np.max(np.abs(sig[:size // 2])) > .12 * np.max(np.abs(sig[:sr])):
        times = np.r_[0., times]
        weights = np.r_[max(.001, flux.max()), weights]
    if len(times) < 3:
        return {'bpm': requested_bpm or 120., 'anchor': 0., 'candidates': [],
                'warning': 'No reliable pulse. Set bpm and t0 manually.'}

    weights = weights / weights.sum()

    def rank(bpms):
        # Circular concentration tolerates missing hits. Prefer an eighth pulse
        # over a sixteenth-only fit, but retain alternative metrical readings.
        phase = np.exp(2j * np.pi * bpms[:, None] * times / 60)
        def strength(z):
            return np.abs((z * weights).sum(axis=1))
        return .28 * strength(phase) + .47 * strength(phase**2) + .25 * strength(phase**4)

    coarse = np.arange(75., 201., .25)
    scores = rank(coarse)
    candidates = []
    for i in np.argsort(-scores):
        if any(abs(c['bpm'] - coarse[i]) < 3 for c in candidates):
            continue
        fine = np.arange(coarse[i] - .25, coarse[i] + .251, .01)
        fit = rank(fine)
        k = int(fit.argmax())
        candidates.append({'bpm': round(float(fine[k]), 2), 'strength': round(float(fit[k]), 3)})
        if len(candidates) == 4:
            break
    candidates.sort(key=lambda c: -c['strength'])
    bpm = requested_bpm or candidates[0]['bpm']
    tick = 15 / bpm
    phase = np.angle(np.sum(weights * np.exp(2j * np.pi * (times - times[0]) / tick)))
    anchor = max(0., times[0] + phase * tick / (2 * np.pi))
    errors = (times - anchor + tick / 2) % tick - tick / 2
    return {'bpm': bpm, 'anchor': round(float(anchor), 4), 'candidates': candidates,
            'onsets': len(times), 'medianGridErrorMs': round(float(np.median(abs(errors))) * 1000, 1)}


def cmd_study(args):
    """Find separated phrases in a demo reel and measure bass before choosing a note grid."""
    start = float(args.get('start_sec', 0))
    x, sr = decode_slice(resolve_audio_source(args['source']), start,
                         float(args.get('max_sec', 240)), sr=16000, channels=1)
    if len(x) < sr // 2:
        raise ValueError('Study needs at least half a second of audio')
    frame = sr // 50
    rms = np.sqrt((x[:len(x)//frame*frame].reshape(-1, frame)**2).mean(axis=1))
    threshold = max(1.e-4, float(np.percentile(rms, 95)) * 10**(-15/20))
    active = np.flatnonzero(rms > threshold)
    regions = []
    for group in np.split(active, np.flatnonzero(np.diff(active) > 13) + 1):
        if len(group) < 6:
            continue
        regions.append([round(start + int(group[0]) / 50, 3),
                        round(start + (int(group[-1]) + 1) / 50, 3)])

    windows = []
    for i in range(0, len(x), sr * 2):
        part = x[i:i + sr * 2]
        if len(part) < sr // 2:
            break
        mag = abs(np.fft.rfft(part * np.hanning(len(part))))
        freq = np.fft.rfftfreq(len(part), 1 / sr)
        band = (freq >= 25) & (freq < 135)
        power = mag**2
        pct = 100 * float(power[band].sum() / (power.sum() + 1e-10))
        peak = float(freq[band][mag[band].argmax()]) if pct >= 2 else None
        windows.append({'startSec': start + i / sr, 'lowPct': round(pct, 1),
                        'lowPeakHz': round(peak, 1) if peak else None})
    grid = estimate_grid(x, sr, args.get('bpm'))
    grid['anchor'] = round(start + grid['anchor'], 4)
    return {'startSec': start, 'durationSec': round(len(x)/sr, 3),
            'grid': grid,
            'loudRegionsSec': regions, 'bassWindows': windows,
            'belowEngineFloor': any((w['lowPeakHz'] or 135) < 50 for w in windows)}


def event_map(mid, sr, start):
    hop = sr // 200
    dur = len(mid) / sr

    def stamp(t):
        return round(float(start + min(dur, max(0., t))), 4)

    def runs(mask):
        edges = np.diff(np.r_[0, mask.astype(int), 0])
        return zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1))

    # 5 ms full-band level localizes edits. A separate 50 ms FFT detects
    # sub energy even when a bright, continuous lead masks a bass entrance.
    rms = np.sqrt((mid[:len(mid)//hop*hop].reshape(-1, hop)**2).mean(axis=1))
    quiet = rms < max(1e-5, np.percentile(rms, 95) * .032)
    gaps = [[stamp(a/200), stamp(b/200)] for a,b in runs(quiet) if b-a >= 6]
    n = sr // 20
    frames = sliding_window_view(np.pad(mid, n//2), n)[::hop]
    spec = np.abs(np.fft.rfft(frames * np.hanning(n), axis=1))
    low = np.linalg.norm(spec[:, 1:8], axis=1)
    frac = low / np.maximum(1e-8, np.linalg.norm(spec, axis=1))
    gate = max(.16 * low.max(), .05 * spec.max(), .005)
    events = []
    # A pulsing sub can remain above the threshold across several attacks.
    # Split sustained runs on a rapid rise from a stable local floor.
    spans = []
    for a,b in runs((low > gate) & (frac > .34)):
        cuts = [a]
        for k in range(a+20, b-16):
            if low[k] < 1.22*np.median(low[k-12:k-5]) or k-cuts[-1] < 20:
                continue
            if low[k] < np.max(low[k-4:k+5]):
                continue
            if low[k]-low[k-4] < .1*low[k]:
                continue
            cuts.append(k-2)
        spans.extend(zip(cuts, [*cuts[1:], b]))
    for a,b in spans:
        if b-a < 8:
            continue
        # Refine with a steep level rise if the onset borders a quiet gap.
        left = max(0, a-5)
        local = rms[left:a+6]
        onset = a
        if len(local) and local.min() < .3 * local.max():
            onset = left + int(np.argmax(np.diff(np.r_[local[0], local])))
        if events:
            onset = max(onset, round((events[-1]['end']-start)*200))
        stop = min(len(mid), b*hop)
        segment = mid[onset*hop:stop]
        event = {'at': stamp(onset/200), 'end': stamp(b/200)}
        if len(segment) >= .085*sr:
            amp, df = spectrum(segment[len(segment)//4:], sr)
            peaks = peaks_in(amp, df, 25, 150)
            if peaks:
                hz = peaks[0][1]
                event.update(tailHz=round(hz, 1), note=m2n(round(midi_at(hz))))
        # A sustained entrance after low activity is a candidate, not a downbeat.
        if b-a >= 80 and a >= 30:
            pre = np.median(low[max(0,a-160):a])
            post = np.median(low[a:min(b,a+100)])
            gain = 20 * math.log10(post / max(1e-7, pre))
            if gain >= 6:
                event['riseDb'] = round(gain, 1)
        events.append(event)

    return gaps, events, spec


def cmd_recreate(args):
    from sections import analyze
    start = args.get('start_sec',0)
    duration = args.get('seconds',30)
    if not 0 < duration <= 30 or start < 0:
        raise ValueError('Select a short edit of up to 30 seconds.')
    raw,sr = decode_slice(resolve_audio_source(args['source']),start,duration,sr=16000,channels=2)
    mid = raw.mean(axis=1)
    if len(mid)<sr/2 or np.max(abs(mid))<1e-5:
        raise ValueError('Need at least half a second of audible music.')
    gaps,events,spec = event_map(mid,sr,0)
    guide = None
    if args.get('lead_stem'):
        isolated, _ = decode_slice(args['lead_stem'], start, duration, sr=sr, channels=2)
        guide = isolated.mean(axis=1)
        if abs(len(guide)-len(mid))>round(.02*sr) or np.max(abs(guide),initial=0)<1e-5:
            raise ValueError('Supply a non-silent lead stem aligned to the original excerpt.')
        guide = np.pad(guide[:len(mid)], (0,max(0,len(mid)-len(guide))))
    result = analyze(mid,sr,events,spec,args,motif_lag,guide)
    result['grid'] = estimate_grid(mid,sr,args.get('bpm'))
    result['duration'] = len(mid)/sr
    return result


def cmd_timeline(args):
    """Independent clocks for low onsets, short silences and pitched content."""
    start = float(args.get('start_sec', 0))
    seconds = float(args.get('max_sec', 20))
    if not 0 < seconds <= 60:
        raise ValueError('Use 0 < seconds <= 60. Advance start_sec for the next section.')
    raw, sr = decode_slice(resolve_audio_source(args['source']), start, seconds, sr=16000, channels=2)
    if len(raw) < sr // 2:
        raise ValueError('Timeline needs at least half a second of audio')
    mid = raw.mean(axis=1)
    side = .5 * (raw[:, 0] - raw[:, 1])
    lead = side if args.get('prefer_side') else mid
    grid = estimate_grid(mid, sr, args.get('bpm'))
    grid['anchor'] = round(start + grid['anchor'], 4)
    step = 15 / grid['bpm']
    gaps, events, _ = event_map(mid, sr, start)
    dur = len(mid) / sr

    def stamp(t):
        return round(start + t, 4)

    def note(hz):
        return [m2n(round(midi_at(hz))), round(hz, 1)]

    rows = []
    for i in range(math.ceil(dur / step)):
        a, b = round(i * step * sr), min(len(mid), round((i+1) * step * sr))
        if b-a < sr * .035:
            break
        mag, df = spectrum(lead[a:b], sr)
        peaks = peaks_in(mag, df, 180, 3200)
        lowmag, df_low = spectrum(mid[a+(b-a)//5:b], sr)
        bass = peaks_in(lowmag, df_low, 25, 150)
        root = bass[0][1] if bass and bass[0][0] > max(1., .16 * lowmag.max()) else None
        tones, flags = [], []
        for amp, hz in peaks:
            if amp < max(1., .22 * peaks[0][0]):
                break
            if root and abs(hz / root - round(hz / root)) * root < max(7., hz * .008):
                flags.append('bass partial')
                continue
            if any(abs(hz / f - round(hz / f)) < .035 or abs(f / hz - round(f / hz)) < .035
                   or abs(hz - f) < max(2 / step, f * .045) for f in tones):
                continue
            tones.append(hz)
            if len(tones) == 3:
                break
        # Suppression is ambiguous, especially with a distorted bass. Keep
        # the strongest raw peak so an agent can compare adjacent windows.
        raw_peak = note(peaks[0][1]) if peaks and peaks[0][0] >= 1 else None
        if root and root < 50:
            flags.append('sub-50')
        if len(tones) > 1:
            flags.append('check harmony')
        rows.append([stamp(a/sr), note(root) if root else None, raw_peak,
                     [note(f) for f in tones], sorted(set(flags))])
    return {'grid': grid, 'stepSec': round(step, 6), 'channel': 'side' if args.get('prefer_side') else 'mid',
            'quietGapsSec': gaps, 'bassEvents': events,
            'dropCandidatesSec': [e['at'] for e in events if 'riseDb' in e],
            'columns': ['seconds', 'bass', 'rawPeak', 'melodyOrChordCandidates', 'review'],
            'steps': rows}


def cmd_scan(args):
    src = resolve_audio_source(args['source'])
    max_sec = float(args.get('max_sec', 120.0))
    start = float(args.get('start_sec', 0))
    raw, sr = decode_slice(src, start, max_sec, sr=22050, channels=2)
    mid = 0.5 * (raw[:, 0] + raw[:, 1])
    side = 0.5 * (raw[:, 0] - raw[:, 1])
    side_ratio = float(np.sqrt(np.mean(side ** 2)) / max(1e-6, np.sqrt(np.mean(mid ** 2))))

    grid = estimate_grid(mid, sr, args.get('bpm'))
    grid['anchor'] = round(start + grid['anchor'], 4)
    bpm = grid['bpm']
    t0 = float(args.get('t0', grid['anchor']))
    if t0 < start or t0 >= start + len(mid) / sr:
        raise ValueError('Phrase start is outside the scanned window')
    beat = 60.0 / bpm
    bar_dur = 4.0 * beat
    n_bars = math.ceil((len(mid) / sr - (t0 - start) - .001) / bar_dur)

    win_n = 2048
    w = np.hanning(win_n).astype(np.float32)
    fr = np.fft.rfftfreq(win_n, 1.0 / sr)
    sections = []
    for sec in range(min(n_bars, 96)):
        ts = t0 + sec * bar_dur
        pks = []
        hi_cnt = 0
        rms_acc = []
        sub_acc = []
        for s in range(16):
            i0 = int((ts - start + s * beat * 0.25) * sr)
            seg = mid[i0:i0 + win_n]
            if len(seg) < win_n:
                break
            rms_acc.append(float(np.sqrt(np.mean(seg ** 2))))
            sp = np.abs(np.fft.rfft(seg * w))
            sub_e = float(np.sum(sp[(fr >= 40) & (fr <= 135)] ** 2))
            tot_e = float(np.sum(sp ** 2)) + 1e-8
            sub_acc.append(sub_e / tot_e)
            mh = (fr >= 320) & (fr <= 2600)
            k = int(np.argmax(sp[mh]))
            f = float(fr[mh][k])
            a = float(sp[mh][k])
            if a > 8.0:
                if f > 950.0:
                    hi_cnt += 1
                pks.append(m2n(round(69 + 12 * math.log2(f / 440.0))))
            else:
                pks.append('--')
        if rms_acc:
            sections.append({
                'bars': str(sec + 1),
                'startSec': round(ts, 2),
                'rms': round(float(np.mean(rms_acc)), 3),
                'subPct': round(100.0 * float(np.mean(sub_acc)), 1),
                'hiNotesOver950Hz': hi_cnt,
                'preview16ths': pks[:16],
            })
    return {
        'source': args['source'],
        'durationAnalyzedSec': round(len(mid) / sr, 2),
        'estimatedBpm': bpm,
        'grid': grid,
        't0': t0,
        'stereoSideRatio': round(side_ratio, 4),
        'sections': sections,
    }


def spectrum(segment, sr):
    """One window within a step. Zero padding interpolates peaks, not time resolution."""
    n = max(16384, 1 << len(segment).bit_length())
    mag = abs(np.fft.rfft(segment * np.hanning(len(segment)), n)) * (4096 / len(segment))
    return mag, sr / n


def peaks_in(mag, df, low, high):
    k = np.flatnonzero((mag[1:-1] > mag[:-2]) & (mag[1:-1] >= mag[2:])) + 1
    k = k[(k * df >= low) & (k * df <= high)]
    return sorted(((float(mag[i]), float(i * df)) for i in k), reverse=True)


def midi_at(hz):
    return 69 + 12 * math.log2(hz / 440)


def pitch_profile(lead, mid, sr, f_lo, f_hi, observations=None):
    # Estimate the settled low end from the centre channel even on a side solo.
    low, df = spectrum(mid[len(mid) // 4:], sr)
    bass, bf = next(iter(peaks_in(low, df, 35, 145)), (0., 0.))
    if bass < max(3., low.max() * .065):
        bass = bf = 0.
    mag, df = spectrum(lead[len(lead) // 8:round(.81 * len(lead))], sr)
    if bass:
        for h in range(2, 10):
            centre = round(bf * h / df)
            radius = round(max(8, bf * h * .018) / df)
            band = slice(centre - radius, centre + radius + 1)
            mag[band] = np.maximum(0, mag[band] - 1.15 * bass / h)

    peaks = peaks_in(mag, df, f_lo, f_hi)
    strongest = peaks[0][0] if peaks else 0.
    candidates = []
    for amp, hz in peaks[:20]:
        if amp < max(.25, strongest * .07):
            break
        def near(f):
            width = max(6., f * .022)
            return float(np.max(mag[round((f-width)/df):round((f+width)/df)+1], initial=0))
        # Require actual fundamental energy. Reward paired harmonics, penalise
        # octave doubles only if the lower peak lies in the requested lead band.
        second = near(2 * hz)
        sub = near(hz / 2) if hz / 2 >= f_lo else 0.
        salience = amp + .97 * second + .28 * near(3 * hz) - .68 * sub
        candidates.append((salience, amp, hz))
    candidates.sort(reverse=True)
    if observations is not None:
        # Reuse this spectrum. The largest partial and the likely fundamental
        # can be different pitches, particularly for bells and clipped synths.
        shape = None
        if candidates and candidates[0][1] > max(1., .6*bass):
            hz = candidates[0][2]
            shape = [near(hz * i) for i in range(1, 9)]
        observations.append((peaks[0][1] if strongest > 1 else None, shape))
    return candidates, bf, bass


def analyze_steps(lead, mid, sr, n_steps, step_sec, f_lo, f_hi, tuning=None, observations=None):
    if not 60 <= f_lo < f_hi <= sr / 2:
        raise ValueError('Expected 60 <= f_lo < f_hi <= Nyquist')
    if len(lead) / sr < (n_steps - .1) * step_sec:
        raise ValueError('Source ends before requested grid. Reduce bars or move start_sec earlier.')
    frames = []
    for i in range(n_steps):
        window = slice(round(i * step_sec * sr), round((i + 1) * step_sec * sr))
        frames.append(pitch_profile(lead[window], mid[window], sr, f_lo, f_hi, observations))

    floor = max(.5, .075 * np.percentile([c[0][0] if c else 0 for c, _, _ in frames], 90))
    # A circular mean handles peaks that straddle the +/-50 cent boundary.
    offsets = [midi_at(c[0][2]) for c, _, _ in frames if c and c[0][0] >= floor]
    centre = np.exp(2j * np.pi * np.array(offsets)).mean() if offsets else 0
    estimated = round(float(np.angle(centre) * 50 / np.pi), 1)
    if tuning is None:
        tuning = estimated if abs(centre) >= .3 else 0.
    steps = []
    for i, (cands, bf, bass) in enumerate(frames):
        top = []
        for sal, amp, hz in cands:
            midi = midi_at(hz) - tuning / 100
            name = m2n(round(midi))
            if any(c['note'] == name for c in top):
                continue
            top.append({'note': name, 'hz': round(hz, 2), 'cents': round(100 * (midi - round(midi))),
                        'salience': round(sal, 2), 'h1': round(amp, 2)})
            if len(top) == 3:
                break
        flags = []
        note = 'REST'
        if top and top[0]['salience'] >= max(floor, .32 * bass):
            best = top[0]
            note = best['note']
            if abs(best['cents']) >= 32:
                flags.append('detuned')
            if best['h1'] < .36 * best['salience']:
                flags.append('weak fundamental')
            if len(top) > 1 and top[1]['salience'] >= .78 * best['salience']:
                flags.append('close alternative')
            if steps and note == steps[-1]['note']:
                flags.append('hold or retrigger')
        if observations is not None:
            steps.append({'step': i, 'note': note, 'flags': flags, 'topCandidates': top,
                          'bass': m2n(round(midi_at(bf) - tuning / 100)) if bf else 'REST'})
            continue
        # Attack-band energies are cues, not classified kick/snare events.
        a = round(i * step_sec * sr)
        seg = mid[a:a + round(min(.07, step_sec) * sr)]
        spec = abs(np.fft.rfft(seg * np.hanning(len(seg))))
        freq = np.fft.rfftfreq(len(seg), 1 / sr)
        def energy(lo, hi):
            return round(float(np.sum(spec[(freq >= lo) & (freq < hi)] ** 2)), 1)
        steps.append({'step': i, 'note': note, 'flags': flags, 'topCandidates': top,
                      'bass': m2n(round(midi_at(bf) - tuning / 100)) if bf else 'REST',
                      'bassHz': round(bf, 2), 'kickEnergy': energy(45, 140), 'snareEnergy': energy(180, 900)})
    return {'tuningCents': tuning, 'estimatedTuningCents': estimated,
            'tuningConcentration': round(float(abs(centre)), 2),
            'reviewSteps': [r['step'] for r in steps if r['flags']],
            'melodyNotes': [r['note'] for r in steps], 'bassNotes': [r['bass'] for r in steps],
            'steps': steps}


def rhythm_cues(mid, sr, step_sec, steps):
    """Measure positive spectral change near grid lines, including repeated bass hits."""
    size, hop = 1024, round(.005 * sr)
    frames = sliding_window_view(np.pad(mid, size // 2), size)[::hop]
    mag = abs(np.fft.rfft(frames * np.hanning(size), axis=1))
    change = np.maximum(0, mag - np.pad(mag[:-4], ((4, 0), (0, 0))))
    times = np.arange(len(mag)) * hop / sr
    hz = np.fft.rfftfreq(size, 1 / sr)
    cues = {}
    for name, low, high in [('low', 40, 150), ('mid', 180, 900), ('high', 5000, 10000)]:
        flux = change[:, (hz >= low) & (hz < high)].sum(axis=1)
        strength = []
        for row in steps:
            delta = times - row['step'] * step_sec
            nearby = (delta >= -min(.03, step_sec * .3)) & (delta <= min(.06, step_sec * .5))
            strength.append(float(flux[nearby].max(initial=0)))
        threshold = max(.45 * max(strength), 2 * float(np.median(flux)), .05 * mag.max(), .01)
        cues[name] = [i for i, v in enumerate(strength) if v >= threshold]
    return cues


def fit_motion(peaks):
    """Fit held pitches or a two-note trill with a shared semitone glide.
    Reject fragmented, stationary and weak fits instead of smoothing a run."""
    if len(peaks) < 8 or any(f is None for f in peaks):
        return None
    values = np.array([midi_at(hz) for hz in peaks])
    if np.ptp(values) < .75:
        return None
    t = np.arange(len(values)) + .465  # centre of the pitch_profile window
    best = None
    for period in (1, 2):
        voices = np.eye(period)[np.arange(len(values)) % period]
        for start in range(len(values)//2 + 1):
            basis = np.column_stack((voices, np.maximum(0, t-start)))
            params = np.linalg.lstsq(basis, values, rcond=None)[0]
            err = np.abs(values - basis @ params)
            cost = np.mean(err) + .06*period
            if best is None or cost < best[0]:
                best = cost, start, params, err
    _, start, params, err = best
    length = len(peaks)-start
    if np.quantile(err, .9) > .28 or abs(params[-1]*length) < .7:
        return None
    if len(params) == 3 and abs(params[0]-params[1]) < .4:
        return None
    base = params[:-1]
    notes = [m2n(round(f)) for f in base]
    tuning = np.mean(base - np.round(base))
    return {'melody': ' '.join(notes if len(notes)>1 else [notes[0], '=']),
            'tuningCents': round(float(tuning*100),1), 'duty': 1, 'pluck': 0,
            'glide': {'fromStep': start, 'bend': round(float(params[-1]*length),3)}}


def index_ranges(ids):
    """Compact repeated adjacent warnings without losing their positions."""
    if not ids:
        return ''
    groups = np.split(ids,np.flatnonzero(np.diff(ids)!=1)+1)
    return ' '.join(str(g[0]) if len(g)==1 else f'{g[0]}-{g[-1]}' for g in groups)


def independent_voice(rows, stride):
    """Recover one quieter line from the same peaks. A moving pair alone
    cannot establish two voices. Require independent motion or an entrance."""
    candidates = []
    for row in rows:
        choices = []
        peaks = row['topCandidates']
        if row['note'] != 'REST':
            lead = peaks[0]
            for other in peaks[1:]:
                ratio = max(lead['hz'], other['hz'])/min(lead['hz'], other['hz'])
                # Integer multiples, neighboring bins and likely shared partials
                # are too ambiguous to assign automatically.
                if (abs(ratio-round(ratio)) < .045 or ratio < 1.09 or
                        abs(other['cents']) > 36 or other['h1'] < .15*lead['h1']):
                    continue
                choices.append(other)
        candidates.append(choices)
    support = ['R']*len(rows)
    for i, choices in enumerate(candidates):
        if not choices:
            continue
        def merit(c):
            pitch = c['note']
            continuity = sum(any(v['note']==pitch for v in candidates[j])
                             for j in (i-1,i+1) if 0 <= j < len(rows))
            return continuity, c['h1']
        c = max(choices, key=merit)
        if merit(c)[0]:
            support[i] = c['note']
    # Reject a stack of partials moving in lockstep. The suggestion is
    # deliberately conservative. The original stacked peaks remain available.
    independent = False
    for i in range(1,len(rows)):
        if 'REST' in (rows[i]['note'],rows[i-1]['note']):
            continue
        if support[i]=='R' and support[i-1]=='R':
            continue
        if (rows[i]['note']==rows[i-1]['note']) != (support[i]==support[i-1]):
            independent = True
            break
    if not independent or sum(n!='R' for n in support)<3:
        return None
    # A separate entrance on an odd step requires retaining the fine grid.
    if stride==2 and support[::2]!=support[1::2]:
        stride=1
    return support[::stride],stride


def sketch_part(rows, spectra, field, mid, sr, step, start, subdiv):
    # Retain a sixteenth when an odd onset, release or pitch change would
    # otherwise disappear. A repeated pitch alone does not imply an attack.
    notes = [r['note'] for r in rows]
    attack = {'mid': [], 'high': []}
    for name, band in [('mid', slice(9, 46)), ('high', slice(225, 400))]:
        section = field[:, band]
        delta = np.maximum(0, section[4:]-section[:-4]).sum(axis=1)
        threshold = max(.09*field.max(), .36*delta.max(), 3*np.median(delta), .01)
        for i in range(len(rows)):
            center = round(i*step*200)-2
            if delta[max(0,center-4):center+6].max(initial=0) >= threshold:
                attack[name].append(i)
    for i in range(1,len(notes)):
        if notes[i] == 'REST' or notes[i] != rows[i-1]['note'] or i in attack['mid']:
            continue
        edge = round(i * step * sr)
        near = mid[edge-round(sr*.012):edge]
        prev = mid[edge-round(step*sr*.65):edge-round(step*sr*.25)]
        if np.mean(near**2) > .15*np.mean(prev**2):
            notes[i] = '='
    odd = [i for i in range(1,len(notes),2)
           if notes[i] != '=' and not (notes[i]=='REST' and notes[i-1]=='REST')]
    stride = 2 if subdiv=='auto' and not odd else 1
    second = independent_voice(rows,stride)
    if second:
        support,stride = second
    part = {'startSec': round(start,4), 'subdiv': '8th' if stride==2 or subdiv=='8th' else '16th',
            'melody': ' '.join(notes[::stride]), 'pluck': 0, 'style': 'dreamcore'}
    cues = {}
    if second:
        tied = ['=' if i and v!='R' and v==support[i-1] else v for i,v in enumerate(support)]
        cues['support'] = {'notes': tied, 'duty': .94}
    if stride == 2:
        # Map a held note across the implicit second half of each eighth.
        part['duty'] = .96
    if subdiv != '8th' and stride == 1 and odd:
        cues['odd16ths'] = len(odd)
    for name, indices in attack.items():
        if indices:
            cues[name+'Flux'] = index_ranges([i//stride for i in indices if i%stride==0])
    # Find persistent independent simultaneous peaks. Near-integer multiples
    # are more likely overtones. Keep alternatives out of the written melody.
    alternatives, chords, shapes, flags = [], [], [], {}
    octaves = []
    prior = set()
    masked = []
    for i, (row, (raw, harmonics)) in enumerate(zip(rows,spectra)):
        if row['note'] == 'REST':
            if raw and row['bass']!='REST':
                masked.append([i//stride, round(raw)])
            prior = set()
            continue
        top = row['topCandidates']
        best = top[0]
        if harmonics and not 'close alternative' in row['flags']:
            shapes.append(np.array(harmonics)/max(harmonics))
        others = []
        for c in top[1:]:
            ratio = max(best['hz'],c['hz'])/min(best['hz'],c['hz'])
            if (abs(ratio-2)<.045 and c['h1']>=.25*best['h1'] and
                    i%stride==0 and (not octaves or octaves[-1]!=i//stride)):
                octaves.append(i//stride)
            if c['h1'] >= .3*best['h1'] and abs(ratio-round(ratio))>.045:
                others.append(c['note'])
        pair = {best['note'], *others}
        if others and pair == prior and (not chords or chords[-1][1:] != sorted(pair)):
            chords.append([int((i-1)/stride),*sorted(pair)])
        prior = pair
        if i%stride:
            continue
        for flag in row['flags']:
            if flag != 'hold or retrigger':
                flags.setdefault(flag, []).append(i//stride)
        if 'close alternative' in row['flags'] or 'weak fundamental' in row['flags']:
            alternatives.append([i//stride, *[c['note'] for c in top]])
    if len(octaves)>=3:
        cues['octavePairs']=index_ranges(octaves)
    if masked:
        cues['maskedPeaksHz'] = masked[:6]
    if flags:
        cues['review'] = {name: index_ranges(ids) for name,ids in flags.items()}
    if alternatives:
        cues['alternatives'] = alternatives[:5]
    if chords:
        cues['possibleStacks'] = chords[:6]
    if len(shapes) >= 3:
        median = np.median(shapes,axis=0)
        if median.max() > .1:
            cues['tone'] = {'partials': [[i+1, round(float(v),3)] for i,v in enumerate(median/median.max()) if v >= .04],
                            'attack': .003, 'decay': 0, 'drift': 0, 'drive': 1}
    motion = fit_motion([p[0] for p in spectra])
    if motion:
        cues['motion'] = {**motion, 'subdiv':'8th' if subdiv=='8th' else '16th'}
    return part, cues


def motif_lag(spec):
    """Find an acoustic repeat independently of bar boundaries or pitch names."""
    # Each frame is 20 ms. Compare changes in coarse bands so a constant
    # loud drone cannot dominate. FFT autocorrelation handles long windows.
    n = len(spec)//4
    if n < 50:
        return None
    features = np.stack([np.linalg.norm(spec[:4*n:4,lo:hi],axis=1)
                         for lo,hi in [(1,7),(7,14),(14,24),(24,40),(40,60),
                                       (60,90),(90,150),(150,250),(250,400)]],axis=1)
    features = np.log1p(features / max(.001, features.max()*.01))
    features -= features.mean(axis=0)
    power = (features**2).sum(axis=1)
    if power.mean() < .04:
        return None
    fft = np.fft.rfft(features, n=2*n, axis=0)
    corr = np.fft.irfft((abs(fft)**2).sum(axis=1), n=2*n)[:n]
    integral = np.r_[0.,power.cumsum()]
    lags = np.arange(20, int(.6*n)+1)
    scale = np.sqrt(integral[n-lags] * (integral[n]-integral[lags]))
    scores = corr[lags]/np.maximum(1e-6,scale)
    if scores.max() < .55:
        return None
    # Prefer the shortest local maximum near a tie, including a cut-off repeat.
    peaks = (scores >= np.r_[-1,scores[:-1]]) & (scores >= np.r_[scores[1:],-1])
    index = np.flatnonzero(peaks & (scores >= scores.max()-.025))[0]
    return [round(float(lags[index])*.02,3), round(float(scores[index]),2)]


def bass_grid(events, start, step, bars, tuning):
    # Report only well-placed attacks with measurable tails. A human or
    # model still decides which are drums, notes or non-musical transients.
    hits, roots = [], []
    for event in events:
        pos = (event['at']-start)/step
        tick = round(pos)
        if 'tailHz' not in event or not 0 <= tick < bars*16 or abs(pos-tick) > .22:
            continue
        if hits and hits[-1] == tick/2:
            continue
        hits.append(tick/2)
        roots.append(m2n(round(midi_at(event['tailHz'])-tuning/100)))
    if not hits:
        return None
    return {'hits':hits, 'cycle':bars*8, **({'note':roots[0]} if len(set(roots))==1 else {'roots':roots})}


def cmd_sketch(args):
    """One decode, one tempo decision and one set of pitch windows for all parts."""
    start = float(args.get('start_sec', 0))
    bars = int(args.get('bars', 2))
    count = int(args.get('parts', 1))
    bpm = args.get('bpm')
    subdiv = args.get('subdiv', 'auto')
    if not 1 <= bars <= 4 or not 1 <= count <= 8 or bars*count > 16:
        raise ValueError('Use 1–4 bars per part and at most 16 bars across 1–8 parts.')
    if subdiv not in ('auto','8th','16th') or (bpm and not 30 <= bpm <= 260):
        raise ValueError('Choose auto, 8th or 16th and a BPM between 30 and 260.')
    pinned = 'start_sec' in args
    duration = bars * count * 240 / (bpm or 60)
    window = min(60, duration + (0 if bpm and pinned else 1))
    raw, sr = decode_slice(resolve_audio_source(args['source']), start, window, sr=16000, channels=2)
    if len(raw) < sr//2:
        raise ValueError('Too little audio for a phrase')
    mid = raw.mean(axis=1)
    grid = {'bpm':bpm} if bpm and pinned else estimate_grid(mid, sr, bpm)
    bpm = grid['bpm']
    offset = 0 if pinned else grid['anchor']
    size = bars * (8 if subdiv == '8th' else 16)
    step = bars * 240 / bpm / size
    a, length = round(offset*sr), round(count*size*step*sr)
    if len(mid) < a + length:
        if not pinned and len(mid) >= length:
            a = 0
        elif a+length-len(mid) > round(.005*sr):
            raise ValueError('Requested phrase exceeds the recording or 60 s. Reduce parts or bars, or set start and BPM.')
    start += a/sr
    raw, mid = raw[a:a+length], mid[a:a+length]
    if np.max(abs(mid)) < 1e-5:
        raise ValueError('No centre-channel signal in this window.')
    side = (raw[:,0]-raw[:,1])*.5
    use_side = bool(args.get('prefer_side')) and np.mean(side**2) > .0004*np.mean(mid**2)
    observations = []
    profile = analyze_steps(side if use_side else mid, mid, sr, count*size, step,
                            args.get('f_lo',195), args.get('f_hi',2400),
                            args.get('tuning_cents'), observations)
    gaps, events, spec = event_map(mid,sr,start)
    guide = {'channel':'side' if use_side else 'mid', 'tuningConfidence':profile['tuningConcentration']}
    lag = motif_lag(spec)
    if events:
        # Similar sustained bass tails often outline the hook even if its
        # melodic reply changes on each repeat.
        long_hits = [e for e in events if 'tailHz' in e and e['end']-e['at']>=.35]
        for first,second,third in zip(long_hits,long_hits[1:],long_hits[2:]):
            gap = second['at']-first['at']
            if (abs(third['at']-second['at']-gap)<.025 and
                    first['note']==second['note']==third['note']):
                guide['bassPulseSec'] = round((third['at']-first['at'])/2,3)
                break
    if lag:
        guide['repeatSecScore'] = lag
    if 'warning' in grid:
        guide['warning'] = grid['warning']
    if grid.get('candidates') and args.get('bpm') is None:
        guide['otherBpm'] = [v['bpm'] for v in grid['candidates'][1:3]]
        guide['gridErrorMs'] = grid['medianGridErrorMs']
    if gaps:
        guide['quietSec'] = gaps[:16]
        if len(gaps)>16:
            guide['totalGaps'] = len(gaps)
    if events:
        guide['lowAtEndHz'] = [[e['at'],e['end'], e.get('tailHz')] for e in events[:48]]
        if len(events)>48:
            guide['totalLowEvents'] = len(events)
        guide['dropCandidatesSec'] = [e['at'] for e in events if 'riseDb' in e]
    parts = []
    for j in range(count):
        i = j*size
        sections = slice(i,i+size)
        frames = spec[round(i*step*200):round((i+size)*step*200)]
        segment = mid[round(i*step*sr):round((i+size)*step*sr)]
        p,cues = sketch_part(profile['steps'][sections],observations[sections],frames,segment,
                             sr,step,start+i*step,subdiv)
        p['id'] = 'part-'+str(j+1)
        bass = bass_grid(events, p['startSec'], 15/bpm, bars, profile['tuningCents'])
        if bass:
            cues['bass'] = bass
        from sections import percussion
        drums = {}
        for role, times in percussion(frames).items():
            ticks = sorted({round(t*bpm/15) for t in times if abs(t*bpm/15-round(t*bpm/15)) <= .24})
            hits = [k/2 for k in ticks if k < bars*16]
            if hits:
                drums[role] = hits
        if drums and bass:
            cues['drums'] = drums
        guide[p['id']] = cues
        parts.append(p)
    cells = [r['note'] for r in profile['steps']]
    width = size//bars
    repeats = []
    for j in range(1,bars*count):
        current = cells[j*width:(j+1)*width]
        if all(v=='REST' for v in current):
            continue
        choices = [(sum(a!=b for a,b in zip(current,cells[k*width:(k+1)*width])), k)
                   for k in range(j)]
        distance, prior = min(choices)
        if distance <= width//4:
            repeats.append([j+1, prior+1, [k for k,v in enumerate(current) if cells[prior*width+k]!=v]])
    if repeats:
        guide['barMatches'] = repeats
    return {'recipe':{'bpm':bpm,'bars':bars,'tuningCents':profile['tuningCents'],'parts':parts},
            'cues':guide}


def cmd_extract_slice(args):
    src = resolve_audio_source(args['source'])
    start = float(args.get('start_sec', 0.0))
    if not args.get('bpm'):
        raise ValueError('Set bpm from scan_audio before extracting a slice')
    bpm = float(args['bpm'])
    bars = int(args.get('bars', 2))
    subdiv = args.get('subdiv', '8th')
    n = bars * (16 if subdiv == '16th' else 8)
    step = bars * 240 / bpm / n
    raw, sr = decode_slice(src, start, n * step, sr=22050, channels=2)
    mid = raw.mean(axis=1)
    side = .5 * (raw[:, 0] - raw[:, 1])
    use_side = args.get('prefer_side', False) and np.linalg.norm(side) > .02 * np.linalg.norm(mid)
    profile = analyze_steps(side if use_side else mid, mid, sr, n, step, args.get('f_lo', 195),
                            args.get('f_hi', 1800), args.get('tuning_cents'))
    return {'startSec': start, 'bpm': bpm, 'bars': bars, 'subdiv': subdiv,
            'channelUsed': 'stereo_side' if use_side else 'mid',
            'attackSteps': rhythm_cues(mid, sr, step, profile['steps']), **profile}


def cmd_diff_sections(args):
    src = resolve_audio_source(args['source'])
    bpm = float(args.get('bpm', 138.0))
    bars = int(args.get('bars', 2))
    subdiv = args.get('subdiv', '8th')
    steps_per_beat = 4 if subdiv == '16th' else 2
    n_steps = bars * 4 * steps_per_beat
    step_sec = 60.0 / (bpm * steps_per_beat)
    dur_sec = bars * 4 * (60.0 / bpm) + 0.4

    t_a = float(args['section_a_sec'])
    t_b = float(args['section_b_sec'])

    def harm_for(t0):
        pad = 0.25
        raw, sr = decode_slice(src, max(0.0, t0 - pad), dur_sec + pad, sr=44100, channels=1)
        off = t0 - max(0.0, t0 - pad)
        sig = raw if raw.ndim == 1 else raw.mean(axis=1)
        hop = 441
        harm, perc, fr, _ = compute_hpss(sig, sr=sr, n_fft=4096, hop=hop)
        return harm, perc, fr, sr, hop, off

    hA, pA, fr, sr, hop, offA = harm_for(t_a)
    hB, pB, _, _, _, offB = harm_for(t_b)
    df = fr[1] - fr[0]

    diffs = []
    for s in range(n_steps):
        def m_bins(hm, off):
            ts = off + s * step_sec + 0.02 - 2048 / sr
            fi = max(0, min(hm.shape[0] - 1, int(round(ts / (hop / sr)))))
            hs = np.mean(hm[fi:fi + max(4, int(round(min(0.12, step_sec * 0.6) / (hop / sr))))], axis=0)
            out = {}
            for m in range(52, 97):
                k = int(round((440.0 * 2 ** ((m - 69) / 12.0)) / df))
                out[m] = float(np.max(hs[max(1, k - 1):min(len(hs), k + 2)]))
            return out

        vA = m_bins(hA, offA)
        vB = m_bins(hB, offB)
        delta = sorted([(round(vB[m] - vA[m], 1), m2n(m), round(vA[m], 1), round(vB[m], 1)) for m in range(52, 97)], reverse=True)
        added = [{'note': d[1], 'from': d[2], 'to': d[3], 'delta': d[0]} for d in delta[:4] if d[0] > 4.5]
        removed = [{'note': d[1], 'from': d[2], 'to': d[3], 'delta': d[0]} for d in delta[-3:] if d[0] < -4.5]
        diffs.append({'step': s, 'added': added, 'removed': removed})
    return {'sectionASec': t_a, 'sectionBSec': t_b, 'bpm': bpm, 'subdiv': subdiv, 'diffs': diffs}


def cmd_score_accuracy(args):
    src = resolve_audio_source(args['ref_source'])
    bpm = float(args['bpm'])
    bars = int(args.get('bars', 2))
    n = bars * (16 if args.get('subdiv') == '16th' else 8)
    step = 240 * bars / bpm / n
    lo, hi = args.get('f_lo', 195), args.get('f_hi', 1800)
    ref, sr = decode_slice(src, args.get('ref_start_sec', 0.), step * n, sr=22050, channels=1)
    cand, _ = decode_slice(args['candidate_wav'], 0, step * n, sr=sr, channels=1)
    a = analyze_steps(ref, ref, sr, n, step, lo, hi, args.get('tuning_cents'))
    b = analyze_steps(cand, cand, sr, n, step, lo, hi, a['tuningCents'])

    def chroma(sig, i):
        start = round((i + .15) * step * sr)
        end = round((i + .78) * step * sr)
        mag, df = spectrum(sig[start:end], sr)
        c = np.zeros(12)
        for amp, hz in peaks_in(mag, df, lo, hi):
            # Each peak contributes once. Project continuous pitch onto the shared tuning.
            pitch = midi_at(hz) - a['tuningCents'] / 100
            c[round(pitch) % 12] += amp**2
        return c / max(1e-8, np.linalg.norm(c))

    sims, mismatches, errors = [], [], []
    for i, (r, c) in enumerate(zip(a['steps'], b['steps'])):
        both_rest = r['note'] == c['note'] == 'REST'
        sims.append(1. if both_rest else round(float(chroma(ref, i) @ chroma(cand, i)), 3))
        if r['note'] != c['note']:
            mismatches.append({'step': i, 'reference': r['note'], 'render': c['note']})
        elif not both_rest:
            errors.append(abs(1200 * math.log2(r['topCandidates'][0]['hz'] / c['topCandidates'][0]['hz'])))
    sp, df = spectrum(cand, sr)
    sub_ratio = float(np.sum(sp[round(45/df):round(140/df)]**2) / (np.sum(sp**2) + 1e-8))
    return {
        'meanChromaMatchPct': round(100.0 * float(np.mean(sims)), 1),
        'leadGridAgreementPct': round(100 * (1 - len(mismatches) / n), 1),
        'leadMismatches': mismatches,
        'medianMatchedErrorCents': round(float(np.median(errors)), 1) if errors else None,
        'referenceReviewSteps': a['reviewSteps'],
        'tuningCents': a['tuningCents'],
        'subWeightPct': round(100.0 * sub_ratio, 1),
        'perStepCosine': sims,
        'lowConfidenceSteps': [{'step': i, 'score': sc} for i, sc in enumerate(sims) if sc < .6],
    }


def _read_varlen(data, pos):
    val = 0
    while True:
        b = data[pos]
        pos += 1
        val = (val << 7) | (b & 0x7F)
        if not (b & 0x80):
            return val, pos


def cmd_parse_midi(args):
    path = args['midi_path']
    if not os.path.isfile(path):
        raise FileNotFoundError(f'MIDI file not found: {path}')
    with open(path, 'rb') as f:
        data = f.read()
    if data[:4] != b'MThd':
        raise ValueError('Invalid MIDI header')
    hdr_len = struct.unpack('>I', data[4:8])[0]
    fmt, n_tracks, division = struct.unpack('>HHH', data[8:14])
    pos = 8 + hdr_len

    tempo_us = 500000  # 120 BPM default
    all_notes = []
    for trk in range(n_tracks):
        if data[pos:pos + 4] != b'MTrk':
            break
        tlen = struct.unpack('>I', data[pos + 4:pos + 8])[0]
        tend = pos + 8 + tlen
        p = pos + 8
        tick = 0
        running = 0
        active = {}
        while p < tend:
            dt, p = _read_varlen(data, p)
            tick += dt
            b = data[p]
            if b & 0x80:
                status = b
                p += 1
                if status < 0xF0:
                    running = status
            else:
                status = running
            ev = status & 0xF0
            if ev in (0x80, 0x90):
                note, vel = data[p], data[p + 1]
                p += 2
                is_on = (ev == 0x90 and vel > 0)
                if is_on:
                    active[(trk, note)] = (tick, vel)
                elif (trk, note) in active:
                    st, v0 = active.pop((trk, note))
                    all_notes.append({'track': trk, 'midi': note, 'note': m2n(note), 'startTick': st, 'durTicks': max(1, tick - st), 'vel': v0})
            elif ev in (0xA0, 0xB0, 0xE0):
                p += 2
            elif ev in (0xC0, 0xD0):
                p += 1
            elif status == 0xFF:
                meta = data[p]
                mlen, p = _read_varlen(data, p + 1)
                if meta == 0x51 and mlen == 3:
                    tempo_us = (data[p] << 16) | (data[p + 1] << 8) | data[p + 2]
                p += mlen
            elif status in (0xF0, 0xF7):
                slen, p = _read_varlen(data, p)
                p += slen
        pos = tend

    bpm = round(60_000_000 / tempo_us, 2)
    subdiv = args.get('subdiv', '8th')
    step_ticks = division / (4 if subdiv == '16th' else 2)
    bars = int(args.get('bars', 2))
    steps_n = bars * 4 * (4 if subdiv == '16th' else 2)
    start_bar = int(args.get('start_bar', 0))
    tick_off = start_bar * 4 * division

    bass_grid = ['REST'] * steps_n
    for n in all_notes:
        s = int(round((n['startTick'] - tick_off) / step_ticks))
        if 0 <= s < steps_n:
            if n['midi'] < 55:
                bass_grid[s] = n['note']
    # Clean highest-pitch assignment for lead chords
    high_by_step = {}
    for n in all_notes:
        s = int(round((n['startTick'] - tick_off) / step_ticks))
        if 0 <= s < steps_n and n['midi'] >= 55:
            if s not in high_by_step or n['midi'] > high_by_step[s][0]:
                high_by_step[s] = (n['midi'], n['note'], max(1, int(round(n['durTicks'] / step_ticks))))
    melody_grid = ['REST'] * steps_n
    for s, (_, nm, span) in sorted(high_by_step.items()):
        melody_grid[s] = nm
        for extra in range(1, min(span, steps_n - s)):
            if (s + extra) not in high_by_step:
                melody_grid[s + extra] = 'HOLD'

    return {
        'bpm': bpm,
        'tracks': n_tracks,
        'totalNotes': len(all_notes),
        'bars': bars,
        'subdiv': subdiv,
        'melodyNotes': melody_grid,
        'bassNotes': bass_grid,
    }


def main():
    req = json.loads(sys.stdin.read())
    mode = req.get('mode')
    handlers = {
        'study': cmd_study,
        'timeline': cmd_timeline,
        'recreate': cmd_recreate,
        'sketch': cmd_sketch,
        'scan_audio': cmd_scan,
        'extract_slice': cmd_extract_slice,
        'diff_sections': cmd_diff_sections,
        'score_accuracy': cmd_score_accuracy,
        'parse_midi': cmd_parse_midi,
    }
    if mode not in handlers:
        raise ValueError(f'Unknown mode: {mode}')
    res = handlers[mode](req)
    sys.stdout.write(json.dumps(res, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        sys.stderr.write(f'{exc}\n')
        sys.exit(1)
