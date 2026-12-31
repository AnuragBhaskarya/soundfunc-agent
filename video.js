// Browser-side video/MP4 exporter with full multi-codec WebCodecs support + MediaRecorder fallback.
// Supports H.264/AAC, VP9/Opus, AV1/Opus in MP4 via mp4-muxer, plus MediaRecorder fallback.
import { channels } from './export.js';
import { videoClock, recordedClock, micros, RATE } from './video-timing.js';
import { audioPackets, guard, guardedBlock } from './mp4-audio.js';
import { recordedTracks } from './mp4-samples.js';
import { Muxer, ArrayBufferTarget } from './vendor/mp4-muxer/mp4-muxer.mjs';
import {
  FPS, VW, VH, THEMES, altThemeFor, createDropInvertTracker, xAt, shakeAt, shakeOffset,
  makeLayers, frameBackground, frameContent,
} from './draw.js';
import { ymaxOf } from './engine.js';

export { FPS, VW, VH, xAt };

export class NoVideo extends Error {}
export const NO_VIDEO =
  'This browser does not expose WebCodecs or MediaRecorder video encoding. Try Chrome, Edge, or Firefox, or download WAV.';

const VIDEO_CANDIDATES = [
  // H.264 (AVC) high -> main -> constrained baseline @ 1080x1920 60fps
  { mux: 'avc', codec: 'avc1.640033', width: 1080, height: 1920, fps: 60, bitrate: 24_000_000, avc: { format: 'avc' } },
  { mux: 'avc', codec: 'avc1.64002A', width: 1080, height: 1920, fps: 60, bitrate: 24_000_000, avc: { format: 'avc' } },
  { mux: 'avc', codec: 'avc1.4D4032', width: 1080, height: 1920, fps: 60, bitrate: 22_000_000, avc: { format: 'avc' } },
  { mux: 'avc', codec: 'avc1.4D002A', width: 1080, height: 1920, fps: 60, bitrate: 22_000_000, avc: { format: 'avc' } },
  { mux: 'avc', codec: 'avc1.42E02A', width: 1080, height: 1920, fps: 60, bitrate: 20_000_000, avc: { format: 'avc' } },
  // VP9 & AV1 @ 1080x1920 60fps
  { mux: 'vp9', codec: 'vp09.00.41.08', width: 1080, height: 1920, fps: 60, bitrate: 18_000_000 },
  { mux: 'av1', codec: 'av01.0.08M.08', width: 1080, height: 1920, fps: 60, bitrate: 14_000_000 },
  // 1080x1920 30fps fallbacks (still true 1080p before any 720p drop)
  { mux: 'avc', codec: 'avc1.640028', width: 1080, height: 1920, fps: 30, bitrate: 18_000_000, avc: { format: 'avc' } },
  { mux: 'avc', codec: 'avc1.4D4028', width: 1080, height: 1920, fps: 30, bitrate: 16_000_000, avc: { format: 'avc' } },
  { mux: 'avc', codec: 'avc1.42E028', width: 1080, height: 1920, fps: 30, bitrate: 15_000_000, avc: { format: 'avc' } },
  { mux: 'vp9', codec: 'vp09.00.40.08', width: 1080, height: 1920, fps: 30, bitrate: 14_000_000 },
  { mux: 'av1', codec: 'av01.0.05M.08', width: 1080, height: 1920, fps: 30, bitrate: 12_000_000 },
  // Last-resort 720p only when browser rejects all 1080p tiers
  { mux: 'avc', codec: 'avc1.42001E', width: 720, height: 1280, fps: 30, bitrate: 8_000_000, avc: { format: 'avc' } },
  { mux: 'vp9', codec: 'vp09.00.31.08', width: 720, height: 1280, fps: 30, bitrate: 7_000_000 },
  { mux: 'av1', codec: 'av01.0.04M.08', width: 720, height: 1280, fps: 30, bitrate: 6_000_000 },
];

