import { pathToFileURL } from 'node:url';
import type { ScriptRequest } from './scripts.js';
import { errorText } from './validation.js';

const controller = new AbortController();
let started = false;

interface ScriptMessage {
  type: 'run' | 'cancel';
  entry: string;
  data: ScriptRequest;
  credentials: Record<string, string | undefined>;
}

process.on('message', (message: ScriptMessage) => {
  if (message.type === 'cancel') {
    controller.abort();
    return;
  }
  if (message.type !== 'run' || started) return;
  started = true;
  void run(message);
});

process.on('disconnect', () => {
  controller.abort();
  process.exit(0);
});

async function run(message: ScriptMessage) {
  let result: unknown;
  try {
    const module = await import(pathToFileURL(message.entry).href);
    if (typeof module.default !== 'function') throw new Error('扩展必须默认导出执行函数。');
    result = await module.default({
      ...message.data,
      signal: controller.signal,
      getCredential(key: string) {
        return Object.hasOwn(message.credentials, key) ? message.credentials[key] : undefined;
      },
      progress(text: string, percent?: number) {
        if (process.connected) process.send?.({ type: 'progress', message: String(text), percent });
      },
    });
  } catch (error) {
    result = {
      status: controller.signal.aborted ? 'cancelled' : 'failed',
      summary: controller.signal.aborted ? '脚本已取消。' : '脚本执行失败。',
      error: errorText(error), files: [], artifacts: [],
    };
  }
  if (process.connected) process.send?.({ type: 'result', result }, () => { process.disconnect?.(); });
}
