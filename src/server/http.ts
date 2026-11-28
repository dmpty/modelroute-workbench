import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, isAbsolute, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyReply } from 'fastify';
import { WebSocket, WebSocketServer } from 'ws';
import { attachmentLimit } from '../shared/types.js';
import { Workbench } from './workbench.js';
import { errorText, InputError, object, string } from './validation.js';

const webDir = fileURLToPath(new URL('../web/', import.meta.url));
const media: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.woff2': 'font/woff2',
};

function allowedHost(host: string | undefined, port?: number) {
  if (!host) return false;
  return port
    ? host === '127.0.0.1:' + port || host === 'localhost:' + port
    : /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host);
}

function serveResultFile(reply: FastifyReply, file: { path: string; name: string }, preview?: string) {
  const type = media[extname(file.path).toLowerCase()];
  const inline = preview === '1' && (type?.startsWith('image/') || type?.startsWith('video/'));
  const filename = encodeURIComponent(file.name.toWellFormed()).replace(/['()*]/g, item => '%' + item.charCodeAt(0).toString(16));
  reply.header('content-disposition', (inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + filename)
    .header('content-security-policy', "default-src 'none'; sandbox")
    .type(inline ? type : 'application/octet-stream');
  return reply.send(createReadStream(file.path));
}

async function directories(input?: string) {
  if (!input) {
    const base = process.platform === 'win32'
      ? Array.from({ length: 26 }, (_, index) => String.fromCharCode(65 + index) + ':\\').filter(drive => existsSync(drive))
      : ['/'];
    return { directory: '', parent: null, entries: [...new Set([process.cwd(), homedir(), ...base])] };
  }
  if (!isAbsolute(input)) throw new InputError('请输入目录的绝对路径。');
  try {
    const directory = realpathSync.native(input);
    const names = await readdir(directory, { withFileTypes: true });
    return {
      directory, parent: directory === parse(directory).root ? '' : dirname(directory),
      entries: names.filter(item => item.isDirectory() && item.name !== '.git')
        .map(item => join(directory, item.name)).sort((a, b) => a.localeCompare(b)),
    };
  } catch {
    throw new InputError('无法读取该目录。');
  }
}

export async function createServer(dataDir: string) {
  const app = Fastify({ bodyLimit: 1024 * 1024, requestTimeout: 0, logger: false });
  const ws = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const workbench = new Workbench(resolve(dataDir), sessionId => {
    const payload = JSON.stringify({ type: 'changed', sessionId });
    for (const socket of ws.clients) {
      if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 1024 * 1024) socket.send(payload);
    }
  });
  app.addHook('preClose', async () => {
    workbench.interrupt();
    for (const socket of ws.clients) socket.terminate();
    ws.close();
  });
  app.addHook('onClose', async () => workbench.close());
  app.server.on('upgrade', (request, socket, head) => {
    const host = request.headers.host;
    if (request.url !== '/events' || !allowedHost(host, request.socket.localPort)
      || request.headers.origin !== 'http://' + host) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    ws.handleUpgrade(request, socket, head, client => {
      client.on('error', () => client.terminate());
      ws.emit('connection', client, request);
    });
  });
  app.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host;
    const origin = request.headers.origin;
    if (!allowedHost(host, request.raw.socket.localPort) || (origin !== undefined && origin !== 'http://' + host)
      || request.headers['sec-fetch-site'] === 'cross-site') throw new InputError('仅允许来自此本地工作台的请求。', 403);
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer').header('x-frame-options', 'DENY');
  });
  app.setErrorHandler((error, _request, reply) => {
    const status = error instanceof InputError ? error.status : Number((error as { statusCode?: number })?.statusCode);
    const code = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
    return reply.code(code).send({ error: workbench.redactor.clean(errorText(error), 1600) });
  });

  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body));
  app.get('/api/state', () => ({
    projects: workbench.store.projects(), sessions: workbench.store.sessions(), routing: workbench.catalog.routing(),
  }));
  app.get('/api/trash', () => workbench.store.trash());
  app.get<{ Querystring: { path?: string } }>('/api/directories', request => directories(request.query.path));
  app.post('/api/projects', (request, reply) => reply.code(201).send(workbench.addProject(request.body)));
  app.delete<{ Params: { id: string } }>('/api/projects/:id', (request, reply) => {
    workbench.setProjectTrashed(request.params.id, true);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>('/api/projects/:id/restore', (request, reply) => {
    workbench.setProjectTrashed(request.params.id, false);
    return reply.code(204).send();
  });
  app.get<{ Params: { id: string } }>('/api/projects/:id/resources', request => workbench.resources(request.params.id));
  app.post('/api/sessions', (request, reply) => reply.code(201).send(workbench.addSession(request.body)));
  app.get<{ Params: { id: string } }>('/api/sessions/:id', request => workbench.detail(request.params.id));
  app.delete<{ Params: { id: string } }>('/api/sessions/:id', (request, reply) => {
    workbench.setSessionTrashed(request.params.id, true);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>('/api/sessions/:id/restore', (request, reply) => {
    workbench.setSessionTrashed(request.params.id, false);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string } }>('/api/sessions/:id/messages', (request, reply) =>
    reply.code(202).send(workbench.send(request.params.id, request.body)));
  app.post<{ Params: { id: string } }>('/api/sessions/:id/cancel', (request, reply) => {
    workbench.cancelTurn(request.params.id);
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string; approval: string } }>('/api/sessions/:id/approvals/:approval', (request, reply) => {
    const { id, approval } = request.params;
    const value = object(request.body).value;
    workbench.approvals.answer(id, approval, value === undefined || value === null ? undefined : string(value, '审批回答', 12000, true));
    return reply.code(204).send();
  });
  app.post<{ Params: { id: string }; Querystring: { name: string; mime: string } }>(
    '/api/sessions/:id/attachments', { bodyLimit: attachmentLimit }, async (request, reply) => {
      if (!Buffer.isBuffer(request.body)) throw new InputError('请上传二进制附件。');
      const { name, mime } = request.query;
      return reply.code(201).send(await workbench.attach(request.params.id,
        string(name, '文件名', 512), string(mime ?? 'application/octet-stream', 'MIME', 120), request.body));
    },
  );
  app.post<{ Params: { id: string } }>('/api/tasks/:id/cancel', (request, reply) => {
    workbench.cancelTask(request.params.id);
    return reply.code(204).send();
  });
  app.get<{ Params: { id: string }; Querystring: { path: string; preview?: string } }>(
    '/api/sessions/:id/files', (request, reply) => {
      const { path, preview } = request.query;
      return serveResultFile(reply, workbench.resultFile(request.params.id, string(path, '任务文件路径', 4096)), preview);
    },
  );
  app.get<{ Params: { id: string; index: string }; Querystring: { preview?: string } }>(
    '/api/tasks/:id/artifacts/:index', (request, reply) => {
      const { id, index } = request.params;
      if (!/^\d+$/.test(index)) throw new InputError('素材序号无效。');
      const artifact = workbench.artifact(id, Number(index));
      return serveResultFile(reply, artifact, request.query.preview);
    },
  );

  app.get('/api/models', () => workbench.catalog.snapshot());
  app.get<{ Querystring: { id: string } }>('/api/models/thinking', async request => ({
    levels: await workbench.catalog.thinkingOptions(string(request.query.id, '模型 ID', 600)),
  }));
  app.put('/api/models/visibility', (request, reply) => {
    workbench.catalog.setModelEnabled(request.body);
    return reply.code(204).send();
  });
  app.put('/api/models/devin/fusion', (request, reply) => {
    workbench.catalog.saveFusion(request.body);
    return reply.code(204).send();
  });
  app.post('/api/models/refresh', async () => { await workbench.catalog.refresh(); return workbench.catalog.snapshot(); });
  app.post('/api/models/devin/sync', async () => {
    await workbench.catalog.syncDevin();
    return workbench.catalog.snapshot();
  });
  app.put('/api/models/pi/key', async (request, reply) => {
    const input = object(request.body);
    await workbench.catalog.saveApiKey(string(input.provider, '提供商'), string(input.key, 'API Key', 8000, true));
    return reply.code(204).send();
  });
  app.put('/api/models/pi/provider', async (request, reply) => {
    await workbench.catalog.saveProvider(request.body);
    return reply.code(204).send();
  });
  app.post('/api/models/scripts', (request, reply) => {
    const data = object(request.body);
    if (data.trusted !== true) throw new InputError('需要确认信任本地扩展。');
    workbench.scripts.register(string(data.directory, '脚本扩展目录', 4096));
    return reply.code(204).send();
  });
  app.put<{ Params: { id: string } }>('/api/models/scripts/:id', (request, reply) => {
    const data = object(request.body);
    if (typeof data.enabled === 'boolean') workbench.scripts.enable(request.params.id, data.enabled);
    else workbench.scripts.configure(request.params.id, data);
    return reply.code(204).send();
  });
  app.put('/api/routing', request => workbench.catalog.setRouting(request.body));
  app.post('/api/auth', (request, reply) =>
    reply.code(202).send(workbench.catalog.startLogin(string(object(request.body).provider, '提供商'))));
  app.get<{ Params: { id: string } }>('/api/auth/:id', request => workbench.catalog.flow(request.params.id));
  app.post<{ Params: { id: string } }>('/api/auth/:id/answer', (request, reply) => {
    workbench.catalog.answer(request.params.id, string(object(request.body).value, '登录输入', 12000));
    return reply.code(204).send();
  });
  app.delete<{ Params: { id: string } }>('/api/auth/:id', (request, reply) => {
    workbench.catalog.cancel(request.params.id);
    return reply.code(204).send();
  });
  app.post('/internal/dispatch', request => workbench.dispatch(request.headers.authorization, request.body));

  app.get('/', (_request, reply) => {
    const index = join(webDir, 'index.html');
    if (!existsSync(index)) throw new InputError('请先构建网页资源（npm run build）。', 503);
    reply.header('content-security-policy', "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; "
      + "img-src 'self' https: data:; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; object-src 'none'; "
      + "base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    return reply.type(media['.html']).send(createReadStream(index));
  });
  app.get<{ Params: { file: string } }>('/assets/:file', (request, reply) => {
    const { file } = request.params;
    if (!/^[a-z0-9_.-]+\.(?:js|css|png|woff2)$/i.test(file)) throw new InputError('资源不存在。', 404);
    const path = join(webDir, 'assets', file);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new InputError('资源不存在。', 404);
    return reply.type(media[extname(path)] ?? 'application/octet-stream').send(createReadStream(path));
  });
  await workbench.catalog.refresh();
  workbench.store.recover();
  app.server.on('listening', () => {
    const address = app.server.address();
    if (address && typeof address === 'object') workbench.setAddress(address.port);
  });
  return app;
}