// iPadOS can present a desktop Macintosh user agent. Prefer H.264/AAC
// for Photos, with a bounded queue and an offline 720p retry.
export function appleMobile(device = globalThis.navigator) {
  return /iPhone|iPad|iPod/.test(device?.userAgent) ||
    (/Macintosh/.test(device?.userAgent) && device.maxTouchPoints > 1);
}
export function mobileExport(device = globalThis.navigator) {
  return appleMobile(device) || /Android/i.test(device?.userAgent);
}
const MOBILE_HD = ['avc1.640028', 'avc1.4D4028', 'avc1.42E028'].map(codec => ({
  mux: 'avc', codec, width: 1080, height: 1920, fps: 30, bitrate: 16_000_000, avc: { format: 'avc' },
}));
const MOBILE_VIDEO = ['avc1.42E01F','avc1.4D401F','avc1.64001F'].map(codec => ({
  mux: 'avc', codec, width: 720, height: 1280, fps: 30, bitrate: 8_000_000, avc: { format: 'avc' },
}));
const AUDIO_CANDIDATES = [
  { mux: 'aac', codec: 'mp4a.40.2', bitrates: [256000, 192000, 160000, 128000, undefined] },
  { mux: 'opus', codec: 'opus', bitrates: [256000, 192000, 128000, 96000, undefined] },
];

const DEFAULT_COLOR_SPACE = {
  primaries: 'bt709',
  transfer: 'iec61966-2-1',
  matrix: 'bt709',
  fullRange: false,
};

let cachedConfigPromise = null;

async function probeVideoTier(candidates, hw, latencyMode, bitrateMode) {
  const checks = await Promise.all(
    candidates.map(async (cand) => {
      const cfg = {
        codec: cand.codec,
        width: cand.width,
        height: cand.height,
        bitrate: cand.bitrate,
        framerate: cand.fps,
        ...(bitrateMode ? { bitrateMode } : {}),
        ...(cand.avc ? { avc: cand.avc } : {}),
        ...(hw ? { hardwareAcceleration: hw } : {}),
        ...(latencyMode ? { latencyMode } : {}),
      };
      try {
        const res = await VideoEncoder.isConfigSupported(cfg);
        if (res.supported) return { cand, config: res.config || cfg };
      } catch {}
      return null;
    })
  );
  return checks.find(Boolean) || null;
}

