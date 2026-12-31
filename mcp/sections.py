"""Short edits use source seconds. A beat grid is a hypothesis, never a cut list."""
import math
from pitch_path import track, color, refine_bass, resolve_octaves, bass_profile
import numpy as np
from numpy.lib.stride_tricks import sliding_window_view

HOP = .02


def boundary(events, duration, hint):
    # Short pickups belong to the preceding section. Prefer the first long
    # pitched entry after a cluster or an exposed stretch without any bass.
    choices = []
    for i, e in enumerate(events):
        at = e['at']
        length = e['end'] - at
        if at < .25 or at > duration-.3 or length < .32 or not e.get('tailHz'):
            continue
        j = i
        while j:
            prev = events[j-1]
            if events[j]['at'] - prev['end'] > .26 or prev['end']-prev['at'] > .30:
                break
            j -= 1
        gap = events[j]['at']-(events[j-1]['end'] if j else 0)
        if gap < .32 and i-j < 2:
            continue
        rank = min(1, length)+min(2, gap)+.6*min(4, i-j)
        if hint is not None:
            rank -= 2*abs(hint-events[j]['at'])
        choices.append((rank, -at, i-j))
    if not choices:
        raise ValueError('No clear sustained drop. Supply exact cuts in seconds, or request one section.')
    _, neg, pickups = max(choices)
    return -neg, pickups


def trace(mid, sr, events, limit, repeat, guide=None):
    # Separate local peaks from the sustained low voice. Clipped bass can
    # dominate the first few harmonics for an entire bar. A stable higher
    # melody in the same time window still needs its own track.
    hop = round(HOP*sr)
    window = 3*hop
    chunks = sliding_window_view(np.pad(mid, hop), window)[::hop]
    n = len(chunks)
    times = (np.arange(n)+.5)*HOP
    spectrum = np.abs(np.fft.rfft(chunks*np.hanning(window), 4096, axis=1))
    hz = np.fft.rfftfreq(4096, 1/sr)
    level = spectrum.max(axis=1)
    peaks = np.zeros_like(spectrum)
    peaks[:,1:-1] = np.where((spectrum[:,1:-1]>spectrum[:,:-2]) &
                             (spectrum[:,1:-1]>=spectrum[:,2:]),spectrum[:,1:-1],0)
    peaks[:,(hz<limit[0])|(hz>limit[1])] = 0
    for e in events:
        a,b = e['at'],e['end']
        if 'tailHz' not in e:
            continue
        low = e['tailHz']
        region = (times>=a)&(times<b)
        for h in range(2,10):
            peaks[np.ix_(region, abs(hz-low*h)<max(13,h*low*.025))] *= .1
        if b-a >= .48:
            # A narrow peak over several nearby frames beats a single
            # loud partial. Find the strongest persistent register.
            band = peaks[region]
            row = band/np.maximum(level[region,None],1e-6)
            strength = np.convolve(row.mean(axis=0), np.ones(9), 'same')
            k = strength.argmax()
            if strength[k]>.034:
                near = abs(hz-hz[k])<max(27,hz[k]*.045)
                peaks[np.ix_(region,near)] *= 2.2
    # A supplied stem can vote for existing mix peaks. Its artefacts cannot
    # supply notes, beat positions, bass, accents or the final measurements.
    if guide is not None:
        windows = sliding_window_view(np.pad(guide, hop), window)[::hop]
        lead = np.abs(np.fft.rfft(windows*np.hanning(window), 4096, axis=1))
        ref = np.maximum(lead.max(axis=1, keepdims=True), .05*lead.max()+1e-9)
        peaks *= 1+.7*lead/ref
    winner, evidence = track(peaks,spectrum,hz,times,events,repeat)
    if guide is not None:
        evidence['stemSupport'] = int(np.count_nonzero((lead[np.arange(n),winner]>.2*ref[:,0]) & (winner>0)))
    freq = hz[winner]
    # Quadratic interpolation at the selected bin.
    y = spectrum[np.arange(n),winner]
    l = spectrum[np.arange(n),winner-1]
    r = spectrum[np.arange(n),winner+1]
    freq += np.clip((r-l)/np.maximum(2*(2*y-l-r),1e-9),-.5,.5)*sr/4096
    freq[(peaks.max(axis=1)<np.maximum(level*.038,.009*level.max()))|(level<.015*level.max())] = 0
    # Remove isolated one-frame pitch choices without blurring a sustained glide.
    freq = np.median(sliding_window_view(np.pad(freq,1,mode='edge'),3),axis=1)
    # A bright transient coincident with a bass onset may look like a
    # brief new lead. Suppress it only when a strong steady note follows.
    for e in events:
        if e['end']-e['at']<.5:
            continue
        dt = times-e['at']
        body = freq[(dt>.1)&(dt<.38)]
        if len(body) and body.min()>0 and body.max()/body.min()<1.09:
            freq[(dt>=0)&(dt<.09)&(freq<.5*np.median(body))] = 0
    evidence['octaveFrames'] = resolve_octaves(freq,times,spectrum,hz,events,limit[0])
    return times, freq, spectrum, hz, evidence


