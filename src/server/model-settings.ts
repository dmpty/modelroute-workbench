import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAgentDir, ModelRuntime, readStoredCredential } from '@earendil-works/pi-coding-agent';
import type { AuthFlow, Model, ModelSettings, Routing } from '../shared/types.js';
import { type Config, type Redactor, readJson, writeJson } from './config.js';
import type { DevinAgent } from './devin-agent.js';
import type { Scripts } from './scripts.js';
import { errorText, InputError, list, modelId, object, slug, string } from './validation.js';

const customApis = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'];
const environmentReference = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/;

function nativeKeyValue(key: string): string {
  if (environmentReference.test(key)) return key;
  const literal = key.replaceAll('$', () => '$$');
  return literal.startsWith('!') ? '$' + literal : literal;
}

type ProviderFile = Record<string, unknown> & { providers?: Record<string, Record<string, unknown>> };
type Flow = {
  value: AuthFlow;
  controller: AbortController;
  answer?: (value: string) => void;
  done?: Promise<void>;
};

export class ModelCatalog {
  private devinModels: Model[] = [];
  private devinStatus?: ModelSettings['devin'];
  private pi?: ModelRuntime;
  private readonly flows = new Map<string, Flow>();
  private readonly modelsPath = join(getAgentDir(), 'models.json');
  private readonly authPath = join(getAgentDir(), 'auth.json');

  constructor(
    private readonly config: Config,
    private readonly scripts: Scripts,
    private readonly devin: DevinAgent,
    private readonly redactor: Redactor,
    private readonly changed: () => void,
  ) {}

  async refresh() {
    const [runtime, devin] = await Promise.all([
      ModelRuntime.create({ modelsPath: this.modelsPath, authPath: this.authPath, allowModelNetwork: false }),
      this.devin.status(),
    ]);
    this.pi = runtime;
    this.devinStatus = devin;
    if (!devin.signedIn) this.devinModels = [];
    else {
      try { this.devinModels = await this.devin.list(); }
      catch (error) { this.devinStatus = { ...devin, message: this.redactor.clean(errorText(error), 1000) }; }
    }
    this.hideNativeSecrets();
    this.changed();
  }

  async syncDevin() {
    this.devinStatus = await this.devin.status();
    if (!this.devinStatus.signedIn) {
      this.devinModels = [];
      this.changed();
      throw new InputError(this.devinStatus.message);
    }
    this.devinModels = await this.devin.list();
    this.changed();
  }

  snapshot(): ModelSettings {
    const { models, scripts } = this.scripts.catalog();
    const runtime = this.pi;
    const custom = this.rawProviders().providers ?? {};
    const providers = (runtime?.getProviders() ?? []).map(provider => ({
      id: provider.id,
      label: provider.name ?? provider.id,
      configured: runtime?.getProviderAuthStatus(provider.id).configured ?? false,
      oauth: Boolean(provider.auth?.oauth),
      custom: Object.hasOwn(custom, provider.id),
    })).sort((a, b) => Number(b.configured) - Number(a.configured) || a.label.localeCompare(b.label));
    const available = new Set(runtime?.getAvailableSnapshot().map(model => modelId('pi', model.provider, model.id)));
    const settings = this.config.read();
    const native: Model[] = (runtime?.getModels() ?? []).map(model => {
      const id = modelId('pi', model.provider, model.id);
      return {
        id, modelId: model.id, kind: 'pi', provider: model.provider, label: model.name,
        roles: settings.textOnlyPiModels?.includes(id) ? ['router', 'worker'] : ['master', 'router', 'worker'],
        available: available.has(id), image: model.input.includes('image'), toolCalling: !settings.textOnlyPiModels?.includes(id),
      };
    });
    const piError = runtime?.getError();
    return {
      models: [...this.devinModels, ...native, ...models], providers, scripts,
      piError: piError ? this.redactor.clean(piError, 1200) : undefined,
      devin: this.devinStatus ?? { available: false, signedIn: false, message: '正在检查 Devin CLI。' },
    };
  }

  routing(): Routing { return this.config.read().routing; }

