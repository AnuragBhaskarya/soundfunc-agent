// Handles are opaque local capabilities. Never persist recordings or private URLs.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, statSync, renameSync } from 'node:fs';
import path from 'node:path';
import { STUDIO_ROOT } from '../lib/projects.mjs';
const ttl = 24 * 3600 * 1000;
const valid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function workflow(kind) {
  const dir = path.join(process.env.SF_MEMORY_DIR || path.join(STUDIO_ROOT, '.data', 'musician'), 'takes');
  const file = (id) => path.join(dir, id + '.json');
  function put(id, record) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = file(randomUUID()) + '.tmp';
    writeFileSync(temp, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    renameSync(temp, file(id));
  }
  function load(id) {
    if (typeof id !== 'string' || !valid.test(id)) return;
    let row;
    try {
      row = JSON.parse(readFileSync(file(id), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
    if (row.expires < Date.now()) {
      rmSync(file(id), { force: true });
      return;
    }
    if (row.kind === 'listening' && kind !== 'listening')
      throw Error('This is a listening comparison. Use the vote command.');
    if (row.kind !== kind)
      throw Error(
        row.kind === 'daw'
          ? 'DAW take. Use sf_daw with from.take'
          : 'Composition take. Use sf_assess or sf_produce with take',
      );
    return row;
  }
  return {
    get(id) {
      return load(id)?.value;
    },
    has(id) {
      return !!load(id);
    },
    delete(id) {
      if (load(id)) rmSync(file(id), { force: true });
    },
    save(value) {
      const id = randomUUID();
      put(id, {
        kind,
        expires: Date.now() + ttl,
        stage: kind === 'daw' ? 'scheduled' : value.cues ? 'measured' : 'planned',
        value,
      });
      const files = readdirSync(dir).filter((f) => valid.test(f.slice(0, -5)) && f.endsWith('.json'));
      if (files.length > 64)
        for (const f of files
          .map((f) => ({ f, t: statSync(path.join(dir, f), { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
          .sort((a, b) => b.t - a.t)
          .slice(64))
          rmSync(path.join(dir, f.f), { force: true });
      return id;
    },
    mark(id, stage, reason) {
      const row = load(id);
      if (row) put(id, { ...row, stage, reason });
    },
    status(id) {
      const row = load(id);
      if (row) return { stage: row.stage, reason: row.reason, expires: row.expires };
    },
  };
}

export function recovery(error) {
  const message =
    error.issues
      ?.map((i) => i.path.join('.') + ' ' + i.message)
      .slice(0, 3)
      .join(', ') ?? error.message;
  const fix = /source|preserv|lock|measured/i.test(message)
    ? 'Keep measured roles intact. Use sf_ideas with keep for a transformation.'
    : /range|register|pitch/i.test(message)
      ? 'Adjust the indicated pitch or reduce its bend.'
      : /gate|hit|bass|overlap/i.test(message)
        ? 'Check the named lane, increasing offsets and release before the next attack.'
        : /exist/.test(message)
          ? 'Choose a fresh project id.'
          : 'Correct the indicated field and retry the same take.';
  return { issue: message.slice(0, 360), next: fix };
}
