import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  CONFIG_DIR_NAME, DefaultPackageManager, getAgentDir, hasTrustRequiringProjectResources, loadSkills,
  SettingsManager, type PathMetadata,
} from '@earendil-works/pi-coding-agent';
import type { McpResource, ResourceInventory, ResourceList, ResourceSource, SkillResource } from '../shared/resources.js';
import { routerMcpName } from './bridge.js';
import type { Redactor } from './config.js';
import { devinCommand } from './devin-agent.js';
import { inside } from './validation.js';

type DevinList = (kind: 'skills' | 'mcp', cwd: string) => Promise<unknown>;
interface PiMcpConfig {
  servers: {
    name: string; scope: 'global' | 'project'; override?: string;
    config: { command?: string; enabled?: boolean };
  }[];
  errors: unknown[];
}

const execute = promisify(execFile);
const unavailable = <T>(): ResourceList<T> => ({ items: [], state: 'unavailable' });
const sort = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function resourceName(value: unknown, redactor: Redactor): string | undefined {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}_.: -]{0,159}$/u.test(value)) return;
  return redactor.clean(value, 160);
}

function readOptional(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

const pathKey = process.platform === 'win32' ? (path: string) => resolve(path).toLowerCase() : resolve;

function piProjectTrust(cwd: string, agentDir: string, settings: SettingsManager): boolean | undefined {
  try {
    // The SDK's trust reader takes a write lock. Inventory only needs the current saved decisions.
    const content = readOptional(join(agentDir, 'trust.json'));
    if (content !== undefined) {
      const data: unknown = JSON.parse(content.replace(/^\uFEFF/, ''));
      if (!isRecord(data)) return undefined;
      const decisions = new Map<string, boolean>();
      for (const [key, value] of Object.entries(data)) {
        if (value === null) continue;
        if (typeof value !== 'boolean') return undefined;
        const path = pathKey(key);
        if (!decisions.has(path)) decisions.set(path, value);
      }
      let scope = cwd;
      try { scope = realpathSync(cwd); } catch { /* Use the selected path when canonicalization fails. */ }
      while (true) {
        const decision = decisions.get(pathKey(scope));
        if (decision !== undefined) return decision;
        const parent = dirname(scope);
        if (scope === parent) break;
        scope = parent;
      }
    }
    return !hasTrustRequiringProjectResources(cwd) || settings.getDefaultProjectTrust() === 'always';
  } catch {
    return undefined;
  }
}

function settingsForInventory(cwd: string, agentDir: string) {
  const settings = SettingsManager.fromStorage({
    withLock(scope, consume) {
      const folder = scope === 'global' ? agentDir : join(cwd, CONFIG_DIR_NAME);
      consume(readOptional(join(folder, 'settings.json')));
    },
  }, { projectTrusted: false });
  const projectTrusted = piProjectTrust(cwd, agentDir, settings);
  settings.setProjectTrusted(projectTrusted === true);
  return { settings, projectTrusted };
}

async function piSkills(cwd: string, agentDir: string, settings: SettingsManager, redactor: Redactor) {
  try {
    // Legacy npm discovery may run npm root. Keep the configured executable out of this read-only path.
    const customNpm = Boolean(settings.getNpmCommand()?.length);
    if (customNpm) settings.applyOverrides({ npmCommand: [] });
    const resolver = new DefaultPackageManager({ cwd, agentDir, settingsManager: settings, builtinExtensions: ['mcp'],
      commandOutput: 'capture' });
    let missingPackage = false;
    const { skills, extensions } = await resolver.resolve(async () => {
      missingPackage = true;
      return 'skip';
    });
    const enabled = skills.filter(item => item.enabled);
    const metadataByPath = new Map(enabled.map(item => [pathKey(item.path), item.metadata]));
    const { skills: discovered, diagnostics } = loadSkills({
      cwd, agentDir, skillPaths: enabled.map(item => item.path), includeDefaults: false,
    });
    const items = discovered.flatMap(skill => {
      const name = resourceName(skill.name, redactor);
      if (!name) return [];
      let path = skill.filePath;
      let metadata: PathMetadata | undefined = metadataByPath.get(pathKey(path));
      while (!metadata && path !== dirname(path)) {
        path = dirname(path);
        metadata = metadataByPath.get(pathKey(path));
      }
      const scope = (metadata?.scope ?? skill.sourceInfo.scope) === 'project' ? 'project' : 'user';
      const source: ResourceSource = metadata?.origin === 'package' ? `${scope}-package` : scope;
      const item: SkillResource = { name, source };
      if (skill.disableModelInvocation) item.access = 'explicit';
      return [item];
    });
    const partial = Boolean(settings.drainErrors().length || diagnostics.length || missingPackage
      || customNpm || items.length !== discovered.length);
    const inventory: ResourceList<SkillResource> = { items: items.sort(sort), state: partial ? 'partial' : 'ready' };
    return { skills: inventory, mcpExtensionEnabled: extensions.some(item => item.path === 'builtin:mcp' && item.enabled) };
  } catch {
    return { skills: unavailable<SkillResource>() };
  }
}

async function piMcp(cwd: string, agentDir: string, projectTrusted: boolean, redactor: Redactor): Promise<ResourceList<McpResource>> {
  try {
    // Pi 1.7 ships its config parser in dist. The public MCP extension would connect to servers.
    const module = new URL('./extensions/mcp/config.js', import.meta.resolve('@earendil-works/pi-coding-agent'));
    const { loadMcpConfig } = await import(module.href) as {
      loadMcpConfig(options: { cwd: string; agentDir: string; projectTrusted: boolean }): PiMcpConfig;
    };
    const { servers, errors } = loadMcpConfig({ cwd, agentDir, projectTrusted });
    const items = servers.flatMap(({ name: rawName, scope, override, config }) => {
      const name = resourceName(rawName, redactor);
      if (!name) return [];
      const source: ResourceSource = override ? 'project-override' : scope === 'project' ? 'project' : 'user';
      const transport = config.command ? 'stdio' : 'http';
      const item: McpResource = { name, source, transport, enabled: config.enabled !== false };
      return [item];
    });
    return { items: items.sort(sort), state: errors.length || items.length !== servers.length ? 'partial' : 'ready' };
  } catch {
    return unavailable();
  }
}

async function inspectPi(cwd: string, redactor: Redactor): Promise<ResourceInventory['pi']> {
  const agentDir = resolve(cwd, getAgentDir());
  const { settings, projectTrusted } = settingsForInventory(cwd, agentDir);
  const [skills, mcp] = await Promise.all([piSkills(cwd, agentDir, settings, redactor),
    piMcp(cwd, agentDir, projectTrusted === true, redactor)]);
  if (projectTrusted === undefined) {
    if (skills.skills.state === 'ready') skills.skills.state = 'partial';
    if (mcp.state === 'ready') mcp.state = 'partial';
  }
  return { ...skills, mcp, projectTrusted };
}

async function listDevinCli(kind: 'skills' | 'mcp', cwd: string): Promise<unknown> {
  const { stdout } = await execute(devinCommand(), [kind, 'list', '--json', '--process-model', 'in-process'], {
    cwd, windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 2 * 1024 * 1024,
  });
  return JSON.parse(stdout.replace(/^\uFEFF/, '')) as unknown;
}

function devinSource(cwd: string, path: unknown): ResourceSource {
  if (typeof path !== 'string' || !isAbsolute(path)) return 'native';
  if (inside(cwd, path)) return 'project';
  return inside(homedir(), path) ? 'user' : 'native';
}

async function listDevin<T extends SkillResource | McpResource>(
  kind: 'skills' | 'mcp', cwd: string, list: DevinList, redactor: Redactor,
  row: (name: string, value: Record<string, unknown>) => T,
): Promise<ResourceList<T>> {
  try {
    const entries = await list(kind, cwd);
    if (!Array.isArray(entries)) return unavailable();
    const items = entries.flatMap(value => {
      if (!isRecord(value)) return [];
      const name = resourceName(value.name, redactor);
      return name ? [row(name, value)] : [];
    });
    return { items: items.sort(sort), state: items.length === entries.length ? 'ready' : 'partial' };
  } catch {
    return unavailable();
  }
}

export async function inspectResources(cwd: string, redactor: Redactor, nativeList = listDevinCli): Promise<ResourceInventory> {
  const [pi, skills, mcp] = await Promise.all([
    inspectPi(cwd, redactor).catch(() => ({ skills: unavailable<SkillResource>(), mcp: unavailable<McpResource>() })),
    listDevin<SkillResource>('skills', cwd, nativeList, redactor, (name, value) => {
      const source = value.provider === 'Builtin' ? 'builtin' : devinSource(cwd, value.base_dir);
      const item: SkillResource = { name, source };
      const triggers = Array.isArray(value.triggers) ? value.triggers : [];
      if (Array.isArray(value.errors) && value.errors.length) item.access = 'invalid';
      else if (triggers.includes('user') && !triggers.includes('model')) item.access = 'explicit';
      return item;
    }),
    listDevin<McpResource>('mcp', cwd, nativeList, redactor, (name, value) => {
      const item: McpResource = { name, source: devinSource(cwd, value.source), enabled: value.enabled !== false };
      if (value.transport === 'stdio' || value.transport === 'http' || value.transport === 'sse') item.transport = value.transport;
      return item;
    }),
  ]);
  return { pi, devin: { skills, mcp, masterMcp: { name: routerMcpName, source: 'builtin', transport: 'stdio', enabled: true } } };
}