async function probeConfig() {
  if (
    typeof VideoEncoder === 'undefined' ||
    typeof VideoFrame === 'undefined'
  ) {
    return null;
  }

  const hd60 = VIDEO_CANDIDATES.filter((c) => c.width === 1080 && c.height === 1920 && c.fps === 60);
  const hd30 = VIDEO_CANDIDATES.filter((c) => c.width === 1080 && c.height === 1920 && c.fps === 30);
  const sd = VIDEO_CANDIDATES.filter((c) => c.width < 1080);

  // Hardware: prefer 'quality' + VBR; Software OpenH264: prefer 'quality' + 'constant' high bitrate so sparse B&W frames don't starve QP
  const mobile = mobileExport();
  const tiers = mobile ? [
    [MOBILE_HD, 'prefer-hardware', 'quality', undefined, true],
    [MOBILE_HD, undefined, 'quality', undefined, false],
    [MOBILE_VIDEO, 'prefer-hardware', 'quality', undefined, true],
    [MOBILE_VIDEO, undefined, 'quality', undefined, false],
    [MOBILE_VIDEO, undefined, undefined, undefined, false],
  ] : [
    [hd60, 'prefer-hardware', 'quality', 'variable', true],
    [hd60, 'prefer-hardware', 'quality', undefined, true],
    [hd60, 'prefer-hardware', undefined, 'variable', true],
    [hd60, 'prefer-hardware', undefined, undefined, true],
    [hd60, undefined, 'quality', 'constant', false],
    [hd60, 'prefer-software', 'quality', 'constant', false],
    [hd60, undefined, undefined, 'constant', false],
    [hd60, undefined, 'quality', 'variable', false],
    [hd60, undefined, 'quality', undefined, false],
    [hd60, 'prefer-software', 'quality', 'variable', false],
    [hd60, 'prefer-software', 'quality', undefined, false],
    [hd60, undefined, undefined, 'variable', false],
    [hd60, undefined, undefined, undefined, false],
    [hd60, 'prefer-hardware', 'realtime', 'variable', true],
    [hd60, undefined, 'realtime', undefined, false],
    [hd30, 'prefer-hardware', 'quality', 'variable', true],
    [hd30, undefined, 'quality', 'constant', false],
    [hd30, undefined, 'quality', 'variable', false],
    [hd30, 'prefer-software', 'quality', 'variable', false],
    [hd30, undefined, undefined, undefined, false],
    [sd, undefined, undefined, undefined, false],
  ];

  let videoPick = null;
  let isHardware = false;
  for (const [list, hw, lat, bm, hwFlag] of tiers) {
    videoPick = await probeVideoTier(list, hw, lat, bm);
    if (videoPick) {
      isHardware = hwFlag || videoPick.config.hardwareAcceleration === 'prefer-hardware';
      break;
    }
  }
  if (!videoPick) return null;

  const audioTests = [];
  for (const cand of AUDIO_CANDIDATES) {
    if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') break;
    if (mobile && cand.mux !== 'aac') continue;
    for (const bitrate of cand.bitrates) {
      audioTests.push({ cand, bitrate });
    }
  }
  const audioResults = await Promise.all(
    audioTests.map(async ({ cand, bitrate }) => {
      const cfg = {
        codec: cand.codec,
        sampleRate: 48000,
        numberOfChannels: 2,
        ...(bitrate ? { bitrate } : {}),
      };
      try {
        const res = await AudioEncoder.isConfigSupported(cfg);
        if (res.supported) return { audio: res.config || cfg, audioMux: cand.mux };
      } catch {}
      return null;
    })
  );
  let audioPick = audioResults.find(Boolean);
  // Older Safari can encode video frames but lacks AudioEncoder. Capture
  // only audio in real time, then render the pixels on the same offline clock.
  if (!audioPick && mobile && typeof MediaRecorder !== 'undefined') {
    const mime = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4'].find(m => MediaRecorder.isTypeSupported(m));
    if (mime) audioPick = { audio: { codec: 'mp4a.40.2', mime }, audioMux: 'aac' };
  }
  if (!audioPick) return null;

  return {
    video: videoPick.config,
    videoMux: videoPick.cand.mux,
    audio: audioPick.audio,
    audioMux: audioPick.audioMux,
    fps: videoPick.cand.fps,
    vw: videoPick.cand.width,
    vh: videoPick.cand.height,
    isHardware, mobile,
  };
}

/** Probes & caches supported WebCodecs configurations cleanly across AVC/VP9/AV1 + AAC/Opus. */
export async function pickConfig() {
  if (!cachedConfigPromise) {
    cachedConfigPromise = probeConfig().then((res) => {
      if (!res) cachedConfigPromise = null;
      return res;
    });
  }
  return cachedConfigPromise;
}

export function warmupConfig() {
  return pickConfig().catch(() => null);
}

