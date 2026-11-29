import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  ClientApp, ndJsonStream, PROTOCOL_VERSION, type ContentBlock, type McpServer, type SessionConfigOption,
  type NewSessionRequest, type NewSessionResponse, type PromptRequest, type PromptResponse,
} from '@agentclientprotocol/sdk';
import type { Model } from '../shared/types.js';
import { attachmentNote, type Agent, type RunAgent } from './agent.js';
import { bridgeTokenEnv, bridgeUrlEnv, routerMcpName } from './bridge.js';
import { devinPermissionModes, requestApprovalConfig } from './devin-permissions.js';
import { closed, launch, stop } from './process.js';
import { allowsFileWrite, errorText, hasWholeProjectScope, modelId } from './validation.js';

const mcp = fileURLToPath(new URL('./mcp.js', import.meta.url));
const deadline = (signal: AbortSignal) => ({ cancellationSignal: signal, stopWaitingOnCancel: true });
type ConnectionAgent = ReturnType<ClientApp['connect']>['agent'];

export function devinCommand() {
  if (process.env.MODELROUTE_WORKBENCH_DEVIN_BIN) return process.env.MODELROUTE_WORKBENCH_DEVIN_BIN;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const official = join(process.env.LOCALAPPDATA, 'devin', 'cli', 'bin', 'devin.exe');
    if (existsSync(official)) return official;
  }
  return 'devin';
}

function selectOption(options: SessionConfigOption[] | null | undefined, category: string) {
  return options?.find(option => option.type === 'select' && (option.category === category || option.id === category));
}

function values(option: SessionConfigOption | undefined) {
  return option?.type === 'select'
    ? option.options.flatMap(item => 'options' in item ? item.options : [item]) : [];
}

function modelsFrom(options?: SessionConfigOption[] | null): Model[] {
  const current = selectOption(options, 'model');
  return values(current).map(option => {
    const pair = /^fusion-(.+)-sidekick-(.+)$/.exec(option.value);
    const labels = /^Fusion \((.+) \+ (.+)\)$/.exec(option.name);
    return {
      id: modelId('devin', 'devin', option.value), kind: 'devin', provider: 'devin',
      modelId: option.value, label: option.name, roles: ['master', 'router', 'worker'], available: true,
      ...(pair ? { fusion: {
        leadId: pair[1], leadLabel: labels?.[1] ?? pair[1],
        sidekickId: pair[2], sidekickLabel: labels?.[2] ?? pair[2],
      } } : {}),
      ...(current?.type === 'select' && current.currentValue === option.value
        ? { thinkingLevels: thoughtLevels(options) } : {}),
    };
  });
}

function thoughtLevels(options?: SessionConfigOption[] | null) {
  return values(selectOption(options, 'thought_level')).map(option => option.value);
}

async function chooseModel(agent: ConnectionAgent, sessionId: string, model: Model,
  options: SessionConfigOption[] | null | undefined, signal: AbortSignal) {
  const config = selectOption(options, 'model');
  if (config?.type !== 'select' || config.currentValue === model.modelId) return options;
  if (!values(config).some(option => option.value === model.modelId)) {
    throw new Error('Devin 账号未返回选中的模型 ' + model.label + '。');
  }
  const updated = await agent.request('session/set_config_option', {
    sessionId, configId: config.id, value: model.modelId,
  }, deadline(signal));
  const active = selectOption(updated.configOptions, 'model');
  if (active?.type !== 'select' || active.currentValue !== model.modelId) {
    throw new Error('Devin 未启用选中的模型 ' + model.label + '。');
  }
  return updated.configOptions;
}

export class DevinAgent implements Agent {
  private loginProcess?: ReturnType<typeof launch>['child'];

  constructor(private readonly cwd: string) {}

