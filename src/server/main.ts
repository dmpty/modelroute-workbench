#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Redactor } from './config.js';
import { createServer } from './http.js';
import { errorText } from './validation.js';

const port = Number(process.env.MODELROUTE_WORKBENCH_PORT ?? '4317');
const data = resolve(process.env.MODELROUTE_WORKBENCH_DATA_DIR ?? join(homedir(), '.modelroute-workbench'));

function lock(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'server.lock');
  const identity = process.pid + ' ' + randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      try { writeFileSync(fd, identity); } finally { closeSync(fd); }
      return () => {
        try { if (readFileSync(path, 'utf8') === identity) unlinkSync(path); } catch {}
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const old = readFileSync(path, 'utf8');
      const pid = Number(old.split(' ')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) break;
      try { process.kill(pid, 0); break; }
      catch (failure) {
        if ((failure as NodeJS.ErrnoException).code !== 'ESRCH') break;
      }
      if (readFileSync(path, 'utf8') === old) unlinkSync(path);
    }
  }
  throw new Error('此数据目录正在使用。');
}

try {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MODELROUTE_WORKBENCH_PORT 必须是有效端口。');
  const release = lock(data);
  process.once('exit', release);
  const app = await createServer(data);
  const url = await app.listen({ port, host: '127.0.0.1' });
  console.log('ModelRoute Workbench · ' + url);
  const stop = async () => {
    await app.close();
    release();
  };
  process.once('SIGINT', () => { void stop(); });
  process.once('SIGTERM', () => { void stop(); });
} catch (error) {
  console.error('工作台启动失败。' + new Redactor().clean(errorText(error), 1500));
  process.exitCode = 1;
}
