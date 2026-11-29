import { readdir, stat, lstat } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { Artifact } from '../shared/types.js';
import { projectPath, relativePath } from './validation.js';

export const assetFolder = '.modelroute-workbench-artifacts';
const ignored = new Set(['.git', 'node_modules', '.venv', 'vendor', '.modelroute-workbench-data', assetFolder]);
const image = new Set(['.png', '.jpeg', '.jpg', '.webp', '.gif', '.avif']);
const video = new Set(['.mp4', '.webm', '.mov']);

export function assetKind(path: string): Artifact['kind'] {
  const extension = extname(path).toLowerCase();
  if (image.has(extension)) return 'image';
  if (video.has(extension)) return 'video';
  return 'file';
}

export async function snapshot(root: string, scopes: string[]): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  let budget = 5000;
  async function walk(path: string) {
    if (--budget < 0) return;
    const item = await lstat(path).catch(() => undefined);
    if (!item || item.isSymbolicLink()) return;
    if (item.isFile()) {
      files.set(relativePath(root, path), [item.mtimeMs, item.ctimeMs, item.size].join('/'));
      return;
    }
    if (!item.isDirectory()) return;
    const children = await readdir(path).catch(() => []);
    for (const child of children) {
      if (budget < 0) break;
      if (!ignored.has(child)) await walk(join(path, child));
    }
  }
  for (const scope of scopes) {
    try { await walk(projectPath(root, scope)); } catch { /* A path may be removed during a scan. */ }
  }
  return files;
}

export function changedFiles(before: Map<string, string>, after: Map<string, string>): string[] {
  return [...new Set([...after.keys(), ...before.keys()])]
    .filter(path => before.get(path) !== after.get(path));
}

export function normalizeFiles(project: string, files: string[]): string[] {
  return [...new Set(files.flatMap(path => {
    try { return [relativePath(project, path)]; } catch { return []; }
  }))].slice(0, 250);
}

export async function normalizeArtifacts(project: string, entries: { path: string; name?: string }[]): Promise<Artifact[]> {
  const files = new Map<string, Artifact>();
  for (const entry of entries.slice(0, 60)) {
    try {
      const path = relativePath(project, entry.path);
      if (!(await stat(projectPath(project, path))).isFile()) continue;
      files.set(path, { path, name: typeof entry.name === 'string' ? entry.name.slice(0, 160) : basename(path), kind: assetKind(path) });
    } catch { /* Skip missing, inaccessible or out-of-project files. */ }
  }
  return [...files.values()];
}