def trill(times, pitches, spectrum, hz, end):
    # Estimate phase and alternating pitches independently of BPM. A weak
    # ending can be covered by the fitted line only with continuing energy.
    good = np.flatnonzero((pitches>0)&(times<end))
    if not len(good) or end<.7:
        return None
    first = times[good[0]]-.01
    t = times[good]
    values = 69+12*np.log2(pitches[good]/440)
    if len(t)*HOP < (end-first)*.7:
        return None
    # Is there an alternating figure, with a shared onset of pitch decay?
    best = None
    for width in np.arange(2, min(11, int((end-first)/HOP/6)+1)):
        for phase in np.arange(0,width)*HOP:
            period = width*HOP
            sign = np.floor((t-first-phase+1e-6)/period)%2
            for onset in np.linspace(first,first+.55*(end-first),12):
                X = np.column_stack([np.ones(len(t)),sign,np.maximum(0,t-onset)])
                keep = t<first+.75*(end-first)
                for _ in range(2):
                    coef = np.linalg.lstsq(X[keep],values[keep],rcond=None)[0]
                    err = abs(X@coef-values)
                    keep = err<max(.48,np.quantile(err,.68))
                loss = np.mean(np.minimum(err,1))
                if best is None or loss<best[0]:
                    best = loss,period,phase,onset,coef
    if not best:
        return None
    loss,period,phase,onset,(base,change,slope) = best
    if loss>.38 or abs(change)<.55 or abs(change)>12 or abs(slope)>6:
        return None
    def f(m):
        return round(440*2**((m-69)/12),2)
    target = np.where(np.floor((t-first-phase+1e-6)/period)%2,f(base+change),f(base))
    target *= 2**(np.maximum(0,t-onset)*slope/12)
    def amp(ratio):
        bins = np.clip(np.rint(target*ratio/hz[1]).astype(int),0,len(hz)-1)
        return spectrum[good,bins]
    primary = amp(1)
    if np.mean(primary>.14*spectrum[good].max(axis=1))<.76:
        return None
    return dict(start=round(float(first),4),end=round(end,4),
                pitches=[f(base),f(base+change)],period=round(float(period),4),
                phase=round(float(first+phase),4),fromSec=round(float(onset),4),
                rate=round(float(slope*math.log(2)/12),5),
                octaveBelow=bool(np.median(amp(.5)/np.maximum(.01,primary))>.15))


