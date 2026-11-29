import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import runArk from '../extensions/ark/worker.mjs';

test('MCP stdio lists the dispatch tool and forwards a correlated tool call', { timeout: 15000 }, async t => {
  let received;
  const fixture = createServer(async (request, response) => {
    const parts = [];
    for await (const part of request) parts.push(part);
    received = { path: request.url, authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(parts).toString()) };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ tasks: [{ key: 'a', status: 'succeeded', summary: 'fixture result' }] }));
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/server/mcp.js', import.meta.url))], {
    env: {
      ...process.env,
      MODELROUTE_WORKBENCH_BRIDGE_URL: 'http://127.0.0.1:' + fixture.address().port + '/internal/dispatch',
      MODELROUTE_WORKBENCH_BRIDGE_TOKEN: 'fixture-capability',
    },
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = once(child, 'exit');
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await exited;
    await new Promise(resolve => fixture.close(resolve));
  });
  async function rpc(id, method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const message = JSON.parse((await lines.next()).value);
    assert.equal(message.id, id);
    assert.equal(message.jsonrpc, '2.0');
    assert.ok(!message.error, JSON.stringify(message));
    return message.result;
  }
  const init = await rpc(1, 'initialize', { protocolVersion: '2025-11-25' });
  assert.equal(init.protocolVersion, '2025-11-25');
  assert.equal(init.serverInfo.name, 'modelroute-workbench-router');
  const catalog = await rpc(2, 'tools/list');
  assert.equal(catalog.tools[0].name, 'dispatch_tasks');
  assert.ok(catalog.tools[0].inputSchema.properties.tasks);
  const args = { tasks: [{ key: 'a', prompt: 'Return fixture output' }] };
  const called = await rpc(3, 'tools/call', { name: 'dispatch_tasks', arguments: args });
  assert.equal(called.structuredContent.tasks[0].summary, 'fixture result');
  assert.deepEqual(received, { path: '/internal/dispatch', authorization: 'Bearer fixture-capability', body: args });
});

test('Seedance polls task status and saves returned video without sending the auth header to the media host', { timeout: 12000 }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'modelroute-workbench-ark-test-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = Buffer.from('video fixture bytes');
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    seen.push({ url, method: options.method, headers: options.headers, body: options.body });
    if (options.method === 'POST') return Response.json({ id: 'fixture-video' });
    if (options.method === 'GET') return Response.json({
      status: 'succeeded', content: { video_url: 'https://assets.example.test/generation.mp4' },
    });
    return new Response(fixture, { headers: { 'content-type': 'video/mp4' } });
  });
  const progress = [];
  const result = await runArk({
    taskId: 'fixture-task', modelId: 'seedance', remoteModel: 'fixture-model', prompt: 'A short video',
    projectDir: directory, attachments: [], parameters: { duration: 4 }, getCredential: () => 'fixture-key',
    signal: AbortSignal.timeout(10000),
    progress: (_message, percent) => progress.push(percent),
  });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(progress, [5, 90, 100]);
  assert.match(result.artifacts[0].path, /^\.modelroute-workbench-artifacts\/fixture-task\//);
  assert.deepEqual(await readFile(join(directory, result.artifacts[0].path)), fixture);
  assert.equal(seen[0].headers.authorization, 'Bearer fixture-key');
  assert.deepEqual(JSON.parse(seen[0].body).content, [{ type: 'text', text: 'A short video' }]);
  assert.match(seen[1].url, /\/fixture-video$/);
  assert.equal(seen[2].headers, undefined);
});
