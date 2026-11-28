import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as httpServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { createServer } from '../dist/server/http.js';

const piModel = 'pi:fixture:test-model';
const scriptModel = 'script:fixture-asset:asset';
const scriptSecret = 'fixture-secret-not-for-web';

async function until(get, description, timeout = 35000) {
  const expires = Date.now() + timeout;
  do {
    const value = await get();
    if (value) return value;
    await wait(100);
  } while (Date.now() < expires);
  throw new Error('Timed out waiting for ' + description);
}

function sendCompletion(reply, delta, finish = 'stop') {
  reply.writeHead(200, { 'content-type': 'text/event-stream' });
  const data = (delta, reason) => ({
    id: 'fixture-completion', object: 'chat.completion.chunk', created: 1, model: 'test-model',
    choices: [{ index: 0, delta, finish_reason: reason }],
  });
  reply.write('data: ' + JSON.stringify(data({ role: 'assistant', ...delta }, null)) + '\n\n');
  reply.write('data: ' + JSON.stringify(data({}, finish)) + '\n\n');
  reply.end('data: [DONE]\n\n');
}

const call = (reply, name, args) => sendCompletion(reply, {
  tool_calls: [{ index: 0, id: 'call-fixture', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
}, 'tool_calls');

test('Pi RPC dispatches each task, resolves an approval, serves artifacts and restores the Master', { timeout: 95000 }, async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pi-devin-workbench-test-')));
  const projectPath = join(base, 'project');
  const configPath = join(base, 'pi-config');
  const scriptPath = join(base, 'fixture-script');
  await Promise.all([projectPath, configPath, scriptPath].map(path => mkdir(path)));
  process.env.PI_CODING_AGENT_DIR = configPath;
  process.env.PI_DEVIN_DEVIN_BIN = join(base, 'no-devin.exe');
  process.env.FIXTURE_PI_API_KEY = 'fixture-provider-key';
  let app;
  let ws;
  let masterCalls = 0;
  let routerCalls = 0;
  let writes = 0;
  const fixture = httpServer(async (req, reply) => {
    try {
      const parts = [];
      for await (const body of req) parts.push(body);
      const data = JSON.parse(Buffer.concat(parts).toString());
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer fixture-provider-key');
      const prompt = JSON.stringify(data.messages.at(-1));
      if (prompt.includes('You are a task classifier')) {
        routerCalls++;
        return sendCompletion(reply, { content: prompt.includes('Produce an artifact') ? scriptModel : 'invalid-model' });
      }
      const tools = (data.tools ?? []).map(tool => tool.function.name);
      if (tools.includes('dispatch_tasks')) {
        masterCalls++;
        if (prompt.includes('workbench first turn')) {
          return call(reply, 'dispatch_tasks', { tasks: [
            { key: 'write', title: 'Write alpha', prompt: 'Write alpha to the test file', writes: ['alpha.txt'] },
            { key: 'asset', title: 'Make asset', prompt: 'Produce an artifact', writes: [] },
          ] });
        }
        if (prompt.includes('workbench recovery turn')) {
          const context = JSON.stringify(data.messages);
          return sendCompletion(reply, { content: context.includes('workbench first turn') && context.includes('two tasks returned')
            ? 'native context restored' : 'native context missing' });
        }
        if (prompt.includes('workbench full permission')) {
          return call(reply, 'dispatch_tasks', { tasks: [
            { key: 'full', prompt: 'Write with full permission', writes: ['full.txt'] },
          ] });
        }
        if (prompt.includes('full file written')) return sendCompletion(reply, { content: 'full permission task returned' });
        return sendCompletion(reply, { content: prompt.includes('fixture asset saved') && prompt.includes('worker file written')
          ? 'two tasks returned' : 'worker result missing' });
      }
      if (prompt.includes('Write alpha') && tools.includes('write')) {
        writes++;
        return call(reply, 'write', { path: 'alpha.txt', content: 'worker result\n' });
      }
      if (prompt.includes('Write with full permission') && tools.includes('write')) {
        return call(reply, 'write', { path: 'full.txt', content: 'full worker result\n' });
      }
      if (JSON.stringify(data.messages).includes('Write with full permission')) {
        return sendCompletion(reply, { content: 'full file written' });
      }
      return sendCompletion(reply, { content: 'worker file written' });
    } catch (error) {
      reply.writeHead(500);
      reply.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(async () => {
    ws?.terminate();
    await app?.close();
    await new Promise(resolve => fixture.close(resolve));
    await rm(base, { recursive: true, force: true });
  });
  const fixtureBase = 'http://127.0.0.1:' + fixture.address().port + '/v1';
  await writeFile(join(scriptPath, 'manifest.json'), JSON.stringify({
    id: 'fixture-asset', name: 'Fixture asset', entry: 'worker.mjs',
    models: [{ id: 'asset', label: 'Fixture asset', description: 'Make an artifact' }],
    credentials: [{ name: 'FIXTURE_KEY', label: 'Fixture key' }],
  }));
  await writeFile(join(scriptPath, 'worker.mjs'), `
    import { mkdir, writeFile } from 'node:fs/promises';
    import { dirname, join } from 'node:path';
    export default async function run(ctx) {
      if (ctx.getCredential('FIXTURE_KEY') !== '${scriptSecret}') throw new Error('Missing fixture credential');
      ctx.progress('secret ' + ctx.getCredential('FIXTURE_KEY'), 25);
      const path = '.pi-devin-artifacts/' + ctx.taskId + '/asset.txt';
      const local = join(ctx.projectDir, path);
      await mkdir(dirname(local), { recursive: true });
      await writeFile(local, 'fixture asset');
      const image = path.replace('asset.txt', 'sample image.png');
      await writeFile(join(ctx.projectDir, image), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ', 'base64'));
      return { status: 'succeeded', summary: 'fixture asset saved', artifacts: [{path}, {path: image}] };
    }
  `);

  let origin;
  async function listen() {
    app = await createServer(join(base, 'data'));
    origin = await app.listen({ host: '127.0.0.1', port: 0 });
  }
  async function api(path, method = 'GET', body) {
    const result = await fetch(origin + '/api' + path, {
      method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const text = await result.text();
    assert.ok(result.ok, method + ' ' + path + ' ' + text);
    assert.ok(!text.includes(scriptSecret), 'secret leaked into response');
    return text ? JSON.parse(text) : undefined;
  }
  await listen();
  ws = new WebSocket(origin.replace('http:', 'ws:') + '/events', { origin });
  await once(ws, 'open');
  const announcements = [];
  ws.on('message', message => announcements.push(JSON.parse(message.toString())));
  const unsafe = await fetch(origin + '/api/state', { headers: { origin: 'https://unrelated.example' } });
  assert.equal(unsafe.status, 403);
  await unsafe.body.cancel();
  const unauthorized = await fetch(origin + '/internal/dispatch', { method: 'POST' });
  assert.equal(unauthorized.status, 403);
  await unauthorized.body.cancel();
  await api('/models/pi/provider', 'PUT', {
    provider: 'fixture', modelId: 'test-model', name: 'Fixture Pi', baseUrl: fixtureBase, api: 'openai-completions',
    apiKey: '$FIXTURE_PI_API_KEY', maxTokens: 1024, contextWindow: 16000,
  });
  await api('/models/scripts', 'POST', { directory: scriptPath, trusted: true });
  await api('/models/scripts/fixture-asset', 'PUT', { credential: 'FIXTURE_KEY', value: scriptSecret });
  const catalog = await api('/models');
  assert.equal(catalog.models.find(model => model.id === piModel)?.available, true);
  assert.equal(catalog.models.find(model => model.id === scriptModel)?.available, true);
  await api('/routing', 'PUT', {
    masterId: piModel, routerId: piModel, defaultWorkerId: piModel,
    rules: [{ description: 'Create artifacts', modelId: scriptModel }],
  });
  const project = await api('/projects', 'POST', { directory: projectPath });
  const session = await api('/sessions', 'POST', { projectId: project.id });
  const url = '/sessions/' + session.id;
  await api(url + '/messages', 'POST', { text: 'workbench first turn' });
  const waiting = await until(async () => {
    const detail = await api(url);
    assert.notEqual(detail.messages.at(-1).status, 'failed', detail.messages.at(-1).text);
    return detail.approvals[0];
  }, 'Pi write approval');
  assert.match(waiting.title, /write/);
  const busy = await fetch(origin + '/api' + url + '/messages', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'busy' }),
  });
  assert.equal(busy.status, 409);
  await busy.body.cancel();
  await api(url + '/approvals/' + waiting.id, 'POST', { value: waiting.options.find(option => option.label === '批准').value });
  const done = await until(async () => {
    const detail = await api(url);
    return detail.session.status === 'idle' ? detail : undefined;
  }, 'Master result');
  assert.equal(done.messages.at(-1).text, 'two tasks returned');
  assert.deepEqual(done.tasks.map(task => task.state), ['succeeded', 'succeeded']);
  assert.equal(done.tasks[0].result.files[0], 'alpha.txt');
  assert.ok(done.tasks[0].activity.some(event => event.title === '已使用默认执行模型'));
  assert.equal(await readFile(join(projectPath, 'alpha.txt'), 'utf8'), 'worker result\n');
  const asset = await fetch(origin + '/api/tasks/' + done.tasks[1].id + '/artifacts/0');
  assert.equal(await asset.text(), 'fixture asset');
  const image = done.tasks[1].result.artifacts.find(item => item.kind === 'image');
  const preview = (path, session = url) => fetch(origin + '/api' + session + '/files?' + new URLSearchParams({ path, preview: '1' }));
  for (const path of [image.path, join(projectPath, image.path), pathToFileURL(join(projectPath, image.path)).href]) {
    const response = await preview(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    await response.body.cancel();
  }
  await writeFile(join(projectPath, 'unreported.png'), 'not a task attachment');
  assert.equal((await preview('unreported.png')).status, 404);
  const other = await api('/sessions', 'POST', { projectId: project.id });
  assert.equal((await preview(image.path, '/sessions/' + other.id)).status, 404);
  assert.ok(announcements.some(event => event.type === 'changed' && event.sessionId === session.id));
  assert.equal(routerCalls, 2);
  assert.equal(writes, 1);

  ws.terminate();
  await app.close();
  app = undefined;
  await listen();
  await api(url + '/messages', 'POST', { text: 'workbench recovery turn' });
  const restored = await until(async () => {
    const detail = await api(url);
    return detail.session.status === 'idle' ? detail : undefined;
  }, 'restored Master');
  assert.equal(restored.messages.at(-1).text, 'native context restored');
  assert.ok(masterCalls >= 3);
  const invalidMode = await fetch(origin + '/api' + url + '/messages', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'invalid mode', approvalMode: 'administrator' }),
  });
  assert.equal(invalidMode.status, 400);
  await invalidMode.body.cancel();
  await api(url + '/messages', 'POST', { text: 'workbench full permission', approvalMode: 'full' });
  const full = await until(async () => {
    const detail = await api(url);
    assert.deepEqual(detail.approvals, [], 'full permission should reach the Pi Worker');
    return detail.session.status === 'idle' ? detail : undefined;
  }, 'full permission Worker');
  assert.equal(full.session.approvalMode, 'full');
  assert.equal(full.messages.at(-1).text, 'full permission task returned');
  assert.equal(await readFile(join(projectPath, 'full.txt'), 'utf8'), 'full worker result\n');
});
