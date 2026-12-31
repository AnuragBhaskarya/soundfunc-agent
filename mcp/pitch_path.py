"""Second opinion on the lead. Never insert a candidate without local spectral support."""

import numpy as np


def track(peaks, spectrum, hz, times, events, repeat):
    rows = np.arange(len(peaks))
    best = peaks.argmax(axis=1)
    bins = np.argpartition(peaks, -6, axis=1)[:, -6:]
    raw = peaks[rows[:, None], bins]
    strength = raw / np.maximum(raw.max(axis=1, keepdims=True), 1e-9)
    # The second harmonic alone is ambiguous. Require a real fundamental
    # peak, and reward an odd harmonic that the octave cannot explain.
    weight = strength.copy()
    for k, gain in [(2, 0.29), (3, 0.55), (5, 0.28)]:
        partial = spectrum[rows[:, None], np.minimum(bins * k, len(hz) - 1)]
        weight += gain * np.minimum(1.0, partial / np.maximum(raw, 1e-8))
    weight[strength < 0.14] = 0
    active = raw.max(axis=1) > np.maximum(
        spectrum.max(axis=1) * 0.038, 0.009 * spectrum.max()
    )
    masked = np.zeros(len(peaks), bool)
    for e in events:
        masked |= (times >= e["at"]) & (times < e["end"])
    # Repeats vote only where another pass exposes the same local peak.
    support = np.zeros_like(weight)
    if repeat and repeat[1] > 0.65:
        step = round(repeat[0] / 0.02)
        for offset in (-step, step):
            other = rows + offset
            inside = (other >= 0) & (other < len(rows))
            j = np.clip(other, 0, len(rows) - 1)
            use = inside & masked & ~masked[j] & active[j]
            agree = abs(bins - best[j, None]) < np.maximum(3, 0.035 * bins)
            support += use[:, None] * agree * 0.75
    score = np.log(np.maximum(1e-6, weight)) + support
    midi = 12 * np.log2(np.maximum(1, bins))
    edges = np.flatnonzero(np.diff(np.r_[0, active.astype(int), 0]))
    path = best.copy()
    for a, b in zip(edges[::2], edges[1::2]):
        prior = score[a]
        back = []
        for i in range(a + 1, b):
            delta = abs(midi[i, :, None] - midi[i - 1, None, :])
            # Cap the transition penalty to retain genuine leaps and trills.
            costs = prior[None, :] - np.minimum(0.92, 0.21 * delta)
            back.append(costs.argmax(axis=1))
            prior = score[i] + costs.max(axis=1)
        state = prior.argmax()
        for i in range(b - 1, a - 1, -1):
            path[i] = bins[i, state]
            if i > a:
                state = back[i - a - 1][state]
    changed = active & (abs(path - best) > 0.35 * best)
    return path, dict(
        reassignedFrames=int(changed.sum()),
        exposedVotes=int(np.count_nonzero((support > 0) & (weight > 0))),
        repeatSec=repeat[0] if repeat else None,
    )


