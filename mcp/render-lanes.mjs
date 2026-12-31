// Lets the stem reader hear our lanes. One JSON request per line in, length-prefixed float audio out.
import { createInterface } from 'node:readline';
import { expand } from './lib/remake.mjs';
import { playGroup } from '../performance.js';

for await (const line of createInterface({ input: process.stdin })) {
  let bytes;
  try {
    const ask = JSON.parse(line), out = expand(ask).map((p) => playGroup(p.score, ask.play)), all = new Float32Array(out.reduce((n, d) => n + d.length, 0));
    let at = 0; for (const d of out) { all.set(d, at); at += d.length; }
    bytes = Buffer.from(all.buffer);
  } catch (e) { process.stderr.write(e.message + '\n'); bytes = Buffer.alloc(0); }
  const head = Buffer.alloc(4); head.writeUInt32LE(bytes.length); process.stdout.write(head); process.stdout.write(bytes);
}