  setRouting(value: unknown) {
    const raw = object(value);
    const models = this.snapshot().models;
    const valid = (value: unknown, role: 'master' | 'router' | 'worker') => {
      const id = string(value, '模型 ID', 600);
      if (!models.some(model => model.id === id && model.available && model.roles.includes(role))) {
        throw new InputError('选中的 ' + role + ' 模型不可用。');
      }
      return id;
    };
    const routing: Routing = {
      masterId: valid(raw.masterId, 'master'), routerId: valid(raw.routerId, 'router'),
      defaultWorkerId: valid(raw.defaultWorkerId, 'worker'),
      rules: list(raw.rules ?? [], '路由规则', 32).map(value => {
        const rule = object(value, '规则');
        return { description: string(rule.description, '规则描述', 3000), modelId: valid(rule.modelId, 'worker') };
      }),
    };
    this.config.update(settings => { settings.routing = routing; });
    this.changed();
    return routing;
  }

  async saveApiKey(providerId: string, secret: string) {
    const provider = this.pi?.getProvider(providerId);
    if (!this.pi || !provider) throw new InputError('Pi 提供商不存在。', 404);
    this.redactor.add(secret);
    if (secret && provider.auth?.apiKey?.login) {
      await this.pi.login(providerId, 'api_key', { prompt: async () => secret, notify() {} });
    } else if (!secret) {
      await this.pi.logout(providerId);
      this.updateProviderKey(providerId, '');
    } else {
      this.updateProviderKey(providerId, secret);
    }
    await this.reloadPi();
  }