def color(spectrum, hz, freq, times, bass):
    # Estimate a relative harmonic envelope from exposed, voiced windows.
    good = (freq > 0) & (freq < 2000)
    for start, end, _ in bass:
        good &= (times < start) | (times > end)
    if good.sum() < 6:
        good = (freq > 0) & (freq < 2000)
    if good.sum() < 3:
        return None
    bins = np.rint(freq[good, None] * np.arange(1, 11) / hz[1]).astype(int)
    amps = spectrum[np.flatnonzero(good)[:, None], np.minimum(len(hz) - 1, bins)]
    partials = np.median(amps / np.maximum(amps[:, 0:1], 1e-5), axis=0)
    strong = [
        [i + 1, round(float(min(1.4, v)), 3)]
        for i, v in enumerate(partials)
        if v > 0.028
    ]
    # Ratio of an exposed lead to the low body, not an absolute master gain.
    low = spectrum[:, hz < 125].max(axis=1)
    ratio = np.median(amps[:, 0]) / max(0.001, np.quantile(low, 0.9))
    # Follow the high partials independently from bass energy. A leading
    # note may swell inside a gate, and a later trill can have a new accent.
    # Collapse harmonic energy to sparse control points, never audio samples.
    tones = np.arange(1, 11)
    bins = np.rint(freq[:, None] * tones / hz[1]).astype(int)
    loud = spectrum[np.arange(len(freq))[:, None], np.minimum(len(hz) - 1, bins)]
    loud[(bins * hz[1] < 300) | (bins >= len(hz))] = 0
    # Account for the higher spectral slope of the synthesized top octave.
    power = np.sqrt(np.sum((loud * tones) ** 2, axis=1))
    reference = np.quantile(power[good], 0.7)
    envelope = np.clip(power / max(1e-6, reference), 0.06, 1.65)
    step = max(2, int(np.ceil(len(freq) / 256)))
    curve = [
        [
            round(float(i * 0.02), 3),
            round(float(np.mean(envelope[max(0, i - step // 2) : i + step // 2])), 3),
        ]
        for i in range(0, len(freq), step)
    ]
    return dict(
        automation=curve,
        partials=strong,
        leadDb=round(float(np.clip(20 * np.log10(max(1e-4, ratio)), -22, 2)), 1),
    )


def refine_bass(samples, sr, bass):
    # An extended, tapered window resolves sub-50 Hz bodies. Limit corrections
    # to half a semitone around the independently detected low event.
    for hit in bass:
        a, b, f = hit
        if b - a < 0.27:
            continue
        x = samples[round((a + 0.07) * sr) : round(min(b - 0.02, a + 0.5) * sr)]
        spec = abs(np.fft.rfft(x * np.hanning(len(x)), sr))
        peak = int(round(f))
        if peak < 20 or peak >= len(spec) - 2:
            continue
        l, m, r = spec[peak - 1 : peak + 2]
        if m > max(l, r):
            est = peak + 0.5 * (l - r) / (l + r - 2 * m)
            if abs(est / f - 1) < 0.029:
                hit[2] = round(float(est), 2)


def resolve_octaves(freq, times, spectrum, hz, events, low_limit):
    """Join a masked overtone to the exposed bend only with evidence of a lower voice."""
    count = 0
    for e in events:
        a, b = e["at"], e["end"]
        if b - a < 0.18:
            continue
        inside = np.flatnonzero((times >= a) & (times < b))
        for j in inside[::-1]:
            if (
                j + 2 >= len(freq)
                or freq[j + 1] < low_limit
                or abs(freq[j + 2] - freq[j + 1]) > 0.055 * freq[j + 1]
            ):
                continue
            if not 1.9 < freq[j] / freq[j + 1] < 2.1:
                continue
            i = j
            while i > inside[0] and abs(freq[i - 1] - freq[i]) < 0.06 * freq[i]:
                i -= 1
            if j - i < 2 or freq[i : j + 1].min() < 2 * low_limit:
                continue
            run = np.arange(i, j + 1)
            fundamental = np.rint(freq[run] / (2 * hz[1])).astype(int)

            def energy(k):
                return spectrum[run, np.minimum(k * fundamental, len(hz) - 1)]

            # A true octave leap has neither a strong odd series nor a
            # continuing upper harmonic after the register transition.
            upper = energy(2)
            if np.mean((energy(1) > 0.22 * upper) & (energy(3) > 0.12 * upper)) < 0.36:
                continue
            if spectrum[j + 1, round(freq[j] / hz[1])] < 0.18 * np.median(upper):
                continue
            freq[run] *= 0.5
            count += len(run)
    return count


def body_shape(samples, sr, bass):
    # Average over whole cycles, keeping the amplitude rise after the attack.
    # Collapse the time-varying body to a few points shared by the measured hits.
    low = np.convolve(samples, np.ones(round(0.004 * sr)) / round(0.004 * sr), "same")
    energy = np.r_[0.0, np.cumsum(low * low, dtype=float)]
    longest = max(end - start for start, end, _ in bass)
    step = max(0.04, longest / 60)
    times = np.arange(0, longest, step)
    levels = [[] for _ in times]
    for a, b, f in bass:
        if b - a < 0.18:
            continue
        span = min(0.1, max(0.03, 3 / f))
        last = np.flatnonzero(times + span < b - a)
        start = np.rint((a + times[last]) * sr).astype(int)
        end = np.minimum(len(low), start + round(span * sr))
        power = np.sqrt(np.maximum(0, energy[end] - energy[start]) / (end - start))
        if power.size and np.max(power) > 1e-6:
            for j, v in enumerate(power / np.max(power)):
                levels[j].append(v)
    return [
        [round(float(t), 4), round(float(np.median(row)), 3)]
        for t, row in zip(times, levels)
        if row
    ]


def bass_profile(samples, sr, bass):
    curves = []
    for a, b, f in bass:
        if b - a < 0.18:
            continue
        seg = samples[round((a + 0.055) * sr) : round(b * sr)]
        # Resolve the attack separately. Use the first eight body harmonics
        # to estimate distortion, avoiding partials in the lead register.
        mag = abs(np.fft.rfft(seg * np.hanning(len(seg)), sr))
        bins = np.rint(np.arange(1, 9) * f).astype(int)
        ratios = mag[bins] / max(0.0001, mag[bins[0]])
        ratios[bins > 330] = 0
        curves.append(ratios)
    if not curves:
        return None
    curve = np.median(curves, axis=0)
    return dict(
        grit=round(float(np.clip(np.linalg.norm(curve[1:]) * 2.4, 0.04, 0.95)), 3),
        harmonics=np.round(np.minimum(curve, 1), 3).tolist(),
        levelCurve=body_shape(samples, sr, bass),
    )


def fit_partials(samples, sample_rate, root_hz, limit=28):
    """Fit a sparse oscillator bank to one isolated, steady, mono gate.

    Pass the independently verified root and trim the release first. Return
    [frequency ratio, gain, phase] in rack units. Never assume the loudest
    sinusoid is the root. A single gate cannot describe a chord or a slide.
    """
    residual = np.asarray(samples, dtype=float).copy()
    if (residual.ndim != 1 or not 0 < root_hz < sample_rate / 2
            or not 1 <= limit <= 32 or not np.isfinite(residual).all()
            or not sample_rate * .02 <= residual.size <= sample_rate * .5):
        raise ValueError('Use 20–500 ms of a single pitched voice and 1–32 partials')
    residual -= residual.mean()
    n = residual.size
    # The rack advances phase before evaluating the first sample.
    t = (np.arange(n) + 1) * (2 * np.pi / sample_rate)
    taper = np.hanning(n) ** .35
    size = 1 << (8 * n - 1).bit_length()
    hz = np.fft.rfftfreq(size, 1 / sample_rate)
    lo, hi = np.searchsorted(hz, [max(30, .5 * root_hz), min(16000, 64 * root_hz)])
    bank = []
    for _ in range(limit):
        spectrum = np.abs(np.fft.rfft(taper * residual, size))
        i = lo + np.argmax(spectrum[lo:hi])
        freq = hz[i]
        coeff = 2j * np.sum(taper * residual * np.exp(-1j * t * freq)) / taper.sum()
        if abs(coeff) < (bank[0][1] * .035 if bank else 1e-6):
            break
        phase = np.angle(coeff)
        residual -= abs(coeff) * np.sin(t * freq + phase)
        bank.append([round(float(freq / root_hz), 6), round(float(abs(coeff)), 6), round(float(phase), 5)])
    if not bank:
        raise ValueError('No audible partials')
    return bank
