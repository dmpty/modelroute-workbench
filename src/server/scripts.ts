import { fork } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApprovalMode, Model, ScriptInfo, TaskResult } from '../shared/types.js';
import { type Config, type Redactor, readJson } from './config.js';
import { exited } from './process.js';
import type { StoredAttachment } from './store.js';
import { InputError, list, modelId, object, projectPath, slug, string } from './validation.js';

interface ScriptModel {
  id: string;
  label: string;
  description: string;
  modelEnv?: string;
  remoteModel?: string;
  defaults: Record<string, unknown>;
}

interface ScriptManifest {
  id: string;
  name: string;
  entry: string;
  credentials: { name: string; label: string; env?: string; required: boolean }[];
  models: ScriptModel[];
}

interface Extension {
  directory: string;
  manifest: ScriptManifest;
  enabled: boolean;
  builtIn: boolean;
}

export interface ScriptRequest {
  taskId: string;
  approvalMode: ApprovalMode;
  modelId: string;
  remoteModel?: string;
  prompt: string;
  projectDir: string;
  attachments: StoredAttachment[];
  parameters: Record<string, unknown>;
}

const builtInDir = fileURLToPath(new URL('../../extensions/ark/', import.meta.url));
const scriptHost = fileURLToPath(new URL('./script-host.js', import.meta.url));

export class Scripts {
  constructor(private readonly config: Config, private readonly redactor: Redactor) {}

  register(path: string) {
    if (!isAbsolute(path)) throw new InputError('请输入脚本扩展目录的绝对路径。');
    const directory = realpathSync.native(path);
    const manifest = this.manifest(directory);
    const current = this.extensions();
    if (current.some(ext => ext.manifest.id === manifest.id && (ext.directory !== directory || ext.builtIn))) {
      throw new InputError('已有同 ID 的脚本扩展。');
    }
    this.config.update(settings => {
      const saved = settings.scripts.find(extension => extension.directory === directory);
      if (saved) saved.enabled = true;
      else settings.scripts.push({ directory, enabled: true });
    });
  }

  enable(id: string, enabled: boolean) {
    const ext = this.extensions().find(ext => ext.manifest.id === id);
    if (!ext) throw new InputError('脚本扩展不存在。', 404);
    this.config.update(settings => {
      const saved = settings.scripts.find(item => item.directory === ext.directory);
      if (saved) saved.enabled = enabled;
      else settings.scripts.push({ directory: ext.directory, enabled });
    });
  }

  configure(id: string, value: unknown) {
    const ext = this.extensions().find(ext => ext.manifest.id === id);
    if (!ext) throw new InputError('脚本扩展不存在。', 404);
    const config = object(value);
    if (config.credential !== undefined) {
      const key = slug(config.credential, '凭证名称');
      const secret = string(config.value, '凭证', 8000, true);
      if (!ext.manifest.credentials.some(credential => credential.name === key)) throw new InputError('扩展未声明该凭证。');
      this.config.setScriptCredential(id, key, secret);
      this.redactor.add(secret);
      return;
    }
    const model = ext.manifest.models.find(model => model.id === config.model);
    if (!model) throw new InputError('扩展未声明该模型。');
    const remote = string(config.remoteModel, '远端模型 ID', 256, true);
    const key = modelId('script', id, model.id);
    this.config.update(settings => {
      if (remote) settings.remoteModels[key] = remote;
      else delete settings.remoteModels[key];
    });
  }

  catalog(): { scripts: ScriptInfo[]; models: Model[] } {
    const scripts: ScriptInfo[] = [];
    const models: Model[] = [];
    for (const extension of this.extensions()) {
      const { manifest, directory, builtIn, enabled } = extension;
      const credentials = this.credentials(manifest);
      const available = enabled && manifest.credentials.every(key => !key.required || Boolean(credentials[key.name]));
      const entries = manifest.models.map(model => {
        const remoteModel = this.remoteModel(manifest.id, model);
        return {
          id: model.id, label: model.label, description: model.description,
          remoteModel: remoteModel === undefined ? undefined : this.redactor.clean(remoteModel),
          configurable: Boolean(model.modelEnv || model.remoteModel || remoteModel),
        };
      });
      scripts.push({
        id: manifest.id, name: manifest.name, directory, enabled, builtIn, models: entries,
        credentials: manifest.credentials.map(key => ({ name: key.name, label: key.label, configured: Boolean(credentials[key.name]) })),
      });
      for (const entry of entries) {
        models.push({
          id: modelId('script', manifest.id, entry.id), kind: 'script', provider: manifest.id,
          modelId: entry.id, label: entry.label, roles: ['worker'],
          available: available && (!entry.configurable || Boolean(entry.remoteModel)),
        });
      }
    }
    return { scripts, models };
  }