def simplify(times, freq, duration, tolerance):
    # Fit constant notes or straight pitch glides. Keep actual rests and
    # re-attacks rather than filling every short gap with another note.
    notes = []
    def fit(i,j):
        pitches = freq[i:j]
        middle = np.median(pitches)
        a,b = round(i*HOP,4),round(min(duration,j*HOP),4)
        if b<=a or middle<=0:
            return
        offsets = 12*np.log2(pitches/middle)
        if np.ptp(offsets)<=tolerance or j-i<=2:
            notes.append([a,b,round(float(middle),1)])
            return
        steps = np.diff(offsets)
        jump = np.argmax(abs(steps))
        if abs(steps[jump])>tolerance:
            k=i+jump+1
        else:
            line = np.linspace(offsets[0],offsets[-1],len(pitches))
            if np.max(abs(line-offsets))<tolerance*.65:
                notes.append([a,b,round(float(pitches[0]),1),round(float(pitches[-1]),1)])
                return
            k=(i+j)//2
        fit(i,k)
        fit(k,j)
    edges=np.flatnonzero(np.diff(np.r_[0,(freq>0).astype(int),0]))
    for i,j in zip(edges[::2],edges[1::2]):
        if j-i>=2:
            fit(int(i),int(j))
    # Neighboring peaks that last less than three frames are frequently
    # crossovers between partials. Preserve isolated attacks and real gaps.
    clean = []
    for i,(a,b,f,*bend) in enumerate(notes):
        following = notes[i+1] if i+1<len(notes) else None
        if b-a<.055 and clean and abs(clean[-1][1]-a)<.001:
            clean[-1][1]=b
        elif b-a<.055 and following and abs(following[0]-b)<.001:
            following[0]=a
        else:
            clean.append([a,b,f,*bend])
    return clean


def analyze(mid,sr,events,spec,options,lag,guide=None):
    duration=len(mid)/sr
    cuts=options.get('cuts_sec',[])
    count=options.get('parts',len(cuts)+1)
    pickups=0
    if count==2 and not cuts:
        cut,pickups=boundary(events,duration,options.get('drop_hint_sec'))
        cuts=[cut]
    bounds=[0,*cuts,duration]
    if len(bounds)!=count+1 or any(b-a<.25 for a,b in zip(bounds,bounds[1:])):
        raise ValueError('Supply one fewer ordered cut than sections, at least .25 s apart inside the excerpt')
    sections=[]
    for ix,(left,right) in enumerate(zip(bounds,bounds[1:])):
        length=right-left
        samples=mid[round(left*sr):round(right*sr)]
        hits=[dict(e, at=round(e['at']-left,4), end=round(min(e['end'],right)-left,4))
              for e in events if left<=e['at']<right]
        repeated=lag(spec[round(left*200):round(right*200)])
        help_voice = None if guide is None else guide[round(left*sr):round(right*sr)]
        t,freq,spectrum,hz,decisions=trace(samples,sr,hits,(options.get('f_lo',160),options.get('f_hi',3100)),repeated,help_voice)
        bass=[[h['at'],h['end'],h['tailHz']] for h in hits if h.get('tailHz')]
        intro=ix==0 and pickups>0
        end=hits[-pickups]['at'] if intro else length
        # Keep the measured line through the pickups. Only end the fitted
        # trill early if the recorded upper voice actually stops there.
        if intro and np.count_nonzero(freq[t>=end]) >= 3:
            end=length
        motion=trill(t,freq,spectrum,hz,end) if not bass or intro else None
        if motion:
            notes=[]
        else:
            for tol in (.69,1.,1.5):
                notes=simplify(t,freq,length,tol)
                if len(notes)<=85:
                    break
        drums=percussion(spec[round(left*200):round(right*200)])
        if not notes and not bass and not motion and not any(drums.values()):
            raise ValueError('No reliable events. Check the selected window or pitch band.')
        # Preserve independently measured stable pitches for the compiled
        # formula check. Do this before trusting any simplified notes.
        anchors=[]
        for i in range(0,len(freq)-5,5):
            frame=freq[i:i+6]
            if frame.min()>0 and frame.max()/frame.min()<1.05:
                anchors.append([round(float(t[i+3]),4),round(float(np.median(frame)),2)])
        section={'start':left,'end':right,'lead':notes,'bass':bass,'anchors':anchors}
        refine_bass(samples,sr,bass)
        section['bassColor']=bass_profile(samples,sr,bass)
        section['tracking']=decisions
        section['color']=color(spectrum,hz,freq,t,bass)
        section['drums']=drums
        # Keep a separate record of detected attacks for gate comparisons.
        section['onsets']={'bass':[h['at'] for h in hits if h.get('tailHz')],
                           **{role:times[:] for role,times in drums.items()}}
        if options.get('compare_audio'):
            section['envelopes']=descriptors(samples,sr)
        if bass:
            low=np.linalg.norm(spectrum[:,hz<130],axis=1)
            high=np.linalg.norm(spectrum[:,hz>=160],axis=1)
            sel=low>.35*low.max()
            if sel.any():
                section['weight']=int(np.clip(np.round(np.median(low[sel]/np.maximum(.01,high[sel]))),1,4))
        if motion:
            # Short alternating notes have no six-frame stable interval.
            # Sample middle frames from the raw track for an independent check.
            for ti,fi in zip(t,freq):
                phase=((ti-motion['phase'])/motion['period'])%1
                if ti<end and .22<phase<.78 and fi>0:
                    anchors.append([round(float(ti),4),round(float(fi),2)])
        if intro:
            section['pickupStart']=hits[-pickups]['at']
        if motion:
            section['motion']=motion
        if ix==count-1 and options.get('complete_loop'):
            repeat=repeated
            if not repeat or repeat[1]<.65:
                raise ValueError('No reliable repetition for completion. Keep the measured end.')
            period=repeat[0]
            missing=round(math.ceil((length-.02)/period)*period-length,4)
            if missing>.35*period:
                raise ValueError('Too much missing for safe loop completion. Keep the measured end.')
            if missing>.02:
                # Rejoin at the last voiced release if the upload fades
                # into a short silence. Keep the exact integer cycle length.
                last=max([n[1] for n in notes+bass],default=length)
                section['join']=last if 0<length-last<=.3 and not motion else length
                section['repeat']=repeat
                section['extension']=round(math.ceil((length-.02)/period)*period-length,7)
        sections.append(section)
    return {'sections':sections,'pickups':pickups}


