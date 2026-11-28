import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { ScriptRequest } from './scripts.js';
import { errorText, projectPath } from './validation.js';

const controller = new AbortController();
const instructionsName = 'AGENTS.md';
const instructionsLimit = 64 * 1024;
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
    const { projectDir, prompt: taskPrompt } = message.data;
    controller.signal.throwIfAborted();
    const projectInstructions = module.loadProjectInstructions === false
      ? undefined : await readProjectInstructions(projectDir, controller.signal);
    controller.signal.throwIfAborted();
    result = await module.default({
      ...message.data,
      prompt: projectInstructions === undefined
        ? taskPrompt : taskPrompt + '\n\n## Project instructions (AGENTS.md)\n\n' + projectInstructions,
      taskPrompt,
      projectInstructions,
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

async function readProjectInstructions(projectDir: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const names = await readdir(projectDir);
    const name = names.includes(instructionsName) ? instructionsName
      : names.filter(name => name.toLowerCase() === instructionsName.toLowerCase()).sort()[0];
    if (!name) return undefined;

    const path = projectPath(projectDir, name);
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const file = await open(path, flags);
    try {
      if (!(await file.stat()).isFile()) throw new Error('必须是普通文件。');
      // The stream end is inclusive, so one extra byte detects a file growing past the limit.
      const stream = file.createReadStream({
        start: 0, end: instructionsLimit, autoClose: false, signal,
      });
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (bytes.length > instructionsLimit) throw new Error('超过 64 KiB。');
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new Error('必须使用 UTF-8 编码。');
      }
      return text.trim() ? text : undefined;
    } finally {
      await file.close();
    }
  } catch (error) {
    throw new Error('无法读取项目 AGENTS.md。' + errorText(error));
  }
}
