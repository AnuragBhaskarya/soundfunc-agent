// MP4 track times use PCM samples. Packet timestamps alone cannot tell us how
// much priming a platform AAC encoder or a real-time recorder introduced.
import { Muxer, ArrayBufferTarget } from './vendor/mp4-muxer/mp4-muxer.mjs';
import { RATE, micros } from './video-timing.js';

// This sync pulse lives in the guard audio only. All packets containing it
// are removed before writing the file, even for players ignoring edit lists.
const pulse = Float32Array.from({ length: 512 }, (_, i) =>
  .3 * Math.sin(Math.PI * i / 512) * Math.sin(i * (.12 + i * .0017)));
export const guard = 8192;

export function guardedBlock(one, start, length, prefix, total, right = one) {
  const block = new Float32Array(2 * length);
  let at = 0;
  while (at < length) {
    const off = ((start + at - prefix) % one.length + one.length) % one.length;
    const count = Math.min(length - at, one.length - off);
    block.set(one.subarray(off, off + count), at);
    block.set(right.subarray(off, off + count), length + at);
    at += count;
  }
  if (prefix) {
    for (const p of [prefix - guard, prefix + total + guard]) {
      const first = Math.max(start, p);
      const end = Math.min(start + length, p + pulse.length);
      if (first < end) {
        const marker = pulse.subarray(first - p, end - p);
        block.set(marker, first - start);
        block.set(marker, length + first - start);
      }
    }
  }
  return block;
}

export function locatePulse(data) {
  let best = 0, offset = -1;
  for (let i = 0; i <= data.length - pulse.length; i++) {
    let sum = 0;
    for (let j = 0; j < pulse.length; j++) sum += pulse[j] * data[i + j];
    if (sum > best) { best = sum; offset = i; }
  }
  if (best < 4) throw new Error('Could not measure audio timing.');
  return offset;
}

// The MP4 edit is the sole trim instruction. A second pre-skip in the
// decoder's OpusHead made Chromium remove the first 312 samples twice.
function opusHeader() {
  const header = new Uint8Array(19);
  header.set(new TextEncoder().encode('OpusHead'));
  header.set([1, 2], 8);
  const view = new DataView(header.buffer);
  view.setUint32(12, RATE, true);
  return header;
}

export function opusSamples(packet) {
  const config = packet[0] >> 3;
  const unit = config >= 16 ? 120 << (config & 3) :
    config >= 12 ? 480 << (config & 1) : [480, 960, 1920, 2880][config & 3];
  const count = [1, 2, 2, packet[1] & 63][packet[0] & 3];
  if (!count || count * unit > 5760) throw new Error('Invalid Opus packet.');
  return count * unit;
}

export function audioPackets(codec) {
  const packets = [];
  let length = 0, config;
  function push(bytes, meta) {
    config ??= meta?.decoderConfig;
    const size = codec === 'aac' ? 1024 : opusSamples(bytes);
    packets.push({ bytes, at: length, size });
    length += size;
  }
  function output(chunk, meta) {
    const bytes = new Uint8Array(chunk.byteLength);
    chunk.copyTo(bytes);
    push(bytes, meta);
  }
  function write(muxer, start, end) {
    const decoderConfig = codec === 'opus' ? { description: opusHeader() } : config;
    let base;
    for (const { bytes, at, size } of packets) {
      if (at < start || at >= end) continue;
      const meta = base === undefined && decoderConfig ? { decoderConfig } : undefined;
      base ??= at;
      muxer.addAudioChunkRaw(bytes, 'key', micros(at - base), micros(size), meta);
    }
  }
  // Read AAC access units directly where possible. A media player can
  // apply its own trim before decodeAudioData returns the probe.
  async function rawAAC(first, to) {
    const chunks = packets.filter(p => p.at >= first.at && p.at < to);
    const pcm = new Float32Array(chunks.length * 1024);
    let offset = 0, failed = false;
    const decoder = new AudioDecoder({
      output(frame) {
        try {
          if (frame.sampleRate !== RATE || offset + frame.numberOfFrames > pcm.length)
            throw new Error('Unexpected decoder output.');
          frame.copyTo(pcm.subarray(offset), { planeIndex: 0, format: 'f32-planar' });
          offset += frame.numberOfFrames;
        } catch { failed = true; } finally { frame.close(); }
      },
      error() { failed = true; },
    });
    try {
      decoder.configure({
        codec: 'mp4a.40.2', numberOfChannels: 2, sampleRate: RATE,
        description: config?.description ?? new Uint8Array([0x11, 0x90]),
      });
      for (const p of chunks) decoder.decode(new EncodedAudioChunk({
        type: 'key', timestamp: micros(p.at - first.at), data: p.bytes,
      }));
      await decoder.flush();
      if (failed || offset !== pcm.length) throw new Error('Incomplete AAC probe.');
      return first.at + locatePulse(pcm);
    } finally {
      if (decoder.state !== 'closed') decoder.close();
    }
  }

  // Decode only a small window of the actual encoded packets. No microphone,
  // audio output, user file or network service is involved.
  async function measure(from, to) {
    const first = packets.find(p => p.at + p.size > from);
    if (!first) throw new Error('Missing audio packets.');
    if (codec === 'aac' && typeof AudioDecoder !== 'undefined') {
      try { return await rawAAC(first, to); } catch { /* Use explicit timing below. */ }
    }
    const probe = new Muxer({
      target: new ArrayBufferTarget(),
      audio: { codec, sampleRate: RATE, numberOfChannels: 2 },
      fastStart: 'in-memory',
    });
    write(probe, first.at, to);
    const end = packets.find(p => p.at >= to)?.at ?? length;
    // Ask legacy QuickTime and edit-aware decoders for the same window.
    // This offset is only for measuring. The final edit uses the observed
    // position, never a hardcoded codec delay.
    const skip = codec === 'aac' ? 2112 : 0;
    const full = end - first.at;
    probe.finalize({ samples: full - skip, priming: skip });
    const context = new OfflineAudioContext(1, 1, RATE);
    const decoded = await context.decodeAudioData(probe.target.buffer);
    const removed = full - decoded.length;
    if (removed !== skip && removed !== 0) throw new Error('Unexpected decoder trim.');
    return first.at + removed + locatePulse(decoded.getChannelData(0));
  }
  async function finish(muxer, samples, recorder = false) {
    let start;
    if (recorder || codec === 'aac') {
      start = await measure(0, recorder ? RATE / 2 : guard + 4096) + guard;
      const expected = start + samples + guard;
      const end = await measure(expected - guard, expected + guard);
      if (Math.abs(expected - end) > 2) throw new Error('Recording lost audio samples.');
    } else {
      const d = config?.description;
      // OpusHead carries the codec's lookahead in little-endian PCM samples.
      const view = !d ? null : ArrayBuffer.isView(d)
        ? new DataView(d.buffer, d.byteOffset, d.byteLength) : new DataView(d);
      start = view ? view.getUint16(10, true) : 0;
    }
    if (length < start + samples) throw new Error('Incomplete encoded audio.');
    const index = packets.findIndex(p => p.at + p.size > start);
    // Retain one complete packet of overlap for transform decoding.
    const base = packets[Math.max(0, index - 1)].at;
    const priming = start - base;
    if (priming + pulse.length >= guard) throw new Error('Invalid audio guard.');
    write(muxer, base, start + samples);
    return priming;
  }
  return { output, push, finish };
}
