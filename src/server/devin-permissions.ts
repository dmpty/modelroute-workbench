import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ApprovalMode } from '../shared/types.js';
import { writeJson } from './config.js';
import { object } from './validation.js';

export const devinPermissionModes = {
  ask: { flag: 'normal', session: 'accept-edits' },
  assist: { flag: 'smart', session: 'smart' },
  full: { flag: 'dangerous', session: 'bypass' },
} satisfies Record<ApprovalMode, { flag: string; session: string }>;

function nativeConfig() {
  const directory = process.platform === 'win32'
    ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  let source: string;
  try {
    source = readFileSync(join(directory, 'devin', 'config.json'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('无法读取 Devin 用户配置。');
  }
  try {
    // Devin accepts JSON with comments and trailing commas.
    const stringsOrComments = /("(?:[^"\\]|\\.)*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
    const withoutComments = source.replace(/^\uFEFF/, '').replace(stringsOrComments, '$1');
    const json = withoutComments.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, '$1');
    return object(JSON.parse(json), 'Devin 用户配置');
  } catch {
    throw new Error('Devin 用户配置无法解析。');
  }
}

export function requestApprovalConfig(directory: string) {
  const base = nativeConfig();
  const permissions = base.permissions === undefined ? {} : object(base.permissions, 'Devin 权限配置');
  const existing = Array.isArray(permissions.ask) ? permissions.ask : [];
  const path = join(directory, 'devin-permissions-' + randomUUID() + '.json');
  writeJson(path, {
    ...base, permission_mode: 'normal',
    permissions: { ...permissions, ask: [...new Set([...existing, 'Write(**)', 'exec'])] },
  });
  return {
    path,
    remove() {
      try { unlinkSync(path); } catch { /* The CLI no longer uses this file. */ }
    },
  };
}