function canvas(w, h) {
  if (!appleMobile() && typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export function drawFrame(g, L, cur, t, xcur, pal = THEMES.light, shakeAmp = 0, trace = null, state = null) {
  const vw = L.vw || VW;
  const vh = L.vh || VH;
  const sh = shakeOffset(shakeAmp, t);
  // Keep type locked to the pixel grid while the graph moves.
  const isShake = !!(sh.dx || sh.dy || sh.zoom !== 1);
  const full =
    !state ||
    !state.ready ||
    state.hadShake ||
    isShake ||
    state.pal !== pal ||
    xcur < state.xcur;

  if (full) frameBackground(g, pal, vw, vh);
  const changed = frameContent(g, L, cur, xcur, pal, sh, trace, undefined, state);
  return full || changed;
}

function yieldTask() {
  if (typeof MessageChannel !== 'undefined') {
    return new Promise((res) => {
      const mc = new MessageChannel();
      mc.port1.onmessage = () => { mc.port1.close(); mc.port2.close(); res(); };
      mc.port2.postMessage(null);
    });
  }
  return new Promise((r) => setTimeout(r, 0));
}

function waitQueue(enc, max) {
  if (enc.encodeQueueSize <= max) return null;
  return new Promise((res, reject) => {
    const deadline = performance.now() + 20000;
    const check = () => {
      if (enc.encodeQueueSize <= max || enc.state === 'closed') res();
      else if (performance.now() > deadline) reject(new NoVideo('Encoding stalled. Retry the same video.'));
      else setTimeout(check, 2);
    };
    // Some implementations close on error without a final dequeue event.
    setTimeout(check, 2);
  });
}

export function pickRecorderMime() {
  if (typeof MediaRecorder === 'undefined') return null;
  const mimes = appleMobile() ? [
    { mime: 'video/mp4;codecs=avc1.42E01F,mp4a.40.2', ext: 'mp4', fileMime: 'video/mp4' },
    { mime: 'video/mp4', ext: 'mp4', fileMime: 'video/mp4' },
  ] : [
    { mime: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4', fileMime: 'video/mp4' },
    { mime: 'video/mp4', ext: 'mp4', fileMime: 'video/mp4' },
    { mime: 'video/webm;codecs=vp9,opus', ext: 'webm', fileMime: 'video/webm' },
    { mime: 'video/webm;codecs=vp8,opus', ext: 'webm', fileMime: 'video/webm' },
    { mime: 'video/webm', ext: 'webm', fileMime: 'video/webm' },
  ];
  for (const m of mimes) {
    try {
      if (MediaRecorder.isTypeSupported(m.mime)) return m;
    } catch {}
  }
  return null;
}

function buildTracer(engine, cur, ymax) {
  if (!engine || !cur || !cur.h) return null;
  try {
    return engine.prepareTrace(cur.h, ymax, cur.display, cur.defs);
  } catch {
    return null;
  }
}

// One picture source for every encoder. A plain export repeats one loop. A
// reel switches scenes at exact sample positions, each with its own layers.
export function makePainter(cur, loop, { mk, pal, layerOpts, vw, vh, bars, ctxOpts, shake = true, invert = false, engine, reel }) {
  const altPal = invert ? altThemeFor(pal) : pal;
  const scenes = reel?.scenes ?? [{ cur, loop, from: 0, start: 0, end: Infinity }];
  let scene, L, LInv, tracer, invertAt;
  const state = { ready: false };
  function enter(next) {
    scene = next;
    state.ready = false;
    state.dp = state.dps = state.values = null;
    if (scene.meme) return;
    const opts = { ...layerOpts, ...(reel && { part: scene.part }), vw, vh, bars, ctxOpts };
    L = makeLayers(scene.cur, mk, { ...opts, pal });
    LInv = invert ? makeLayers(scene.cur, mk, { ...opts, pal: altPal }) : null;
    tracer = buildTracer(reel?.engine ?? engine, scene.cur, ymaxOf(scene.cur.view));
    invertAt = createDropInvertTracker(invert);
  }
  return {
    state,
    draw(g, t) {
      const sample = Math.min(Math.round(t * RATE), reel ? scenes.at(-1).end - 1 : Infinity);
      const next = scenes.find((s) => sample >= s.start && sample < s.end);
      if (next !== scene) enter(next);
      if (scene.meme) {
        drawMeme(g, scene.meme, (sample - scene.start) / RATE, vw, vh);
        return true;
      }
      const passDur = scene.loop ? scene.loop.data.length / RATE : 1;
      if (scene.still) return drawFrame(g, L, scene.cur, 0, -8, pal, 0, { audible: false }, state);
      const time = reel ? (sample - scene.start + scene.from) / RATE : t;
      const x = xAt(time, passDur);
      const raw = reel && !scene.drop ? 0 : shakeAt(scene.loop, time, passDur);
      const inv = invert && invertAt(raw, time);
      return drawFrame(g, inv ? LInv : L, scene.cur, time, x, inv ? altPal : pal, shake ? raw : 0, tracer?.(x) ?? null, state);
    },
  };
}

function drawMeme(g, { frames, fps }, t, vw, vh) {
  const image = frames[Math.min(frames.length - 1, Math.floor(t * fps))];
  const scale = Math.min(vw / image.width, vh / image.height);
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = '#000';
  g.fillRect(0, 0, vw, vh);
  g.drawImage(image, (vw - image.width * scale) / 2, (vh - image.height * scale) / 2, image.width * scale, image.height * scale);
}

// MediaRecorder may start audio late and stop before the last packet flushes.
// Keep both guards out of the finished MP4 and preserve the actual draw times.
async function finishRecording(bytes, samples, times) {
  const { video, audio } = recordedTracks(bytes);
  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: video.codec, width: video.width, height: video.height, timescale: RATE },
    audio: { codec: audio.codec, numberOfChannels: 2, sampleRate: RATE },
    fastStart: 'in-memory',
  });
  const packets = audioPackets(audio.codec);
  for (const sample of audio.samples) packets.push(sample.data);
  const priming = await packets.finish(muxer, samples, true);
  const frames = video.samples;
  const config = video.codec === 'avc' ? { description: video.description } :
    { codec: 'vp09.00.31.08', colorSpace: DEFAULT_COLOR_SPACE };
  const start = recordedClock(frames, times, samples);
  let visible = 0;
  for (let i = 0; i + 1 < start.length; i++) {
    const frame = frames[i];
    const duration = start[i+1] - start[i];
    if (duration >= RATE / 240) visible++;
    muxer.addVideoChunkRaw(frame.data, frame.key ? 'key' : 'delta', micros(start[i]),
      micros(start[i+1]) - micros(start[i]), i ? undefined : { decoderConfig: config });
  }
  if (visible < samples / RATE * 15) throw new Error('Missing video frames.');
  muxer.finalize({ samples, priming });
  return { bytes: new Uint8Array(muxer.target.buffer), frames: start.length - 1 };
}

