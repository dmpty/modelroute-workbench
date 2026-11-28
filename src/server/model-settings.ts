import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAgentDir, ModelRuntime, readStoredCredential } from '@earendil-works/pi-coding-agent';
import type { AuthFlow, Model, ModelSettings, Routing } from '../shared/types.js';
import { thinkingLevels } from '../shared/model-options.js';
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
  private readonly devinThinking = new Map<string, Promise<string[]>>();
  private readonly inspections = [Promise.resolve(), Promise.resolve(), Promise.resolve()];
  private nextInspection = 0;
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
    if (!devin.signedIn) this.replaceDevin([]);
    else {
      try { this.replaceDevin(await this.devin.list()); }
      catch (error) { this.devinStatus = { ...devin, message: this.redactor.clean(errorText(error), 1000) }; }
    }
    this.hideNativeSecrets();
    this.changed();
  }

  async syncDevin() {
    this.devinStatus = await this.devin.status();
    if (!this.devinStatus.signedIn) {
      this.replaceDevin([]);
      this.changed();
      throw new InputError(this.devinStatus.message);
    }
    this.replaceDevin(await this.devin.list());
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
        thinkingLevels: model.reasoning ? thinkingLevels.filter(level => {
          const mapped = model.thinkingLevelMap?.[level];
          return mapped !== null && ((level !== 'xhigh' && level !== 'max') || mapped !== undefined);
        }) : undefined,
      };
    });
    const piError = runtime?.getError();
    return {
      models: [...this.devinModels, ...native, ...models].map(model => {
        const name = settings.fusionNames?.[model.id];
        return {
          ...model, label: name || model.label, fusionConfigured: model.fusion ? Boolean(name) : undefined,
          enabled: settings.modelVisibility?.[model.id] ?? (!model.fusion || Boolean(name)),
        };
      }),
      providers, scripts,
      piError: piError ? this.redactor.clean(piError, 1200) : undefined,
      devin: this.devinStatus ?? { available: false, signedIn: false, message: '正在检查 Devin CLI。' },
    };
  }

  routing(): Routing { return this.config.read().routing; }

  async thinkingOptions(id: string) {
    const model = this.devinModels.find(item => item.id === id);
    if (!model) throw new InputError('Devin 模型不存在。', 404);
    if (model.thinkingLevels !== undefined) return model.thinkingLevels;
    const pending = this.devinThinking.get(id);
    if (pending) return pending;
    const lane = this.nextInspection++ % this.inspections.length;
    const inspection = this.inspections[lane].then(async () => {
      try {
        const levels = await this.devin.thinkingLevels(model);
        if (this.devinThinking.get(id) === inspection) model.thinkingLevels = levels;
        return levels;
      } catch (error) {
        throw new InputError('无法读取 Devin 思考强度。' + this.redactor.clean(errorText(error), 260), 502);
      } finally {
        if (this.devinThinking.get(id) === inspection) this.devinThinking.delete(id);
      }
    });
    this.devinThinking.set(id, inspection);
    this.inspections[lane] = inspection.then(() => {}, () => {});
    return inspection;
  }

  private replaceDevin(models: Model[]) {
    this.devinModels = models;
    this.devinThinking.clear();
  }

  setModelEnabled(value: unknown) {
    const raw = object(value);
    const id = string(raw.id, '模型 ID', 600);
    const model = this.snapshot().models.find(item => item.id === id);
    if (!model || (model.fusion && !model.fusionConfigured)) throw new InputError('模型不存在。', 404);
    if (typeof raw.enabled !== 'boolean') throw new InputError('请选择模型的启用状态。');
    const enabled = raw.enabled;
    this.config.update(settings => { settings.modelVisibility = { ...settings.modelVisibility, [id]: enabled }; });
    this.changed();
  }

  saveFusion(value: unknown) {
    const raw = object(value);
    const id = string(raw.id, 'Fusion 模型 ID', 600);
    const model = this.devinModels.find(item => item.id === id && item.fusion);
    if (!model) throw new InputError('Devin ACP 未提供此 Fusion 组合。');
    const proposed = raw.name === undefined ? '' : string(raw.name, 'Fusion 显示名称', 160, true);
    const name = this.redactor.clean(proposed, 160) || model.label;
    this.config.update(settings => {
      settings.fusionNames = { ...settings.fusionNames, [id]: name };
      settings.modelVisibility = { ...settings.modelVisibility, [id]: true };
    });
    this.changed();
  }

  async setRouting(value: unknown) {
    const raw = object(value);
    const choice = (id: unknown, level: unknown) => ({
      modelId: string(id, '模型 ID', 600),
      ...(level === undefined || level === '' ? {} : { thinkingLevel: string(level, '思考强度', 80) }),
    });
    const master = choice(raw.masterId, raw.masterThinkingLevel);
    const router = choice(raw.routerId, raw.routerThinkingLevel);
    const worker = choice(raw.defaultWorkerId, raw.defaultWorkerThinkingLevel);
    const routing: Routing = {
      masterId: master.modelId, ...(master.thinkingLevel === undefined ? {} : { masterThinkingLevel: master.thinkingLevel }),
      routerId: router.modelId, ...(router.thinkingLevel === undefined ? {} : { routerThinkingLevel: router.thinkingLevel }),
      defaultWorkerId: worker.modelId, ...(worker.thinkingLevel === undefined ? {} : { defaultWorkerThinkingLevel: worker.thinkingLevel }),
      rules: list(raw.rules ?? [], '路由规则', 32).map(value => {
        const rule = object(value, '规则');
        return { description: string(rule.description, '规则描述', 3000), ...choice(rule.modelId, rule.thinkingLevel) };
      }),
    };
    const validate = (missing?: Set<string>, verified?: Map<string, string[]>) => {
      const models = new Map(this.snapshot().models.map(model => [model.id, model]));
      const previous = this.routing();
      const valid = (target: ReturnType<typeof choice>, role: 'master' | 'router' | 'worker', retained: boolean) => {
        if (retained) return;
        const model = models.get(target.modelId);
        if (!model?.available || model.enabled === false || !model.roles.includes(role)) {
          throw new InputError('请为 ' + role + ' 选择已启用且可用的模型。');
        }
        if (target.thinkingLevel === undefined) return;
        const levels = model.thinkingLevels ?? verified?.get(model.id);
        if (!levels && model.kind === 'devin' && missing) missing.add(model.id);
        else if (!levels?.includes(target.thinkingLevel)) throw new InputError('所选模型不支持此思考强度。');
      };
      valid(master, 'master', master.modelId === previous.masterId && master.thinkingLevel === previous.masterThinkingLevel);
      valid(router, 'router', router.modelId === previous.routerId && router.thinkingLevel === previous.routerThinkingLevel);
      valid(worker, 'worker', worker.modelId === previous.defaultWorkerId && worker.thinkingLevel === previous.defaultWorkerThinkingLevel);
      const oldRules = [...previous.rules];
      for (const rule of routing.rules) {
        const index = oldRules.findIndex(item => item.modelId === rule.modelId && item.thinkingLevel === rule.thinkingLevel);
        if (index !== -1) oldRules.splice(index, 1);
        valid(rule, 'worker', index !== -1);
      }
    };
    const missing = new Set<string>();
    validate(missing);
    if (missing.size) {
      const levels = await Promise.all([...missing].map(async id => [id, await this.thinkingOptions(id)] as const));
      validate(undefined, new Map(levels));
    }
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
