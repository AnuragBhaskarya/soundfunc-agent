// Seamless 48 kHz loop exporters: 16-bit WAV, Ogg Vorbis, and gapless LAME-tagged MP3.

export const SR = 48000;
const MP3_KBPS = 192;
const MP3_SPF = 1152;
const LAME_DELAY = 576;
const WRAP = 1152;

// Keep the center signal available for mono analysis and legacy formulas.
export function channels({ data, side }) {
  if (!side) return [data, data];
  const left = new Float32Array(data.length), right = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) {
    left[i] = data[i] - side[i];
    right[i] = data[i] + side[i];
  }
  return [left, right];
}

export function wavBytes(mono, sr = SR, right = mono) {
  const n = mono.length;
  const dataLen = n * 4;
  const b = new ArrayBuffer(44 + dataLen);
  const v = new DataView(b);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataLen, true);
  str(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 2, true);
  v.setUint32(24, sr, true);
  v.setUint32(28, sr * 4, true);
  v.setUint16(32, 4, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataLen, true);
  let o = 44;
  for (let k = 0; k < n; k++) {
    const s = Math.trunc(Math.max(-1, Math.min(1, mono[k])) * 32767);
    v.setInt16(o, s, true);
    v.setInt16(o + 2, Math.trunc(Math.max(-1, Math.min(1, right[k])) * 32767), true);
    o += 4;
  }
  return new Uint8Array(b);
}

export function repeat(one, times) {
  const out = new Float32Array(one.length * times);
  for (let i = 0; i < times; i++) out.set(one, i * one.length);
  return out;
}

async function encodeWith(W, mime, wasm, opts, mono, right = mono) {
  const enc = await W.createEncoder(mime, wasm);
  enc.configure({ sampleRate: SR, channels: 2, ...opts });
  const parts = [];
  const CH = 48000;
  for (let i = 0; i < mono.length; i += CH) {
    const c = mono.subarray(i, i + CH);
    parts.push(enc.encode([c, right.subarray(i, i + CH)]).slice());
  }
  parts.push(enc.finalize().slice());
  const len = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function oggBytes(W, wasm, mono, right) {
  return encodeWith(W, 'audio/ogg', wasm, { vbrQuality: 5 }, mono, right);
}

function crc16(bytes, n) {
  let crc = 0;
  for (let i = 0; i < n; i++) {
    crc ^= bytes[i];
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
  }
  return crc & 0xffff;
}

const MP3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_RATES = [44100, 48000, 32000];

function mp3Frames(buf) {
  const frames = [];
  let p = 0;
  while (p + 4 <= buf.length) {
    if (buf[p] !== 0xff || (buf[p + 1] & 0xfe) !== 0xfa) throw new Error(`mp3: frame sync lost at ${p}`);
    const br = MP3_BITRATES[buf[p + 2] >> 4];
    const sr = MP3_RATES[(buf[p + 2] >> 2) & 3];
    const pad = (buf[p + 2] >> 1) & 1;
    const len = Math.floor((144 * br * 1000) / sr) + pad;
    frames.push(p);
    p += len;
  }
  return frames;
}

export async function mp3Bytes(W, wasm, mono, right = mono) {
  const n = mono.length;
  const wrap = Math.min(WRAP, n);
  const pad = (data) => {
    const padded = new Float32Array(n + 2 * wrap);
    padded.set(data.subarray(n - wrap), 0);
    padded.set(data, wrap);
    padded.set(data.subarray(0, wrap), wrap + n);
    return padded;
  };
  const padded = pad(mono);
  const audio = await encodeWith(W, 'audio/mpeg', wasm, { bitrate: MP3_KBPS, outputSampleRate: SR }, padded,
    right === mono ? padded : pad(right));
  const frames = mp3Frames(audio).length;
  const delay = LAME_DELAY + wrap;
  const endPad = frames * MP3_SPF - LAME_DELAY - padded.length + wrap;
  if (delay > 4095 || endPad < 0 || endPad > 4095) throw new Error(`mp3: delay ${delay} / padding ${endPad} out of range`);

  const size = Math.floor((144 * MP3_KBPS * 1000) / SR);
  const tag = new Uint8Array(size);
  tag.set(audio.subarray(0, 4), 0);
  tag[2] &= ~0x02;
  const stereo = ((tag[3] >> 6) & 3) !== 3;
  let o = 4 + (stereo ? 32 : 17);
  const dv = new DataView(tag.buffer);
  const total = size + audio.length;
  [...'Info'].forEach((c, i) => (tag[o + i] = c.charCodeAt(0)));
  dv.setUint32(o + 4, 0x0000000f);
  dv.setUint32(o + 8, frames);
  dv.setUint32(o + 12, total);
  for (let i = 0; i < 100; i++) tag[o + 16 + i] = Math.min(255, Math.floor((i / 100) * 256));
  dv.setUint32(o + 116, 50);
  o += 120;
  [...'LAME3.100'].forEach((c, i) => (tag[o + i] = c.charCodeAt(0)));
  tag[o + 9] = 0x01;
  tag[o + 10] = 200;
  tag[o + 19] = 0;
  tag[o + 20] = MP3_KBPS;
  tag[o + 21] = delay >> 4;
  tag[o + 22] = ((delay & 0x0f) << 4) | (endPad >> 8);
  tag[o + 23] = endPad & 0xff;
  tag[o + 24] = 0;
  tag[o + 25] = 0;
  dv.setUint32(o + 28, total);
  dv.setUint16(o + 32, crc16(audio, audio.length));
  dv.setUint16(o + 34, crc16(tag, 190));

  const out = new Uint8Array(total);
  out.set(tag, 0);
  out.set(audio, size);
  return out;
}

export function fileBase(name) {
  const s = name.replace(/[^\w.-]+/g, '_').replace(/_+/g, '_').replace(/^[_.]+|[_.]+$/g, '');
  return (s || 'soundfunc').slice(0, 60);
}