  async run(
    model: Model, input: Omit<ScriptRequest, 'modelId' | 'remoteModel'>, signal: AbortSignal,
    progress: (message: string, percent?: number) => void,
  ): Promise<TaskResult> {
    signal.throwIfAborted();
    const extension = this.extensions().find(ext => ext.enabled && ext.manifest.id === model.provider);
    const entry = extension?.manifest.models.find(candidate => candidate.id === model.modelId);
    if (!extension || !entry) throw new Error('找不到已启用的脚本模型。');
    const credentials = this.credentials(extension.manifest);
    for (const credential of extension.manifest.credentials) {
      if (credential.required && !credentials[credential.name]) throw new Error('缺少凭证 ' + credential.label + '。');
    }
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|home|userprofile|temp|tmp|tmpdir|appdata|localappdata|https?_proxy|no_proxy|node_extra_ca_certs)$/i.test(key),
    ));
    const child = fork(scriptHost, [], {
      cwd: input.projectDir, env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    const exit = exited(child);
    let force: NodeJS.Timeout | undefined;
    const abort = () => {
      if (child.connected) child.send({ type: 'cancel' }, () => {});
      force = setTimeout(() => child.kill('SIGKILL'), 4000);
      force.unref();
    };
    const data: ScriptRequest = {
      ...input, modelId: model.modelId, remoteModel: this.remoteModel(extension.manifest.id, entry),
      parameters: { ...entry.defaults, ...input.parameters },
    };
    try {
      const raw = await new Promise<unknown>((resolve, reject) => {
        child.once('error', reject);
        void exit.then(() => reject(new Error('脚本退出且没有返回结果。')));
        child.on('message', event => {
          if (!event || typeof event !== 'object') return;
          const message = event as Record<string, unknown>;
          if (message.type === 'progress' && typeof message.message === 'string') {
            const percent = typeof message.percent === 'number' ? Math.min(100, Math.max(0, message.percent)) : undefined;
            progress(message.message, percent);
          }
          if (message.type === 'result') resolve(message.result);
        });
        child.send({ type: 'run', entry: extension.manifest.entry, data, credentials }, error => {
          if (error) reject(error);
        });
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
      const result = object(raw, '脚本结果');
      if (result.status !== 'succeeded' && result.status !== 'failed' && result.status !== 'cancelled') {
        throw new Error('脚本返回了无效状态。');
      }
      return {
        status: result.status,
        summary: typeof result.summary === 'string' ? result.summary : '脚本执行结束。',
        files: Array.isArray(result.files) ? result.files.filter(path => typeof path === 'string') : [],
        artifacts: Array.isArray(result.artifacts) ? result.artifacts.filter(item => typeof item?.path === 'string') : [],
        error: typeof result.error === 'string' ? result.error : undefined,
      };
    } finally {
      signal.removeEventListener('abort', abort);
      if (force) clearTimeout(force);
      const cleanup = setTimeout(() => child.kill('SIGKILL'), 800);
      cleanup.unref();
      try { await exit; } finally { clearTimeout(cleanup); }
    }
  }

  private remoteModel(extensionId: string, model: ScriptModel) {
    return this.config.read().remoteModels[modelId('script', extensionId, model.id)]
      || (model.modelEnv ? process.env[model.modelEnv] : undefined) || model.remoteModel;
  }

  private credentials(manifest: ScriptManifest) {
    const all = this.config.credentials();
    const stored = Object.hasOwn(all, manifest.id) ? all[manifest.id] : {};
    return Object.fromEntries(manifest.credentials.map(key => {
      const value = (Object.hasOwn(stored, key.name) ? stored[key.name] : undefined)
        || (key.env ? process.env[key.env] : undefined);
      this.redactor.add(value);
      return [key.name, value];
    }));
  }

  private extensions(): Extension[] {
    const settings = this.config.read();
    const base = realpathSync.native(builtInDir);
    const paths = [{ directory: base, enabled: settings.scripts.find(item => item.directory === base)?.enabled ?? true },
      ...settings.scripts.filter(item => item.directory !== base)];
    return paths.flatMap(item => {
      try {
        return [{ ...item, builtIn: item.directory === base, manifest: this.manifest(item.directory) }];
      } catch (error) {
        if (item.directory === base) throw error;
        return [];
      }
    });
  }

  private manifest(directory: string): ScriptManifest {
    const path = projectPath(directory, 'manifest.json');
    const raw = object(readJson(path, null), 'manifest.json');
    const entry = projectPath(directory, string(raw.entry, '脚本入口'));
    if (!['.js', '.mjs', '.cjs'].includes(extname(entry)) || !statSync(entry).isFile()) {
      throw new InputError('脚本入口必须是 Node.js 文件。');
    }
    const credentials = list(raw.credentials ?? [], '凭证声明', 20).map(item => {
      const key = object(item, '凭证');
      return {
        name: slug(key.name, '凭证 ID'), label: string(key.label, '凭证标签'),
        env: key.env === undefined ? undefined : slug(key.env, '环境变量名'),
        required: key.required !== false,
      };
    });
    const models = list(raw.models, '模型列表', 30).map(item => {
      const model = object(item, '模型');
      return {
        id: slug(model.id, '模型 ID'), label: string(model.label, '模型名称'), description: string(model.description, '用途'),
        modelEnv: model.modelEnv === undefined ? undefined : slug(model.modelEnv, '模型环境变量'),
        remoteModel: model.remoteModel === undefined ? undefined : string(model.remoteModel, '远端模型 ID'),
        defaults: model.defaults === undefined ? {} : object(model.defaults, '默认参数'),
      };
    });
    if (!models.length || new Set(models.map(model => model.id)).size !== models.length
      || new Set(credentials.map(key => key.name)).size !== credentials.length) throw new InputError('脚本模型或凭证 ID 无效或重复。');
    return {
      id: slug(raw.id, '扩展 ID'), name: string(raw.name, '扩展名称'), entry, credentials, models,
    };
  }
}
