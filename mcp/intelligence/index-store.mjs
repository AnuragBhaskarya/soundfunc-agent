// Private analysis index. The manifest remains authoritative, including removals.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { STUDIO_ROOT } from '../lib/projects.mjs';
let current, db;
export function indexStore() {
  const dir = process.env.SF_MEMORY_DIR || path.join(STUDIO_ROOT, '.data', 'musician');
  if (current === dir && db) return db;
  db?.close();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  db = new DatabaseSync(path.join(dir, 'analysis.sqlite'));
  db.exec(`PRAGMA busy_timeout=3500;
    CREATE TABLE IF NOT EXISTS graphs(project TEXT PRIMARY KEY, version TEXT, traits TEXT);
    CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, stage TEXT, expires INTEGER, summary TEXT);`);
  current = dir;
  return db;
}
export function logStage(id, stage, summary) {
  const store = indexStore();
  store.prepare('DELETE FROM runs WHERE expires < ?').run(Date.now());
  store
    .prepare('INSERT OR REPLACE INTO runs VALUES(?,?,?,?)')
    .run(id, stage, Date.now() + 86400000, JSON.stringify(summary));
}
export function runStatus(id) {
  const row = indexStore().prepare('SELECT * FROM runs WHERE id=? AND expires>?').get(id, Date.now());
  if (row) return { ...JSON.parse(row.summary), stage: row.stage, expires: row.expires };
}