function recordingSource(context, dest, one, n, prefix, right) {
  const length = n + 2 * prefix;
  const buf = context.createBuffer(right ? 2 : 1, length, RATE);
  const ch = buf.getChannelData(0);
  for (let s = 0; s < length; s += 8192) {
    const count = Math.min(8192, length - s);
    const data = guardedBlock(one, s, count, prefix, n, right);
    ch.set(data.subarray(0, count), s);
    if (right) buf.getChannelData(1).set(data.subarray(count), s);
  }
  const src = context.createBufferSource();
  src.buffer = buf;
  src.connect(dest);
  return src;
}

async function recordAudio(context, one, n, mime, progress, right) {
  if (context?.state !== 'running' || context.sampleRate !== RATE)
    throw new NoVideo('Audio unavailable. Tap Play before retrying.');
  const dest = context.createMediaStreamDestination();
  let rec, src, timer;
  try {
    const prefix = 2 * guard;
    src = recordingSource(context, dest, one, n, prefix, right);
    rec = new MediaRecorder(dest.stream, { mimeType: mime, audioBitsPerSecond: 256000 });
    const parts = [];
    await new Promise((resolve, reject) => {
      rec.ondataavailable = e => { if (e.data?.size) parts.push(e.data); };
      rec.onerror = e => reject(e.error || new Error('Audio capture failed.'));
      rec.onstop = resolve;
      rec.start();
      const t = context.currentTime;
      const deadline = performance.now() + 5000 + (n + prefix * 2) * 1000 / RATE;
      src.start(t);
      timer = setInterval(() => {
        if (context.state !== 'running' || document.hidden || performance.now() > deadline)
          return reject(new NoVideo('Keep this page open to finish the audio.'));
        const samples = (context.currentTime - t) * RATE;
        if (samples >= n + 2 * prefix) {
          clearInterval(timer);
          if (rec.state === 'recording') rec.stop();
        } else progress(samples / (n + 2 * prefix));
      }, 50);
    });
    const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
    const { audio } = recordedTracks(bytes, { audioOnly: true });
    if (audio.codec !== 'aac' && appleMobile()) throw new Error('AAC unavailable');
    const packets = audioPackets(audio.codec);
    for (const sample of audio.samples) packets.push(sample.data);
    return { packets, codec: audio.codec };
  } finally {
    clearInterval(timer);
    if (rec?.state === 'recording') rec.stop();
    try { src?.stop(); } catch {}
    src?.disconnect();
    for (const track of dest.stream.getTracks()) track.stop();
  }
}

