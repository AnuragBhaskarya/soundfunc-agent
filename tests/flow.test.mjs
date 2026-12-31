// What a new user does: describe a beat, then get a hook or a stems video of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { listProjects, PROJECTS_DIR, syncIndex } from '../mcp/lib/projects.mjs';

const run = promisify(execFile);
test('a described beat becomes a hook and a stems video', async () => {
  const memory = await mkdtemp(path.join(tmpdir(), 'sf-flow-')), id = 'flow-test-' + process.pid;
  const studio = (...args) => run(process.execPath, ['mcp/studio.mjs', ...args], { env: { ...process.env, SF_MEMORY_DIR: memory } });
  try {
    await studio('original', id, 'dark hardtekk, 142 bpm, three notes, bell lead, distorted bass, intro then build then drop', '--save');
    for (const mode of ['hook', 'stems']) {
      const made = JSON.parse((await studio('video', id, '--mode', mode, '--check')).stdout);
      assert.equal(made.problems, undefined, JSON.stringify(made.problems));
      assert.ok(made.dropAt > 3 && made.scenes.some((s) => s.drop));
    }
  } finally {
    await rm(path.join(PROJECTS_DIR, id), { recursive: true, force: true }); await rm(memory, { recursive: true, force: true });
    await syncIndex();
  }
});

test('every listed project can be opened', async () => {
  const { projects } = JSON.parse(await readFile(path.join(PROJECTS_DIR, 'index.json'), 'utf8'));
  assert.ok(projects.length && (await listProjects()).length >= projects.length);
});
