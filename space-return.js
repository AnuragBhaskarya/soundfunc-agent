import { SR } from './engine.js';

// A shared stereo room for melodic sends. Orthogonal feedback scatters
// reflections between four different paths. Warm up across a loop seam.
export function roomReturn(send, mid, side, duck, wrap) {
  const a = new Float32Array(1493), b = new Float32Array(1867);
  const c = new Float32Array(2203), d = new Float32Array(2647);
  const n = mid.length;
  const warm = wrap ? Math.ceil(2 * SR / n) * n : 0;
  let bass = 0, x = 0, y = 0, z = 0, w = 0;
  for (let i = 0; i < n + warm; i++) {
    const j = i % n;
    bass += .022 * (send[j] - bass);
    const input = (send[j] - bass) * .55;
    const ia = i % a.length, ib = i % b.length, ic = i % c.length, id = i % d.length;
    x += .46 * (a[ia] - x);
    y += .46 * (b[ib] - y);
    z += .46 * (c[ic] - z);
    w += .46 * (d[id] - w);
    a[ia] = input + .43 * (x + y + z + w);
    b[ib] = input + .43 * (x - y + z - w);
    c[ic] = input + .43 * (x + y - z - w);
    d[id] = -input + .43 * (x - y - z + w);
    if (i < warm) continue;
    const gain = .42 * (1 - .6 * duck[j]);
    mid[j] += gain * (x + y - z + w);
    side[j] += gain * (x - y + z + w);
  }
}
