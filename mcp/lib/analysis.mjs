import { events, inferKey } from '../intelligence/theory.mjs';
import { knowledge } from '../intelligence/knowledge.mjs';
import { stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { assertSlug } from './projects.mjs';

// song-setup installs NumPy here, so the system Python needs nothing.
const VENV_PYTHON = fileURLToPath(new URL('../../.data/demucs/bin/python', import.meta.url));
const AUDIO_WORKER = fileURLToPath(new URL('../audio_worker.py', import.meta.url));
// Reuse a repeated local analysis within one session. Cache only measurements,
// never a waveform, URL or saved score. Replacing the source invalidates it.
const recent = new Map();
export async function runAudioWorker(payload) {
  if (!['recreate', 'sketch'].includes(payload.mode) || /^https?:/.test(payload.source))
    return executeWorker(payload);
  const info = await stat(payload.source);
  const stem = payload.lead_stem ? await stat(payload.lead_stem) : null;
  const key = JSON.stringify([
    info.ino,
    info.mtimeMs,
    info.size,
    stem?.mtimeMs,
    stem?.size,
    stem?.ino,
    payload,
  ]);
  if (!recent.has(key)) {
    if (recent.size >= 4) recent.delete(recent.keys().next().value);
    const result = executeWorker(payload).catch((error) => {
      if (recent.get(key) === result) recent.delete(key);
      throw error;
    });
    recent.set(key, result);
  }
  return structuredClone(await recent.get(key));
}

function executeWorker(payload) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.env.SF_PYTHON || (existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3'), [AUDIO_WORKER], {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 120000,
    });
    const out = [];
    const err = [];
    proc.stdout.on('data', (d) => out.push(d));
    proc.stderr.on('data', (d) => err.push(d));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) {
        try {
          resolve(JSON.parse(Buffer.concat(out).toString('utf8')));
        } catch (e) {
          reject(new Error(`Invalid JSON from audio_worker: ${e.message}`));
        }
      } else {
        reject(new Error(`audio_worker failed (${code}): ${Buffer.concat(err).toString('utf8').trim()}`));
      }
    });
    proc.stdin.on('error', (e) => {
      if (e.code !== 'EPIPE') reject(e);
    });
    proc.stdin.end(JSON.stringify(payload));
  });
}

export const sketchSchema = z.object({
  source: z.string().min(1),
  id: z.string(),
  title: z.string().optional(),
  start_sec: z.number().nonnegative().optional(),
  bpm: z.number().min(30).max(260).optional(),
  bars: z.number().int().min(1).max(4).default(2),
  parts: z.number().int().min(1).max(8).default(1),
  subdiv: z.enum(['auto', '8th', '16th']).default('auto'),
  tuning_cents: z.number().min(-100).max(100).optional(),
  prefer_side: z.boolean().optional(),
  f_lo: z.number().min(60).optional(),
  f_hi: z.number().max(8000).optional(),
});

export async function sketch(input) {
  const { id, title, ...args } = sketchSchema.parse(input);
  assertSlug(id);
  const result = await runAudioWorker({ ...args, mode: 'sketch' });
  const source = sourceName(args.source);
  result.recipe = { id, title: title ?? id, source, ...result.recipe };
  const tags = new Set(['recreation']);
  const attacks = [];
  for (const part of result.recipe.parts) {
    const cue = result.cues[part.id];
    const phrase = events({ ...part, bars: args.bars });
    attacks.push(...phrase);
    if (cue.motion) tags.add('glide');
    if (cue.octavePairs) tags.add('octave');
    if (cue.bass?.roots || cue.bass?.note) tags.add('drop');
  }
  if (Math.abs(result.recipe.tuningCents) > 30) tags.add('detuning');
  if (new Set(attacks.map(([, n]) => n)).size >= 4) result.cues.possibleKeys = inferKey(attacks);
  const advice = await knowledge({ project: id, topic: [...tags].join(' ') });
  if (advice.listenerNotes?.length) result.cues.corrections = advice.listenerNotes;
  if (tags.size > 1 && advice.references.length) result.cues.compare = advice.references[0][0];
  return result;
}

export function sourceName(input) {
  // Keep private paths and URL parameters out of the saved score.
  let source = path.basename(input);
  if (/^https?:/.test(input)) {
    const url = new URL(input);
    const video = url.searchParams.get('v');
    source = url.origin + url.pathname + (video ? '?v=' + encodeURIComponent(video) : '');
  }
  return source;
}