def percussion(spec):
    """Classify isolated broad transients in the 5 ms, 20 Hz/bin spectrum.

    Require a local rise and a fast release. Mid-band novelty concentrated in
    one sinusoid is a lead change, not evidence for a snare.
    """
    drums = {'hats': [], 'snares': []}
    if len(spec) < 5:
        return drums
    delta = np.maximum(0, spec - np.pad(spec[:-4], ((4, 0), (0, 0))))
    high = np.linalg.norm(delta[:, 230:390], axis=1)
    mid = np.linalg.norm(delta[:, 45:210], axis=1)
    level = np.linalg.norm(spec, axis=1).max()
    strength = np.maximum(high, mid)
    gate = max(.032*level, .15*strength.max(), 4*np.median(strength), .01)
    for k in np.flatnonzero(strength > gate):
        if k != max(0, k-6)+np.argmax(strength[max(0, k-6):k+7]):
            continue
        # A wide-band snare can include a hat-like high-frequency crack.
        broad = mid[k] > 2.6 * delta[k, 45:210].max()
        if broad and mid[k] > .67*high[k]:
            role, band = 'snares', slice(45, 210)
        elif high[k] > gate:
            role, band = 'hats', slice(230, 390)
        else:
            continue
        later = min(len(spec)-1, k+(22 if role=='snares' else 13))
        if np.linalg.norm(spec[later, band]) > .68*strength[k]:
            continue
        t = round(max(0, int(k)-1)/200, 4)
        if not drums[role] or t-drums[role][-1] >= .055:
            drums[role].append(t)
    return drums


def descriptors(samples, sr):
    """Reference envelopes from raw samples, independent of the pitch tracker."""
    n = round(.04*sr)
    frames = samples[:len(samples)//n*n].reshape(-1, n)
    # RMS, first difference and short moving average proxy level, brightness
    # and low energy. Use identical filters at 16 kHz on the synthesized side.
    padded = np.pad(frames, ((0, 0), (80, 0)))
    integral = padded.cumsum(axis=1, dtype=np.float64)
    low = (integral[:, 80:]-integral[:, :-80])/80
    def rms(x):
        return np.sqrt(np.mean(x*x, axis=1))
    return np.round(np.stack([rms(frames), rms(np.diff(frames)), rms(low)], axis=1), 6).tolist()