  async saveProvider(value: unknown) {
    const raw = object(value, '提供商');
    const providerId = slug(raw.provider, '提供商 ID');
    const id = string(raw.modelId, '模型 ID', 200);
    const name = string(raw.name, '模型名称', 160);
    const api = string(raw.api, 'API 兼容类型');
    if (!customApis.includes(api)) throw new InputError('无效的 API 兼容类型。');
    let baseUrl: URL;
    try { baseUrl = new URL(string(raw.baseUrl, 'API Base URL', 1000)); }
    catch { throw new InputError('请输入有效的 API Base URL。'); }
    if (!['https:', 'http:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
      throw new InputError('API Base URL 需要 HTTP 或 HTTPS，且不能包含凭证、查询参数或片段。');
    }
    const interval = (value: unknown, fallback: number) => {
      if (value === undefined || value === '') return fallback;
      const number = Number(value);
      if (!Number.isSafeInteger(number) || number < 1 || number > 10000000) throw new InputError('Token 上限无效。');
      return number;
    };
    const contextWindow = interval(raw.contextWindow, 32768);
    const maxTokens = interval(raw.maxTokens, 4096);
    if (maxTokens > contextWindow) throw new InputError('输出长度必须小于或等于上下文窗口。');
    const secret = raw.apiKey === undefined ? undefined : string(raw.apiKey, 'API Key 或环境变量', 8000, true);
    const existing = readJson<ProviderFile>(this.modelsPath, {});
    const providers = existing.providers ?? {};
    const old = Object.hasOwn(providers, providerId) ? providers[providerId] : {};
    const all = Array.isArray(old.models) ? old.models : [];
    const oldModel = all.find(model => model?.id === id);
    const models = all.filter(model => model?.id !== id);
    const compat = raw.arkCompat === true
      ? { ...(old.compat as object), supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: false }
      : old.compat;
    models.push({
      ...oldModel, id, name, api, input: raw.image === true ? ['text', 'image'] : ['text'],
      reasoning: raw.reasoning === true, contextWindow, maxTokens,
      cost: oldModel?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    if (secret) this.redactor.add(secret);
    writeJson(this.modelsPath, { ...existing, providers: {
      ...providers,
      [providerId]: {
        ...old, baseUrl: baseUrl.href.replace(/\/+$/, ''), api, compat,
        apiKey: secret ? nativeKeyValue(secret) : old.apiKey, models,
      },
    } });
    this.config.update(settings => {
      const key = modelId('pi', providerId, id);
      const existing = (settings.textOnlyPiModels ?? []).filter(item => item !== key);
      settings.textOnlyPiModels = raw.toolCalling === false ? [...existing, key] : existing;
    });
    await this.reloadPi();
  }

  startLogin(providerId: string): AuthFlow {
    if (providerId !== 'devin' && !this.pi?.getProvider(providerId)?.auth?.oauth) {
      throw new InputError('此提供商没有 Pi 原生 OAuth 登录。');
    }
    if ([...this.flows.values()].some(flow => flow.value.status === 'pending')) {
      throw new InputError('已有登录正在进行。', 409);
    }
    this.flows.clear();
    const value: AuthFlow = { id: randomUUID(), status: 'pending', message: '正在启动登录…' };
    const flow: Flow = { value, controller: new AbortController() };
    this.flows.set(value.id, flow);
    flow.done = this.login(flow, providerId);
    return value;
  }

  flow(id: string): AuthFlow {
    const flow = this.flows.get(id);
    if (!flow) throw new InputError('登录请求已结束。', 404);
    return flow.value;
  }

  answer(id: string, value: string) {
    const flow = this.flows.get(id);
    if (!flow?.answer) throw new InputError('当前没有待回答的登录提示。', 409);
    if (flow.value.input?.options && !flow.value.input.options.some(option => option.id === value)) {
      throw new InputError('登录选项无效。');
    }
    this.redactor.add(value);
    flow.answer(value);
  }

  cancel(id: string) { this.flows.get(id)?.controller.abort(); }

  async close() {
    const active = [...this.flows.values()];
    active.forEach(flow => flow.controller.abort());
    await Promise.allSettled(active.map(flow => flow.done));
    await this.pi?.settleCredentialWrites();
  }

  private async login(flow: Flow, providerId: string) {
    const signal = AbortSignal.any([flow.controller.signal, AbortSignal.timeout(5 * 60 * 1000)]);
    const value = flow.value;
    const update = (changes: Partial<AuthFlow>) => {
      Object.assign(value, changes);
      this.changed();
    };
    try {
      if (providerId === 'devin') {
        update({ message: '在 Devin 官方浏览器页面完成登录。' });
        await this.devin.login(signal);
        await this.syncDevin();
      } else {
        const runtime = this.pi!;
        await runtime.login(providerId, 'oauth', {
          signal,
          notify: event => {
            if (event.type === 'auth_url') update({ message: event.instructions ?? '在提供商页面授权。', url: event.url });
            else if (event.type === 'device_code') update({ message: '请在提供商页面输入设备码。', url: event.verificationUri, code: event.userCode });
            else update({ message: this.redactor.clean(event.message, 1200) });
          },
          prompt: prompt => new Promise<string>((resolve, reject) => {
            const inputSignal = prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal;
            const finish = () => {
              inputSignal.removeEventListener('abort', cancel);
              flow.answer = undefined;
              update({ input: undefined });
            };
            const cancel = () => { finish(); reject(inputSignal.reason); };
            flow.answer = answer => { finish(); resolve(answer); };
            update({ input: {
              message: this.redactor.clean(prompt.message, 1200),
              options: prompt.type === 'select' ? prompt.options.map(({ id, label }) => ({ id, label })) : undefined,
            } });
            if (inputSignal.aborted) cancel();
            else inputSignal.addEventListener('abort', cancel, { once: true });
          }),
        });
        await this.reloadPi();
      }
      update({ status: 'succeeded', message: '登录完成。', url: undefined, code: undefined, input: undefined });
    } catch (error) {
      update({
        status: signal.aborted ? 'cancelled' : 'failed',
        message: signal.aborted ? '登录已取消或超时。' : this.redactor.clean(errorText(error), 1200),
        url: undefined, code: undefined, input: undefined,
      });
    }
  }

  private rawProviders(): ProviderFile {
    try { return readJson<ProviderFile>(this.modelsPath, {}); } catch { return {}; }
  }

  private updateProviderKey(providerId: string, secret: string) {
    const file = readJson<ProviderFile>(this.modelsPath, {});
    const providers = file.providers ?? {};
    const provider = Object.hasOwn(providers, providerId) ? { ...providers[providerId] } : {};
    if (secret) provider.apiKey = nativeKeyValue(secret);
    else if (Object.hasOwn(provider, 'apiKey')) delete provider.apiKey;
    else return;
    writeJson(this.modelsPath, { ...file, providers: { ...providers, [providerId]: provider } });
  }

  private async reloadPi() {
    this.pi = await ModelRuntime.create({ modelsPath: this.modelsPath, authPath: this.authPath, allowModelNetwork: false });
    this.hideNativeSecrets();
    this.changed();
  }

  private hideNativeSecrets() {
    for (const provider of this.pi?.getProviders() ?? []) {
      const auth = readStoredCredential(provider.id, this.authPath);
      if (auth?.type === 'api_key') this.redactor.add(auth.key);
      if (auth?.type === 'oauth') {
        this.redactor.add(auth.access);
        this.redactor.add(auth.refresh);
      }
    }
    for (const provider of Object.values(this.rawProviders().providers ?? {})) {
      const key = provider.apiKey;
      this.redactor.add(key);
      if (typeof key === 'string') {
        const reference = key.match(environmentReference);
        if (reference) this.redactor.add(process.env[reference[1] ?? reference[2]]);
      }
    }
  }
}
