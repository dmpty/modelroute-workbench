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
import { Redactor } from '../dist/server/config.js';
import { createServer } from '../dist/server/http.js';
import { PiAgent } from '../dist/server/pi-agent.js';
import { Workbench } from '../dist/server/workbench.js';

const piModel = 'pi:fixture:test-model';
const scriptModel = 'script:fixture-asset:asset';
const scriptSecret = 'fixture-secret-not-for-web';
const projectMarker = 'FixtureProjectInstructions';

test('redacts complete stream credentials even when another credential starts at the tail', () => {
  const redactor = new Redactor();
  redactor.add(scriptSecret);
  redactor.add('b-another-fixture-credential');
  assert.equal(redactor.stream('Result ' + scriptSecret.slice(0, -1)), 'Result ');
  assert.equal(redactor.stream('Result ' + scriptSecret), 'Result [已隐藏]');
  assert.equal(redactor.stream('Result ' + scriptSecret + '-an'), 'Result [已隐藏]');
});

async function until(get, description, timeout = 35000) {
  const expires = Date.now() + timeout;
  do {
    const value = await get();
    if (value) return value;
    await wait(100);
  } while (Date.now() < expires);
  throw new Error('Timed out waiting for ' + description);
}

test('Master and Worker keep counting activity after the recent history fills', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'modelroute-workbench-activity-test-')));
  const previousConfig = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, 'pi');
  const workbench = new Workbench(join(root, 'data'), () => {});
  t.after(async () => {
    await workbench.close();
    if (previousConfig === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousConfig;
    await rm(root, { recursive: true, force: true });
  });
  await workbench.catalog.saveProvider({
    provider: 'fixture', modelId: 'test-model', name: 'Activity Fixture',
    baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'activity-fixture-key',
  });
  await workbench.catalog.setRouting({ masterId: piModel, routerId: piModel, defaultWorkerId: piModel });
  workbench.setAddress(1);
  const project = workbench.addProject({ directory: root });
  const session = workbench.addSession({ projectId: project.id });
  const readDetail = () => workbench.detail(session.id);
  let running;
  t.mock.method(PiAgent.prototype, 'run', async ({ role, hooks, bridge }) => {
    if (role === 'router') return { text: piModel, files: [] };
    if (role === 'master') {
      hooks.thinking('Plan the fixture.');
      for (let i = 1; i <= 105; i++) hooks.activity('tool', 'Master ' + i);
      await workbench.dispatch('Bearer ' + bridge.token, {
        tasks: [{ key: 'fixture', prompt: 'Report activity', writes: [] }],
      });
    } else {
      for (let i = 1; i <= 112; i++) hooks.activity('tool', 'Worker ' + i);
      running = await until(() => {
        const detail = readDetail();
        return detail.messages.at(-1).process?.activity.at(-1)?.title === 'Master 105' ? detail : undefined;
      }, 'streaming activity', 5000);
    }
    return { text: 'Finished', files: [] };
  });

  workbench.send(session.id, { text: 'Report long activity' });
  const done = await until(() => {
    const detail = readDetail();
    return detail.session.status === 'idle' ? detail : undefined;
  }, 'finished turn', 5000);
  assert.equal(running?.session.status, 'running');
  assert.equal(running.tasks[0].state, 'running');
  assert.equal(done.tasks[0].state, 'succeeded');
  for (const detail of [running, done]) {
    const master = detail.messages.at(-1).process;
    const worker = detail.tasks[0];
    assert.deepEqual([master.activityCount ?? master.activity.length, worker.activityCount ?? worker.activity.length], [105, 112]);
    assert.deepEqual(master.activity.map(event => event.title), Array.from({ length: 100 }, (_, i) => 'Master ' + (i + 6)));
    assert.deepEqual(worker.activity.map(event => event.title), Array.from({ length: 100 }, (_, i) => 'Worker ' + (i + 13)));
  }
});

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
  const base = await realpath(await mkdtemp(join(tmpdir(), 'modelroute-workbench-test-')));
  const projectPath = join(base, 'project');
  const configPath = join(base, 'pi-config');
  const scriptPath = join(base, 'fixture-script');
  await Promise.all([projectPath, configPath, scriptPath].map(path => mkdir(path)));
  await writeFile(join(projectPath, 'AGENTS.md'), 'Follow ' + projectMarker + ' for this project.');
  process.env.PI_CODING_AGENT_DIR = configPath;
  process.env.MODELROUTE_WORKBENCH_DEVIN_BIN = join(base, 'no-devin.exe');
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
      const context = JSON.stringify(data.messages);
      if (prompt.includes('You are a task classifier')) {
        assert.ok(!context.includes(projectMarker), 'Router uses its isolated directory');
        assert.equal(data.reasoning_effort, 'low');
        routerCalls++;
        return sendCompletion(reply, { content: prompt.includes('Produce an artifact') ? scriptModel : 'invalid-model' });
      }
      assert.ok(context.includes(projectMarker), 'Pi received the project AGENTS.md');
      const tools = (data.tools ?? []).map(tool => tool.function.name);
      if (tools.includes('dispatch_tasks')) {
        assert.equal(data.reasoning_effort, 'high');
        masterCalls++;
        if (prompt.includes('workbench first turn')) {
          return call(reply, 'dispatch_tasks', { tasks: [
            { key: 'write', title: 'Write alpha', prompt: 'Write alpha to the test file', writes: ['alpha.txt'] },
            { key: 'asset', title: 'Make asset', prompt: 'Produce an artifact', writes: [] },
          ] });
        }
        if (prompt.includes('workbench recovery turn')) {
          return sendCompletion(reply, { content: context.includes('workbench first turn') && context.includes('two tasks returned')
            ? 'native context restored' : 'native context missing' });
        }
        if (prompt.includes('workbench full permission')) {
          return call(reply, 'dispatch_tasks', { tasks: [
            { key: 'full', prompt: 'Write with full permission', writes: ['full.txt'] },
          ] });
        }
        if (prompt.includes('full file written')) return sendCompletion(reply, { content: 'full permission task returned' });
        return sendCompletion(reply, {
          reasoning_content: 'The dispatcher has returned. ' + scriptSecret,
          content: prompt.includes('fixture asset saved') && prompt.includes('worker file written')
            ? 'two tasks returned' : 'worker result missing',
        });
      }
      assert.equal(data.reasoning_effort, 'medium');
      if (prompt.includes('Write alpha') && tools.includes('write')) {
        writes++;
        return call(reply, 'write', { path: 'alpha.txt', content: 'worker result\n' });
      }
      if (prompt.includes('Write with full permission') && tools.includes('write')) {
        return call(reply, 'write', { path: 'full.txt', content: 'full worker result\n' });
      }
      if (context.includes('Write with full permission')) {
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
      if (!ctx.prompt.includes('${projectMarker}') || ctx.taskPrompt !== 'Produce an artifact') throw new Error('Project instructions missing');
      ctx.progress('secret ' + ctx.getCredential('FIXTURE_KEY'), 25);
      const path = '.modelroute-workbench-artifacts/' + ctx.taskId + '/asset.txt';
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
    apiKey: '$FIXTURE_PI_API_KEY', maxTokens: 1024, contextWindow: 16000, reasoning: true,
  });
  await api('/models/scripts', 'POST', { directory: scriptPath, trusted: true });
  await api('/models/scripts/fixture-asset', 'PUT', { credential: 'FIXTURE_KEY', value: scriptSecret });
  const catalog = await api('/models');
  assert.equal(catalog.models.find(model => model.id === piModel)?.available, true);
  assert.equal(catalog.models.find(model => model.id === scriptModel)?.available, true);
  await api('/routing', 'PUT', {
    masterId: piModel, routerId: piModel, defaultWorkerId: piModel,
    masterThinkingLevel: 'high', routerThinkingLevel: 'low', defaultWorkerThinkingLevel: 'medium',
    rules: [{ description: 'Create artifacts', modelId: scriptModel }],
  });
  await api('/models/visibility', 'PUT', { id: scriptModel, enabled: false });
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
  assert.equal(done.messages.at(-1).process.thinking, 'The dispatcher has returned. [已隐藏]');
  assert.ok(done.messages.at(-1).process.activity.some(event => event.title === 'dispatch_tasks'));
  assert.equal(done.tasks[0].thinkingLevel, 'medium');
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
  assert.ok(restored.messages[1].process.activity.some(event => event.title === 'dispatch_tasks'));
  assert.equal(restored.messages.at(-1).process, undefined);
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

  const otherUrl = '/sessions/' + other.id;
  await api(otherUrl + '/messages', 'POST', { text: 'workbench first turn' });
  await until(async () => (await api(otherUrl)).approvals[0], 'approval before project deletion');
  const projectUrl = '/projects/' + project.id;
  await api(projectUrl, 'DELETE');
  await api(projectUrl + '/restore', 'POST');
  const cancelled = await until(async () => {
    const detail = await api(otherUrl);
    return detail.session.status === 'idle' ? detail : undefined;
  }, 'cancelled turn after restoring the project');
  assert.equal(cancelled.messages.at(-1).status, 'cancelled');
  assert.deepEqual(cancelled.approvals, []);
});