  async status() {
    const { child } = launch(devinCommand(), ['auth', 'status'], { cwd: this.cwd });
    let output = '';
    let missing = false;
    child.once('error', () => { missing = true; });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output = (output + chunk).slice(-4000); });
    const timeout = setTimeout(() => child.kill(), 10000);
    await closed(child);
    clearTimeout(timeout);
    const signedIn = child.exitCode === 0 && !/not (logged|authenticated|signed)|no credentials|login required/i.test(output);
    return {
      available: !missing,
      signedIn,
      message: missing ? '请通过 Cognition 官方渠道安装 Devin CLI。'
        : signedIn ? 'Devin CLI 已登录。' : '请使用 Devin CLI 登录后同步可用模型。',
    };
  }

  async login(signal: AbortSignal) {
    if (this.loginProcess) throw new Error('Devin 登录已在进行。');
    const { child } = launch(devinCommand(), ['auth', 'login'], { cwd: this.cwd });
    this.loginProcess = child;
    child.stdout.resume();
    const abort = () => { child.kill(); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      await closed(child);
      signal.throwIfAborted();
      const status = await this.status();
      if (!status.signedIn) throw new Error('CLI 登录未完成。可在终端运行 devin auth login。');
    } finally {
      this.loginProcess = undefined;
      signal.removeEventListener('abort', abort);
    }
  }

  async list(): Promise<Model[]> {
    const status = await this.status();
    if (!status.signedIn) throw new Error(status.message);
    const models = await this.inspectSession((_agent, session) => modelsFrom(session.configOptions));
    if (!models.length) throw new Error('Devin ACP 未返回可选模型。请检查 CLI 版本和账号访问权限。');
    return models;
  }

  thinkingLevels(model: Model) {
    return this.inspectSession(async (agent, session, signal) => {
      const options = await chooseModel(agent, session.sessionId, model, session.configOptions, signal);
      return thoughtLevels(options);
    }, model.modelId);
  }

  private async inspectSession<T>(
    read: (agent: ConnectionAgent, session: NewSessionResponse, signal: AbortSignal) => T | Promise<T>,
    model?: string,
  ): Promise<T> {
    const signal = AbortSignal.timeout(15_000);
    const { child, connection } = this.connect(this.cwd, new ClientApp(), { model });
    const { agent } = connection;
    let sessionId: string | undefined;
    try {
      await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }, deadline(signal));
      const session = await agent.request('session/new', { cwd: this.cwd, mcpServers: [] }, deadline(signal));
      sessionId = session.sessionId;
      return await read(agent, session, signal);
    } finally {
      if (sessionId) await agent.request('session/close', { sessionId }, deadline(AbortSignal.timeout(1500))).catch(() => {});
      connection.close();
      await stop(child);
    }
  }

  async run(request: RunAgent) {
    const { signal, role, model, cwd, hooks } = request;
    signal.throwIfAborted();
    let sessionId = request.handle;
    let output = '';
    let receiving = false;
    const files = new Set<string>();
    const writes = new Map<string, string[]>();
    const permissions = devinPermissionModes[request.approvalMode];
    const readOnly = role === 'worker' && request.writes?.length === 0;
    const manual = role !== 'router' && !readOnly && request.approvalMode === 'ask';
    const app = new ClientApp()
      .onRequest('session/request_permission', async ({ params, signal: permissionSignal }) => {
        if (role === 'router') return { outcome: { outcome: 'cancelled' } };
        const { kind, locations, content } = params.toolCall;
        const paths = [...(locations?.map(item => item.path) ?? []),
          ...(content?.flatMap(item => item.type === 'diff' ? [item.path] : []) ?? [])];
        const metaRule = params.toolCall._meta?.['cognition.ai/permissionRule'];
        const rule = typeof metaRule === 'string' ? metaRule : '';
        const rulePath = /^Write\((.+)\)$/i.exec(rule)?.[1];
        const mutatesFile = Boolean(rulePath) || kind === 'edit' || kind === 'delete' || kind === 'move';
        const readAction = /^Read\(/i.test(rule) || ['read', 'search', 'think'].includes(kind ?? '');
        let restricted = false;
        if (role === 'worker') {
          if (mutatesFile && paths.length) restricted = paths.some(path => !allowsFileWrite(cwd, request.writes, path));
          else if (rulePath) {
            // Devin sometimes reports a permission rule for the directory instead of the file.
            const resolved = /^~[\\/]/.test(rulePath) ? join(homedir(), rulePath.slice(2)) : rulePath;
            restricted = readOnly || !allowsFileWrite(cwd, undefined, resolved);
          } else restricted = !readAction && !hasWholeProjectScope(request.writes);
        }
        if (restricted) {
          hooks.activity('warning', 'Devin 工具已拒绝', '该操作需要声明有效文件路径或独占项目。');
          const reject = params.options.find(option => option.kind === 'reject_once');
          return { outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' } };
        }
        const choices = manual ? params.options.filter(option => option.kind === 'allow_once' || option.kind === 'reject_once')
          : params.options;
        const optionId = await hooks.approve({
          type: 'choice', title: params.toolCall.title ?? (mutatesFile ? 'Devin 文件写入' : 'Devin 工具权限'),
          detail: paths.join('\n') || rule,
          options: choices.map(option => ({ value: option.optionId, label: option.name })),
        }, permissionSignal);
        return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
      })
      .onNotification('session/update', ({ params: { sessionId: id, update } }) => {
        if (!receiving || id !== sessionId) return;
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
          output += update.content.text;
          hooks.text(update.content.text);
        }
        if (update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') {
          hooks.thinking?.(update.content.text);
        }
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
          const paths = update.content?.flatMap(content => content.type === 'diff' ? [content.path] : []) ?? [];
          if (update.kind === 'edit' || update.kind === 'delete' || update.kind === 'move') {
            paths.push(...(update.locations?.map(location => location.path) ?? []));
          }
          if (paths.length) writes.set(update.toolCallId, [...(writes.get(update.toolCallId) ?? []), ...paths]);
          if (update.status === 'completed') writes.get(update.toolCallId)?.forEach(path => files.add(path));
          hooks.activity(update.status === 'failed' ? 'warning' : 'tool',
            update.title ?? 'Devin 工具', update.status ?? 'pending');
        }
      });
    const config = manual ? requestApprovalConfig(this.cwd) : undefined;
    const { child, connection, stderr } = this.connect(cwd, app, {
      model: model.modelId, router: role === 'router', permission: permissions.flag, configPath: config?.path,
    });
    const agent = connection.agent;
    const mcpServers: McpServer[] = request.bridge ? [{
      name: routerMcpName, command: process.execPath, args: [mcp],
      env: [
        { name: bridgeUrlEnv, value: request.bridge.url },
        { name: bridgeTokenEnv, value: request.bridge.token },
      ],
    }] : [];
    const setupSignal = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    let cancelTimer: NodeJS.Timeout | undefined;
    const cancel = () => {
      if (sessionId) void agent.notify('session/cancel', { sessionId }).catch(() => {});
      cancelTimer = setTimeout(() => connection.close(), 3500);
      cancelTimer.unref();
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const init = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} },
        deadline(setupSignal));
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error('Devin ACP 协议版本不兼容。');
      const params = { cwd, mcpServers };
      let options: SessionConfigOption[] | null | undefined;
      if (sessionId) {
        if (!init.agentCapabilities?.loadSession) throw new Error('Devin CLI 未提供 ACP 会话恢复。');
        const resumed = await agent.request('session/load', { ...params, sessionId }, deadline(setupSignal));
        options = resumed.configOptions;
      } else {
        const created = await agent.request<NewSessionResponse, NewSessionRequest>('session/new', params, deadline(setupSignal));
        sessionId = created.sessionId;
        options = created.configOptions;
      }
      if (role !== 'router') {
        const desired = readOnly ? 'ask' : permissions.session;
        const mode = selectOption(options, 'mode');
        if (mode?.type !== 'select' || mode.currentValue !== desired) {
          const updated = await agent.request('session/set_config_option', {
            sessionId, configId: mode?.id ?? 'mode', value: desired,
          }, deadline(setupSignal));
          options = updated.configOptions;
          const active = selectOption(options, 'mode');
          if (active?.type !== 'select' || active.currentValue !== desired) {
            throw new Error('Devin 未启用所选权限模式（' + desired + '）。');
          }
        }
      }
      options = await chooseModel(agent, sessionId, model, options, setupSignal);
      if (request.thinkingLevel !== undefined) {
        const thought = selectOption(options, 'thought_level');
        if (thought?.type !== 'select' || !values(thought).some(option => option.value === request.thinkingLevel)) {
          throw new Error('Devin 当前模型不支持此思考强度。');
        }
        if (thought.currentValue !== request.thinkingLevel) {
          const updated = await agent.request('session/set_config_option', {
            sessionId, configId: thought.id, value: request.thinkingLevel,
          }, deadline(setupSignal));
          const active = selectOption(updated.configOptions, 'thought_level');
          if (active?.type !== 'select' || active.currentValue !== request.thinkingLevel) {
            throw new Error('Devin 未启用选中的思考强度。');
          }
        }
      }
      if (role !== 'router') hooks.handle(sessionId);
      const prompt: ContentBlock[] = [{
        type: 'text', text: (request.system ? request.system + '\n\n' : '') + request.prompt
          + attachmentNote(request.attachments, role === 'worker'),
      }];
      if (init.agentCapabilities?.promptCapabilities?.image && role !== 'router') {
        for (const item of request.attachments) {
          if (['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(item.mimeType)) {
            prompt.push({ type: 'image', mimeType: item.mimeType, data: (await readFile(item.path)).toString('base64') });
          }
        }
      }
      signal.throwIfAborted();
      receiving = true;
      const reply = await agent.request<PromptResponse, PromptRequest>('session/prompt', { sessionId, prompt });
      signal.throwIfAborted();
      if (reply.stopReason === 'refusal' || reply.stopReason === 'cancelled') {
        throw new Error('Devin 停止执行：' + reply.stopReason);
      }
      if (!output.trim()) throw new Error('Devin 未返回文本，请检查登录、权限和模型状态。');
      return { text: output.trim(), files: [...files] };
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      const detail = stderr().trim().split('\n').at(-1)?.slice(0, 450);
      throw new Error(errorText(error) + (detail ? ' · ' + detail : ''));
    } finally {
      receiving = false;
      signal.removeEventListener('abort', cancel);
      if (cancelTimer) clearTimeout(cancelTimer);
      if (sessionId && !signal.aborted) {
        await agent.request('session/close', { sessionId }, deadline(AbortSignal.timeout(1500))).catch(() => {});
      }
      connection.close();
      try { await stop(child); } finally { config?.remove(); }
    }
  }

  private connect(cwd: string, app: ClientApp, options: {
    model?: string; router?: boolean; permission?: string; configPath?: string;
  } = {}) {
    const args = ['--permission-mode', options.permission ?? 'normal'];
    if (options.configPath) args.push('--config', options.configPath);
    args.push('acp', '--process-model', 'in-process');
    if (options.model) args.push('--model', options.model);
    if (options.router) args.push('--agent-type', 'summarizer');
    const { child, stderr } = launch(devinCommand(), args, {
      cwd, env: { ...process.env, DEVIN_REFUSAL_FALLBACK: undefined },
    });
    const connection = app.connect(ndJsonStream(
      Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    ));
    child.once('error', () => connection.close());
    return { child, connection, stderr };
  }
}
