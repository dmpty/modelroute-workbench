import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export class InputError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export function object(value: unknown, name = '请求'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError(name + '必须是对象。');
  }
  return value as Record<string, unknown>;
}

export function string(value: unknown, name: string, max = 500, allowEmpty = false): string {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim())) {
    throw new InputError(name + '无效或过长。');
  }
  return value.trim();
}

export function list(value: unknown, name: string, max = 48): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new InputError(name + '格式或数量无效。');
  return value;
}

export function strings(value: unknown, name: string, max = 48): string[] {
  return list(value, name, max).map(item => string(item, name, 1024));
}

export function slug(value: unknown, name: string): string {
  const id = string(value, name, 80);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) throw new InputError(name + '包含无效字符。');
  return id;
}

export function inside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep));
}

export function projectPath(root: string, path: string, allowAbsolute = false): string {
  if ((!allowAbsolute && (isAbsolute(path) || /^[a-z]:/i.test(path))) || path.includes('\0')) {
    throw new InputError('路径必须位于项目目录内。');
  }
  const target = resolve(root, path);
  if (!inside(root, target)) throw new InputError('路径必须位于项目目录内。');
  // Look through links in every existing ancestor, including when the leaf is new.
  let ancestor = target;
  while (true) {
    try {
      lstatSync(ancestor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || ancestor === root) throw error;
      ancestor = dirname(ancestor);
    }
  }
  const real = resolve(realpathSync.native(ancestor), relative(ancestor, target));
  if (!inside(realpathSync.native(root), real)) throw new InputError('路径必须位于项目目录内。');
  return real;
}

export function relativePath(root: string, path: string): string {
  return relative(realpathSync.native(root), projectPath(root, path, true)).split(sep).join('/') || '.';
}

export function allowsFileWrite(root: string, writes: string[] | undefined, path: string): boolean {
  try {
    const target = projectPath(root, path, true);
    return !writes || writes.some(scope => inside(projectPath(root, scope), target));
  } catch {
    return false;
  }
}

export function hasWholeProjectScope(writes: string[] | undefined): boolean {
  return writes === undefined || writes.includes('.');
}

export function modelId(kind: string, provider: string, id: string): string {
  return [kind, provider, id].map(encodeURIComponent).join(':');
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
