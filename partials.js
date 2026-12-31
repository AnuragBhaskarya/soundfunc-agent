// Additive synthesis driven by graph pitch. Each pair is [frequency ratio, amplitude].
// The second graph lane is reserved for the independently driven exponential sub.
import { SR, freqOf, audible } from './engine.js';

export function partialMix(engine, handle, data, ymax, tone) {
  const layers = engine.evalLayers(handle, Float64Array.from({length:data.length},(_,i)=>16*i/data.length-8));
  const voices = layers.length-1-Object.keys(tone.drums??{}).length;
  const norm = Math.sqrt(tone.partials.reduce((s,[,a])=>s+a*a,0)*Math.max(1,voices));
  data.fill(0);
  for (const [index,ys] of layers.entries()) {
    const low = index===1;
    const hat = index===tone.drums?.hats;
    const transient = hat || index===tone.drums?.snares;
    let previous = 0;
    const partials = low ? [[1,1],[2,.38],[3,.18]] : tone.partials;
    let phase = 0, age = 0, seed = 389 + index;
    const release = Math.round(SR*(low ? .008:.005));
    let remaining = 0;
    const gains = new Float32Array(data.length);
    for (let i=data.length-1;i>=0;i--) {
      remaining = audible(ys[i],ymax) ? remaining+1 : 0;
      gains[i] = Math.min(1,remaining/release);
    }
    for (let i=0;i<data.length;i++) {
      if (!gains[i]) { age=phase=0; continue; }
      const f = freqOf(ys[i]);
      phase += 2*Math.PI*f/SR;
      age += 1/SR;
      if (transient) {
        seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
        const noise = seed/2147483648-1;
        const grain = noise - previous*(hat?.95:.4);
        previous=noise;
        const env=gains[i]*Math.min(1,age/.0006)*Math.exp(-age*(hat?92:36));
        data[i]+=env*(hat?.19*grain:.38*grain+.27*Math.sin(phase));
        continue;
      }
      // A short high-frequency burst decays independently of the note body.
      const edge = low ? 0 : (tone.brightness ?? 0)*Math.exp(-age*22);
      let sample=0;
      for (let k=0;k<partials.length;k++) {
        const [ratio,weight]=partials[k];
        const freq = f*ratio;
        if (freq>18000) continue;
        const angle=phase*ratio + k*k*.77;
        const extra=low ? 0 : tone.drift;
        const detuned=extra ? .38*Math.sin(angle+2*Math.PI*age*extra*ratio) : 0;
        sample += weight*(1+edge*Math.max(0,Math.min(1,(ratio-1)/3))) * Math.min(1,(18000-freq)/4000)*(Math.sin(angle)+detuned);
      }
      if (!low && tone.breath) {
        seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
        sample += tone.breath*(seed/2147483648-1)*(1+edge);
      }
      const env=gains[i]*Math.min(1,age/(low ? .001:tone.attack));
      data[i] += env*(low ? .76*Math.tanh(sample*2.4) : .49*tone.drive*sample*Math.exp(-age*tone.decay)/norm);
    }
  }
  for (let i=0;i<data.length;i++) data[i]=.91*Math.tanh(data[i]);
}
