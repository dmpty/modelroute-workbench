import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { attachmentNote, type Agent, type RunAgent } from './agent.js';
import { bridgeTokenEnv, bridgeUrlEnv } from './bridge.js';
import { launch, PiRpc, stop } from './process.js';
import { errorText } from './validation.js';

const piCli = fileURLToPath(new URL('cli.js', import.meta.resolve('@earendil-works/pi-coding-agent/rpc-entry')));
const extension = fileURLToPath(new URL('./pi-extension.js', import.meta.url));
const pictures = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export class PiAgent implements Agent {
  constructor(private readonly sessionDir: string) {}

  async run(request: RunAgent) {
    const { role, model, hooks, signal, cwd } = request;
    signal.throwIfAborted();
    const id = request.handle ?? request.id;
    const args = ['--mode', 'rpc', '--provider', model.provider, '--model', model.modelId];
    if (role === 'router') args.push('--no-session', '--no-tools', '--no-extensions', '--no-mcp',
      '--no-skills', '--no-prompt-templates', '--no-context-files');
    else args.push('--session-dir', this.sessionDir, '--session-id', id, '--extension', extension);
    if (role === 'master') args.push('--no-extensions', '--no-mcp', '--tools', 'dispatch_tasks');
    if (role === 'worker' && model.toolCalling === false) args.push('--no-tools', '--no-mcp');
    if (request.system) args.push('--append-system-prompt', request.system);

    const images = model.image ? await Promise.all(
      request.attachments.filter(item => pictures.has(item.mimeType))
        .map(async item => ({ type: 'image', mimeType: item.mimeType, data: (await readFile(item.path)).toString('base64') })),
    ) : [];
    signal.throwIfAborted();
    const { child, stderr } = launch(process.execPath, [piCli, ...args], {
      cwd,
      env: {
        ...process.env,
        MODELROUTE_WORKBENCH_ROLE: role,
        MODELROUTE_WORKBENCH_APPROVAL_MODE: request.approvalMode,
        MODELROUTE_WORKBENCH_WRITE_SCOPE: JSON.stringify(request.writes ?? null),
        [bridgeUrlEnv]: request.bridge?.url,
        [bridgeTokenEnv]: request.bridge?.token,
      },
    });
    let rpc: PiRpc;
    let output = '';
    let endError = '';
    let settled!: () => void;
    let fail!: (error: Error) => void;
    const completed = new Promise<void>((resolve, reject) => { settled = resolve; fail = reject; });
    void completed.catch(() => {});
    const files = new Set<string>();
    const writeCalls = new Map<string, string>();
    const dialogs = new AbortController();
    const cancelSignal = AbortSignal.any([signal, dialogs.signal]);
    rpc = new PiRpc(child, stderr, event => {
      switch (event.type) {
        case 'message_update': {
          const delta = event.assistantMessageEvent;
          if (delta?.type === 'text_delta' && typeof delta.delta === 'string') {
            output += delta.delta;
            hooks.text(delta.delta);
          }
          if (delta?.type === 'thinking_delta' && typeof delta.delta === 'string') {
            hooks.thinking?.(delta.delta);
          }
          break;
        }
        case 'message_end':
          if (event.message?.role === 'assistant') {
            endError = event.message.stopReason === 'error' ? String(event.message.errorMessage || 'Pi 模型调用失败。') : '';
          }
          break;
        case 'tool_execution_start':
          if ((event.toolName === 'write' || event.toolName === 'edit') && typeof event.args?.path === 'string') {
            writeCalls.set(event.toolCallId, event.args.path);
          }
          hooks.activity('tool', String(event.toolName), '开始');
          break;
        case 'tool_execution_end': {
          const path = writeCalls.get(event.toolCallId);
          if (path && !event.isError) files.add(path);
          writeCalls.delete(event.toolCallId);
          hooks.activity(event.isError ? 'warning' : 'tool', String(event.toolName), event.isError ? '失败' : '完成');
          break;
        }
        case 'extension_ui_request':
          void this.dialog(rpc, request, event, cancelSignal).catch(error => {
            hooks.activity('warning', 'Pi 界面请求失败', errorText(error));
          });
          break;
        case 'agent_settled':
          settled();
          break;
      }
    }, fail);
    let forceStop: NodeJS.Timeout | undefined;
    const abort = () => {
      void rpc.call('abort', {}, 2500).catch(() => {});
      forceStop = setTimeout(() => { child.kill('SIGKILL'); }, 4000);
      forceStop.unref();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const state = await rpc.call('get_state');
      signal.throwIfAborted();
      if (state?.model?.id !== model.modelId || state.model.provider !== model.provider) {
        throw new Error('Pi 未选择指定模型 ' + model.label + '。检查提供商凭证及模型 ID。');
      }
      if (request.thinkingLevel !== undefined && state.thinkingLevel !== request.thinkingLevel) {
        await rpc.call('set_thinking_level', { level: request.thinkingLevel });
        if ((await rpc.call('get_state'))?.thinkingLevel !== request.thinkingLevel) {
          throw new Error('Pi 当前模型不支持此思考强度。');
        }
      }
      signal.throwIfAborted();
      if (role !== 'router') hooks.handle(id);
      const data = await rpc.call('prompt', {
        message: request.prompt + attachmentNote(request.attachments, role === 'worker'),
        ...(images.length ? { images } : {}),
      });
      if (data?.disposition !== 'handled') await completed;
      signal.throwIfAborted();
      if (endError) throw new Error(endError);
      return { text: output.trim(), files: [...files] };
    } finally {
      dialogs.abort();
      signal.removeEventListener('abort', abort);
      if (forceStop) clearTimeout(forceStop);
      await stop(child);
    }
  }

  private async dialog(rpc: PiRpc, request: RunAgent, event: Record<string, any>, signal: AbortSignal) {
    if (event.method === 'notify') {
      request.hooks.activity(event.notifyType === 'info' ? 'info' : 'warning', String(event.message));
      return;
    }
    if (!['confirm', 'select', 'input', 'editor'].includes(event.method)) return;
    const options = event.method === 'confirm'
      ? [{ value: 'allow', label: '批准' }, { value: 'deny', label: '拒绝' }]
      : event.method === 'select' && Array.isArray(event.options)
        ? event.options.map((value: string) => ({ value, label: value })) : undefined;
    const expiry = Number.isSafeInteger(event.timeout) && event.timeout > 0 && event.timeout < 2147483647
      ? AbortSignal.any([signal, AbortSignal.timeout(event.timeout)]) : signal;
    const value = await request.hooks.approve({
      title: String(event.title || 'Pi 请求'),
      detail: event.message ?? event.placeholder ?? event.prefill,
      type: options ? 'choice' : 'input', options,
    }, expiry);
    rpc.write({
      id: event.id, type: 'extension_ui_response',
      ...(value === undefined ? { cancelled: true }
        : event.method === 'confirm' ? { confirmed: value === 'allow' } : { value }),
    });
  }
}
