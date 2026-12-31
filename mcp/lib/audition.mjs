import { execFileSync } from 'node:child_process';
import path from 'node:path';

// Keep the raw stems untouched. Choose a common RMS target that leaves
// headroom for the highest crest factor, and separate takes by 180 ms.
export function renderAudition(dir, reports, formulas) {
  const target = Math.min(.19, ...reports.map(r => .9 * r.rms / r.peak));
  const inputs = reports.flatMap(r => ['-i', r.outPath]);
  const filters = reports.map(({ rms, seconds }, i) =>
    `[${i}:a]volume=${target / rms},afade=t=out:st=${seconds - .012}:d=0.012,apad=pad_dur=0.18[a${i}]`);
  filters.push(reports.map((_, i) => `[a${i}]`).join('') + `concat=n=${reports.length}:v=0:a=1[out]`);
  const file = path.join(dir, 'audition-matched.wav');
  if (reports.some(r => r.outPath === file)) throw new Error('Rename part audition-matched before previewing');
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...inputs, '-filter_complex', filters.join(';'), '-map', '[out]', file]);
  let elapsed = 0;
  const cues = reports.map(({ id }, i) => {
    const start = Number(elapsed.toFixed(3));
    elapsed += Math.round(16 * formulas[i].unit * 48000) / 48000 + .18;
    return { id, start };
  });
  return { file, cues };
}
