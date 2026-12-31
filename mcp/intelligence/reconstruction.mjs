import { rackToneSchema } from '../lib/daw.mjs';

// Use the written lead and absolute seconds. No PCM or hidden MIDI in playback.
export function instrumentScore(part, s, bpm, texture, tailMs = 0) {
  const { lead, bass, color, bassColor } = s;
  if (!lead.length || !color?.partials?.length || (bass.length && !bassColor) || s.extension) return;
  const bars = (part.unit * bpm) / 15;
  if (bars < 0.03125 || bars > 32) return;
  const defs = [['sfLow', '20'], ...structuredClone(part.defs).filter(([k]) => !/^y[2-7]$/.test(k))];
  const set = (key, value) => {
    defs.find(([k]) => k === key)[1] = value;
  };
  set('pitch(h)', 'ln(h/178.75)/0.45');
  if (bass.length) set('kick(u)', '112*exp(-78*u)+5*exp(-10*u)');
  // Reset every gate even when the low oscillator is continuously voiced.
  const arms = [];
  const lengths = [];
  const requested = tailMs * 0.001;
  for (let i = 0; i < bass.length; i++) {
    const [a, b, f] = bass[i];
    const end = Math.min(b + requested, (bass[i + 1]?.[0] ?? Infinity) - 0.003, part.unit * 16);
    lengths.push([b - a, Math.max(b - a, end - a)]);
    if (end - a < 0.01) return;
    arms.push('s<' + a, '0/0', 's<' + +end.toFixed(5), f + '+kick(s-' + a + ')');
  }
  if (bass.length) {
    set('low', 'piecewise(' + arms.join(',') + ',0/0)');
    defs.push(['y2', 'pitch(low)']);
  }
  const saw = texture === 'raw' || texture === 'rawBass';
  const bright = texture === 'raw' || texture === 'rawLead';
  const channel = (instrument, count, gainDb, extra = {}) => ({
    instrument,
    velocities: Array(count).fill(127),
    gainDb,
    directHz: true,
    duck: 0,
    attackMs: 1,
    releaseMs: 7,
    ...extra,
  });
  const starts = lead.filter(([a], i) => !i || a > lead[i - 1][1]).length;
  // Lengthen the release without changing the attack or filling the next gate.
  const stretch = lengths.reduce((s, [base, used]) => s + used / base, 0) / Math.max(1, lengths.length);
  const curve = bassColor?.levelCurve?.map(([t, amp]) => [t + Math.max(0, t - 0.06) * (stretch - 1), amp]);
  const rack = [
    channel(bright ? 'rawSaw' : 'reed', starts, -6 + color.leadDb + (bright ? 3 : 0), {
      automation: color.automation,
      ...(bright ? { drive: 0.15, cutoff: 2350 } : { partials: color.partials }),
    }),
  ];
  if (bass.length)
    rack.push(
      channel(saw ? 'rawSaw' : 'kick', bass.length, saw ? -3.7 : -6, {
        ...(saw
          ? { cutoff: 1290, drive: 0.82, movement: 0 }
          : {
              graphSweep: true,
              partials: [
                [1, 1],
                ...bassColor.harmonics.flatMap((v, i) => (i && v > 0.05 ? [[i + 1, v * 0.55]] : [])),
              ],
            }),
        distortion: saw ? 0.36 : bassColor.grit,
        releaseMs: tailMs ? Math.min(80, 7 + tailMs * 0.35) : 7,
        ...(curve?.length && { levelCurve: curve }),
      }),
    );
  for (const [key, instrument] of [
    ['snares', 'rim'],
    ['hats', 'hat'],
  ]) {
    const hitting = s.drums[key] ?? [];
    if (hitting.length) rack.push(channel(instrument, hitting.length, instrument === 'rim' ? -16 : -21));
  }
  if (rack.some((c) => c.velocities.length > 128)) return;
  return { ...part, defs, tone: rackToneSchema.parse({ bars, wrap: false, linear: true, rack }) };
}
