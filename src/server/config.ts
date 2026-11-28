import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Routing } from '../shared/types.js';

export interface Settings {
  routing: Routing;
  scripts: { directory: string; enabled: boolean }[];
  remoteModels: Record<string, string>;
  textOnlyPiModels?: string[];
  modelVisibility?: Record<string, boolean>;
  fusionNames?: Record<string, string>;
}

export function readJson<T>(path: string, initial: T): T {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as T : initial;
}

export function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

export class Config {
  private readonly settingsPath: string;
  private readonly secretsPath: string;

  constructor(dataDir: string) {
    this.settingsPath = join(dataDir, 'settings.json');
    this.secretsPath = join(dataDir, 'script-credentials.json');
  }

  read(): Settings {
    return readJson(this.settingsPath, {
      routing: { masterId: '', routerId: '', defaultWorkerId: '', rules: [] },
      scripts: [],
      remoteModels: {},
    });
  }

  update(change: (settings: Settings) => void) {
    const settings = this.read();
    change(settings);
    writeJson(this.settingsPath, settings);
  }

  credentials() {
    return readJson<Record<string, Record<string, string>>>(this.secretsPath, {});
  }

  setScriptCredential(id: string, key: string, value: string) {
    const all = this.credentials();
    const scoped = { ...(Object.hasOwn(all, id) ? all[id] : {}) };
    if (value) Object.defineProperty(scoped, key, { enumerable: true, configurable: true, value });
    else delete scoped[key];
    writeJson(this.secretsPath, { ...all, [id]: scoped });
  }
}

export class Redactor {
  private readonly secrets = new Set<string>();
  private ordered: string[] = [];

  constructor() {
    for (const [key, value] of Object.entries(process.env)) {
      if (/(?:KEY|TOKEN|SECRET|PASS(?:WORD)?|CREDENTIAL)(?:_|$)/i.test(key)) this.add(value);
    }
  }

  add(secret: unknown) {
    if (typeof secret !== 'string' || secret.length < 4 || this.secrets.has(secret)) return;
    this.secrets.add(secret);
    this.ordered = [...this.secrets].sort((a, b) => b.length - a.length);
  }

  clean(value: string, limit = 24000): string {
    let text = value;
    for (const secret of this.ordered) text = text.replaceAll(secret, '[已隐藏]');
    return text.slice(0, limit);
  }

  stream(value: string): string {
    // Hold potential suffixes so a credential split between two chunks is never published.
    let hold = 0;
    for (const secret of this.ordered) {
      for (let length = Math.min(secret.length - 1, value.length); length > hold; length--) {
        if (value.endsWith(secret.slice(0, length))) {
          hold = length;
          break;
        }
      }
    }
    if (!hold) return this.clean(value);
    const cutoff = value.length - hold;
    let end = cutoff;
    // Keep any complete credential that crosses the cutoff so clean() can redact it in full.
    for (const secret of this.ordered) {
      const start = value.lastIndexOf(secret, cutoff);
      if (start !== -1) end = Math.max(end, start + secret.length);
    }
    return this.clean(value.slice(0, end));
  }
}