/** Real-time MediaRecorder fallback when WebCodecs isn't available. */
async function makeViaRecorder(cur, one, bars, onProgress, opts, pal, loopObj) {
  const pick = pickRecorderMime();
  if (!pick || typeof document === 'undefined') throw new NoVideo(NO_VIDEO);

  const SR = 48000;
  const n = one.length * bars;
  const seconds = n / SR;
  const mobile = mobileExport();
  const vw = mobile ? 720 : VW;
  const vh = mobile ? 1280 : VH;
  const fps = 30;

  const cv = document.createElement('canvas');
  cv.width = vw;
  cv.height = vh;
  const g = cv.getContext('2d', { alpha: false });
  const painter = makePainter(cur, loopObj, {
    mk: canvas, pal, layerOpts: opts.layerOpts, vw, vh, bars, shake: opts.shake !== false,
    invert: opts.invertOnDrop && opts.invertOnDrop !== 'off' ? opts.invertOnDrop : false, engine: opts.engine, reel: opts.reel,
  });
  painter.draw(g, 0);

  const actx = opts.audioContext || new AudioContext({ sampleRate: SR });
  let stream, rec, src, dest, animation;
  try {
    if (actx.state !== 'running') {
      if (mobile && opts.audioContext) throw new NoVideo('Audio is paused. Tap Play once, then retry your video.');
      await actx.resume();
    }
    dest = actx.createMediaStreamDestination();
    const prefix = pick.ext === 'mp4' ? guard * 2 : 0;
    src = recordingSource(actx, dest, one, n, prefix, opts.right);

    stream = new MediaStream([
      ...cv.captureStream(fps).getVideoTracks(),
      ...dest.stream.getAudioTracks(),
    ]);
    const chunks = [];
    rec = new MediaRecorder(stream, { mimeType: pick.mime, videoBitsPerSecond: mobile ? 10_000_000 : 18_000_000, audioBitsPerSecond: 192_000 });
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size) chunks.push(e.data);
    };

    const video = stream.getVideoTracks()[0];
    const t0 = performance.now();
    const times = [];
    let frames = 0, last = -1, maxGap = 0;
    const blob = await new Promise((resolve, reject) => {
      rec.onstop = () => resolve(new Blob(chunks, { type: pick.fileMime }));
      rec.onerror = (e) => reject(e.error || new Error('MediaRecorder failed'));
      rec.start();
      const start = actx.currentTime;
      const audioStart = start + prefix / SR;
      src.start(start);
      const step = () => {
        try {
          const elapsed = actx.currentTime - audioStart;
          if (document.hidden || actx.state !== 'running' || performance.now()-t0 > (seconds+5)*1000)
            throw new NoVideo('Recording paused. Keep this tab visible and retry the same video.');
          // Leave the first picture intact through the audio guards. Submit
          // frame zero at the loop boundary, even if the first RAF is late.
          if (elapsed < 0) {
            animation = requestAnimationFrame(step);
            return;
          }
          if (elapsed >= seconds) {
            maxGap = Math.max(maxGap, seconds-last);
            if (elapsed >= seconds + prefix / SR) rec.stop();
            else animation = requestAnimationFrame(step);
            return;
          }
          // Pace drawing to the audio clock, even on a 120 Hz screen.
          if (last < 0 || Math.floor(last*fps) !== Math.floor(elapsed*fps)) {
            maxGap = Math.max(maxGap, elapsed-Math.max(0,last));
            last = elapsed;
            const time = frames === 0 ? 0 : elapsed;
            painter.draw(g, time);
            times.push(Math.round(time * RATE));
            video.requestFrame?.();
            frames++;
            if (frames % 6 === 0) onProgress(elapsed / seconds);
          }
          animation = requestAnimationFrame(step);
        } catch (e) { reject(e); }
      };
      step();
    });
    let bytes = new Uint8Array(await blob.arrayBuffer());
    if (!blob.size || frames < seconds*15 || maxGap > 0.45)
      throw new NoVideo('Recording stalled. Close other tabs and retry the same video in the foreground.');
    if (pick.ext === 'mp4') {
      try {
        ({ bytes, frames } = await finishRecording(bytes, n, times));
      } catch {
        throw new NoVideo('Could not verify recording sync. Keep this tab open and retry the same video.');
      }
    }
    onProgress(1);
    return {
      bytes, ext: pick.ext, mime: pick.fileMime,
      frames, seconds, codec: pick.mime, ms: performance.now() - t0,
    };
  } finally {
    cancelAnimationFrame(animation);
    if (rec?.state === 'recording') rec.stop();
    try { src?.stop(); } catch {}
    src?.disconnect();
    for (const track of stream?.getTracks() ?? []) track.stop();
    if (!opts.audioContext) await actx.close().catch(() => {});
    cv.width = cv.height = 0;
  }
}

