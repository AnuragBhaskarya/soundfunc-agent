// The PCM loop is the clock. Distribute the fractional frame over one pass,
// then repeat those same frame boundaries. Every repeat starts on sample 0.
export const RATE = 48000;
export const micros = samples => Math.round(samples * 1e6 / RATE);

// 1,600 samples is one frame at 30 fps and two at 60. A loop with a fractional
// last frame gets trimmed or padded when an editor snaps the clip to its own
// timeline. Nudge the tempo by at most half a frame per part, never the pitch.
export const FRAME = 1600;
export function lockUnit(unit, parts = 1) {
  const step = FRAME * parts;
  return Math.max(1, Math.round(16 * unit * RATE / step)) * step / (16 * RATE);
}

export function videoClock(length, repeats, fps) {
  const perPass = Math.max(1, Math.round(length * fps / RATE));
  const frames = perPass * repeats;
  const sample = frame => Math.round(frame * length / perPass);
  return { frames, sample, time: frame => sample(frame) / RATE };
}

// MediaRecorder's video track can start with the first canvas change,
// hundreds of ms after its audio track. Never subtract the audio warm-up
// from video timestamps. Match captured pictures to the actual draw clock.
// When a draw was missed, keep the measured spacing between pictures.
export function recordedClock(frames, draws, samples) {
  if (!frames.length || !draws.length || draws[0] !== 0) throw new Error('Missing initial frame.');
  const limit = RATE * .18;
  const starts = [0];
  const ticks = frames.map(frame => Math.round(frame.time * RATE));
  // Some browsers emit an initial still before the first requested frame.
  // Only collapse an actual long initial hold, never a series of frames.
  const lead = Math.max(0, ticks.at(-1) - draws.at(-1));
  // A delayed last capture must not change the origin of the whole clip.
  // A long first interval is the recorder holding the initial still until
  // the requested zero frame. The remaining times are relative to it.
  const initialHold = ticks[1] > limit && lead > RATE / 10 ? ticks[1] : 0;
  const duplicate = initialHold && frames.length === draws.length + 1;
  for (let i = 1; i < frames.length; i++) {
    // A key frame captured during warm-up and the requested frame zero
    // show the same image. Share the first display interval between them.
    let tick = ticks[i] - initialHold;
    if (duplicate) tick = i === 1 ? Math.floor(draws[1] / 2) : draws[i-1];
    else if (frames.length === draws.length && !initialHold) tick = draws[i];
    else if (initialHold && i === 1 && tick < RATE / 240) tick = Math.floor((ticks[2] - initialHold) / 2);
    if (tick >= samples) break;
    starts.push(tick);
  }
  starts.push(samples);
  for (let i = 1; i < starts.length; i++) {
    const delta = starts[i] - starts[i-1];
    // Don't ship an apparently complete movie with a crushed intro, a
    // frozen ending, a missing timestamp, or a long gap during playback.
    if (!(delta > 0 && delta <= limit) || (delta < RATE / 240 && i < starts.length - 1))
      throw new Error('Recording lost video timing.');
  }
  return starts;
}
