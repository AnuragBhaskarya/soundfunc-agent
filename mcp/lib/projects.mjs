import { rawScore } from '../../program.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const STUDIO_ROOT = path.resolve(__dirname, '../..');
export const PROJECTS_DIR = path.join(STUDIO_ROOT, 'projects');
export const INDEX_FILE = path.join(PROJECTS_DIR, 'index.json');
export const CORE_PRESETS_FILE = path.join(STUDIO_ROOT, 'presets.json');

const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;

export function assertSlug(slug, label = 'project id') {
  if (!slug || typeof slug !== 'string' || !SAFE_SLUG_RE.test(slug)) {
    throw new Error(`Invalid ${label}: "${slug}". Use lowercase letters, digits, "-" or "_".`);
  }
  return slug;
}

async function writeJSON(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(tmp, JSON.stringify(data,null,2) + '\n', {flag:'wx'});
    await fs.rename(tmp,file);
  } finally {
    await fs.rm(tmp,{force:true});
  }
}

export async function syncIndex() {
  await fs.mkdir(PROJECTS_DIR, { recursive: true });
  const entries = await fs.readdir(PROJECTS_DIR, { withFileTypes: true });
  const slugs = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !SAFE_SLUG_RE.test(ent.name)) continue;
    const pfile = path.join(PROJECTS_DIR, ent.name, 'project.json');
    try {
      await fs.access(pfile);
      slugs.push(ent.name);
    } catch {}
  }
  slugs.sort();
  await writeJSON(INDEX_FILE,{projects:slugs});
  return slugs;
}

export async function listProjects() {
  const slugs = await syncIndex();
  const out = [];
  for (const slug of slugs) {
    try {
      const proj = await getProject(slug);
      const parts = Array.isArray(proj.parts) && proj.parts.length
        ? proj.parts.map((p, i) => ({ id: p.id || `part-${i + 1}`, label: p.label || `Part ${i + 1}`, unit: p.unit }))
        : [{ id: 'main', label: proj.label || proj.title || slug, unit: proj.unit }];
      out.push({
        id: proj.id || slug,
        title: proj.title || slug,
        artist: proj.artist || '',
        bpm: proj.bpm || null,
        key: proj.key || '',
        source: proj.source || '',
        parts,
      });
    } catch {}
  }
  return out;
}

export async function getProject(slug) {
  assertSlug(slug);
  const pfile = path.join(PROJECTS_DIR, slug, 'project.json');
  const raw = await fs.readFile(pfile, 'utf8');
  return JSON.parse(raw);
}

export async function saveProject({ id, title, artist, bpm, key, source, parts, part, recipe, transcription, performance, createOnly = false, replace = false }) {
  assertSlug(id);
  const dir = path.join(PROJECTS_DIR, id);
  if (createOnly) {
    await fs.mkdir(PROJECTS_DIR, {recursive:true});
    try { await fs.mkdir(dir); }
    catch (err) {
      if (err.code === 'EEXIST') throw new Error('Project already exists. Choose a new id.');
      throw err;
    }
  } else await fs.mkdir(dir, { recursive: true });
  const pfile = path.join(dir, 'project.json');

  let existing = null;
  if (!replace) {
    try {
      existing = JSON.parse(await fs.readFile(pfile, 'utf8'));
    } catch {}
  }

  let nextParts;
  if (Array.isArray(parts) && parts.length) {
    nextParts = parts.map((pt, i) => ({
      id: pt.id ? assertSlug(pt.id, 'part id') : `part-${i + 1}`,
      label: pt.label || `Part ${i + 1}`,
      unit: pt.unit,
      ...(pt.tone ? { tone: pt.tone } : {}),
      ...(pt.space ? { space: pt.space } : {}),
      ...(pt.wave ? { wave: pt.wave } : {}),
      ...rawScore(pt.display, pt.defs || []),
    }));
  } else if (part) {
    const pid = part.id ? assertSlug(part.id, 'part id') : 'part-1';
    const curParts = Array.isArray(existing?.parts) ? [...existing.parts] : [];
    const normPart = {
      id: pid,
      label: part.label || pid,
      unit: part.unit,
      ...(part.tone ? { tone: part.tone } : {}),
      ...(part.space ? { space: part.space } : {}),
      ...(part.wave ? { wave: part.wave } : {}),
      ...rawScore(part.display, part.defs || []),
    };
    const idx = curParts.findIndex((p) => p.id === pid);
    if (idx >= 0) curParts[idx] = normPart;
    else curParts.push(normPart);
    nextParts = curParts;
  } else if (existing?.parts) {
    nextParts = existing.parts;
  } else {
    throw new Error('Provide either "parts" array or single "part" object to save.');
  }

  const doc = {
    id,
    title: title ?? existing?.title ?? id,
    ...(artist ?? existing?.artist ? { artist: artist ?? existing?.artist } : {}),
    ...(bpm ?? existing?.bpm ? { bpm: bpm ?? existing?.bpm } : {}),
    ...(key ?? existing?.key ? { key: key ?? existing?.key } : {}),
    ...(source ?? existing?.source ? { source: source ?? existing?.source } : {}),
    updatedAt: new Date().toISOString(),
    parts: nextParts,
  };

  if (performance) await writeJSON(path.join(dir,'performance.json'), performance);
  if (transcription) await writeJSON(path.join(dir,'transcription.json'), transcription);
  if (recipe) await writeJSON(path.join(dir,'recipe.json'), recipe);
  await writeJSON(pfile,doc);
  await syncIndex();
  return { path: pfile, project: doc };
}

export async function deleteProject(id, partId = null) {
  assertSlug(id);
  const dir = path.join(PROJECTS_DIR, id);
  if (partId) {
    const existing = await getProject(id);
    const parts = (existing.parts || []).filter((p) => p.id !== partId);
    if (parts.length === (existing.parts || []).length) {
      throw new Error(`Part "${partId}" not found in project "${id}".`);
    }
    if (parts.length > 0) {
      return saveProject({ ...existing, parts, replace: true });
    }
  }
  await fs.rm(dir, { recursive: true, force: true });
  await syncIndex();
  return { deleted: id, partId: partId || null };
}