export async function loadMathFont() {
  // Measure once with the same face that will draw the static sheet.
  await globalThis.document?.fonts?.load('52px "STIX Two Math"').catch(() => {});
}

export async function makeMp4(cur, one, bars, onProgress = () => {}, opts = {}) {
  if (opts.layerOpts?.formulaStyle === 'beautified') await loadMathFont();
  const pal = opts.pal || THEMES.light;
  const loopObj = opts.loop || cur.loop || null;
  if (loopObj?.side) {
    const [left, right] = channels(loopObj);
    one = left;
    opts = { ...opts, right };
  }
  const cfg = await warmupConfig();
  if (cfg) {
    try {
      const captured = cfg.audio.mime ? await recordAudio(opts.audioContext, one, one.length * bars,
        cfg.audio.mime, p => onProgress(p * .45), opts.right) : null;
      const render = choice => makeViaCodecs(cur, one, bars,
        captured ? p => onProgress(.45 + .55 * p) : onProgress, opts, pal, loopObj,
        captured ? { ...choice, audioMux: captured.codec, packets: captured.packets } : choice);
      try {
        return await render(cfg);
      } catch (error) {
        if (!cfg.mobile || cfg.vw <= 720 || document.hidden) throw error;
        const lower = await probeVideoTier(MOBILE_VIDEO, undefined, 'quality');
        if (!lower) throw error;
        return await render({ ...cfg, video: lower.config, vw: 720, vh: 1280, isHardware: false });
      }
    } catch (error) {
      if (!cfg.mobile || document.hidden || !pickRecorderMime()) throw error;
      onProgress(0);
    }
  }
  return makeViaRecorder(cur, one, bars, onProgress, opts, pal, loopObj);
}

