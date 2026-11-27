import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Readable } from 'node:stream';

export function launch(command: string, args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) {
  const child = spawn(command, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (line: string) => { stderr = (stderr + line).slice(-16000); });
  return { child, stderr: () => stderr };
}

export function closed(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => child.once('close', () => resolve()));
}

export function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const done = () => {
      child.removeListener('exit', done);
      child.removeListener('error', done);
      resolve();
    };
    child.once('exit', done);
    child.once('error', done);
  });
}

export async function stop(child: ChildProcess, grace = 1400) {
  const exit = closed(child);
  if (child.stdin?.writable) child.stdin.end();
  const timeout = setTimeout(() => { child.kill('SIGKILL'); }, grace);
  timeout.unref();
  try { await exit; } finally { clearTimeout(timeout); }
}

export function jsonLines(stream: Readable, receive: (item: Record<string, any>) => void) {
  let buffer = '';
  stream.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    let separator: number;
    while ((separator = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, separator).trim();
      buffer = buffer.slice(separator + 1);
      if (!line) continue;
      let value: unknown;
      try { value = JSON.parse(line); } catch { continue; }
      if (value && typeof value === 'object' && !Array.isArray(value)) receive(value as Record<string, any>);
    }
    if (buffer.length > 32 * 1024 * 1024) stream.destroy(new Error('JSONL record exceeds limit'));
  });
}

export class PiRpc {
  private nextId = 0;
  private failure?: Error;
  private readonly pending = new Map<string, { resolve: (data: any) => void; reject: (error: Error) => void }>();

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    stderr: () => string,
    onEvent: (event: Record<string, any>) => void,
    onFailure: (error: Error) => void,
  ) {
    child.once('error', error => this.fail(error, onFailure));
    child.once('exit', code => this.fail(new Error('Pi 进程已退出 (' + code + ')。 ' + stderr()), onFailure));
    child.stdout.on('error', error => this.fail(error, onFailure));
    child.stdin.on('error', error => this.fail(error, onFailure));
    jsonLines(child.stdout, event => {
      if (event.type !== 'response') {
        onEvent(event);
        return;
      }
      const request = this.pending.get(event.id);
      if (!request) return;
      this.pending.delete(event.id);
      if (event.success) request.resolve(event.data);
      else request.reject(new Error(String(event.error ?? 'Pi RPC 请求失败。')));
    });
  }

  async call(type: string, data: Record<string, unknown> = {}, timeout = 30000): Promise<any> {
    if (this.failure) throw this.failure;
    const id = 'request-' + ++this.nextId;
    const deadline = setTimeout(() => {
      this.pending.get(id)?.reject(new Error('Pi RPC 等待超时：' + type));
      this.pending.delete(id);
    }, timeout);
    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.write({ id, type, ...data });
      });
    } finally {
      clearTimeout(deadline);
      this.pending.delete(id);
    }
  }

  write(record: object) {
    if (this.child.stdin.writable) this.child.stdin.write(JSON.stringify(record) + '\n');
  }

  private fail(error: Error, notify: (error: Error) => void) {
    if (this.failure) return;
    this.failure = error;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    notify(error);
  }
}