async function makeViaCodecs(cur, one, bars, onProgress, opts, pal, loopObj, cfg) {
  const SR = 48000;
  const n = one.length * bars;
  const seconds = n / SR;
  const fps = cfg.fps;
  const clock = videoClock(one.length, bars, fps);
  const frames = clock.frames;

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: cfg.videoMux, width: cfg.vw, height: cfg.vh, timescale: RATE },
    audio: { codec: cfg.audioMux, numberOfChannels: 2, sampleRate: SR },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });
  let failure = null;
  const fail = (e) => {
    if (!failure) failure = e;
  };

  const packets = cfg.packets ?? audioPackets(cfg.audioMux);
  const aenc = cfg.packets ? null : new AudioEncoder({
    output: (c, m) => { try { packets.output(c, m); } catch (e) { fail(e); } },
    error: fail,
  });
  let venc, cv, staticVf;
  try {
    let audioDone;
    if (aenc) {
      aenc.configure(cfg.audio);
      const block = cfg.mobile ? 8192 : 48000;
      // Feed through the end of the pass, including the encoder lookahead.
      // Circular reads keep the transform windows at the seam in context.
      const prefix = cfg.audioMux === 'aac' ? guard + 4096 + (1024 - n % 1024) % 1024 : 0;
      const inputLength = n + (prefix ? 2 * prefix : 4096);
      for (let s = 0; s < inputLength; s += block) {
        const m = Math.min(block, inputLength - s);
        const buf = guardedBlock(one, s, m, prefix, n, opts.right);
        const ad = new AudioData({
          format: 'f32-planar',
          sampleRate: SR,
          numberOfFrames: m,
          numberOfChannels: 2,
          timestamp: Math.round((s * 1e6) / SR),
          data: buf,
        });
        try { aenc.encode(ad); } finally { ad.close(); }
        if (cfg.mobile) {
          const wait = waitQueue(aenc, 4);
          if (wait) await wait;
          if (failure) throw failure;
        }
      }
      audioDone = aenc.flush().catch(fail);
    }
    let produced = 0;

    venc = new VideoEncoder({
      output: (c, m) => {
        if (m?.decoderConfig && !m.decoderConfig.colorSpace) {
          m = { ...m, decoderConfig: { ...m.decoderConfig, colorSpace: DEFAULT_COLOR_SPACE } };
        }
        try {
          const ts = micros(clock.sample(produced));
          if (Math.abs(ts - c.timestamp) > 1) throw new NoVideo('Unexpected video timestamp.');
          // Some hardware encoders omit or round the supplied duration.
          const bytes = new Uint8Array(c.byteLength);
          c.copyTo(bytes);
          muxer.addVideoChunkRaw(bytes, c.type, ts, micros(clock.sample(produced + 1)) - ts, m);
          produced++;
        } catch (e) { fail(e); }
      },
      error: fail,
    });
    venc.configure(cfg.video);

    // Keep layers & target canvas in CPU memory when software-encoding to eliminate GPU->CPU readback stalls
    const ctxOpts = cfg.isHardware ? undefined : { willReadFrequently: true };
    const painter = makePainter(cur, loopObj, {
      mk: canvas, pal, layerOpts: opts.layerOpts, vw: cfg.vw, vh: cfg.vh, bars, ctxOpts, shake: opts.shake !== false,
      invert: opts.invertOnDrop && opts.invertOnDrop !== 'off' ? opts.invertOnDrop : false, engine: opts.engine, reel: opts.reel,
    });
    const frameState = painter.state;
    cv = canvas(cfg.vw, cfg.vh);
    const g = cv.getContext('2d', ctxOpts ? { alpha: false, ...ctxOpts } : { alpha: false });
    const t0 = performance.now();
    let lastYield = t0;
    for (let fr = 0; fr < frames; fr++) {
      if (failure) break;
      const t = clock.time(fr);
      const changed = painter.draw(g, t);
      const ts = micros(clock.sample(fr));
      const next = micros(clock.sample(fr + 1));
      const dur = Math.max(1, next - ts);

      let vf = null;
      if (!cfg.mobile && !changed && staticVf) {
        try {
          vf = new VideoFrame(staticVf, { timestamp: ts, duration: dur });
        } catch {
          vf = null;
        }
      }
      if (!vf) {
        vf = new VideoFrame(cv, { timestamp: ts, duration: dur });
        if (staticVf) {
          staticVf.close();
          staticVf = null;
        }
        if (!cfg.mobile && !frameState.dp && !frameState.hadShake) {
          try {
            staticVf = vf.clone();
          } catch {
            staticVf = null;
          }
        }
      }
      try { venc.encode(vf, { keyFrame: fr % fps === 0 }); }
      finally { vf.close(); }

      const w = waitQueue(venc, cfg.mobile ? 2 : 16);
      if (w) await w;
      if (performance.now() - lastYield > 120) {
        onProgress((fr + 1) / frames);
        await yieldTask();
        lastYield = performance.now();
      }
    }
    await venc.flush();
    await audioDone;
    if (failure) throw failure;
    if (produced !== frames)
      throw new NoVideo('The encoder skipped frames. Please retry the same video.');
    const priming = await packets.finish(muxer, n, !!cfg.packets);
    muxer.finalize({ samples: n, priming });
    onProgress(1);
    return {
      bytes: new Uint8Array(muxer.target.buffer),
      ext: 'mp4',
      mime: 'video/mp4',
      frames,
      seconds,
      codec: `${cfg.video.codec}+${cfg.audioMux}`,
      ms: performance.now() - t0,
    };
  } finally {
    staticVf?.close();
    if (venc && venc.state !== 'closed') venc.close();
    if (aenc && aenc.state !== 'closed') aenc.close();
    if (cv) cv.width = cv.height = 0;
  }
}
