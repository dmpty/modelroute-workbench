import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { parseBatch } from '../dist/server/task-tool.js';
import { TaskScheduler } from '../dist/server/scheduler.js';

function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

const spec = (key, extra = {}) => ({ key, prompt: `Implement ${key}`, ...extra });
const result = summary => ({ status: 'succeeded', summary, files: [], artifacts: [] });

test('rejects duplicate keys, unknown dependencies, cycles and traversal', async t => {
  const root = await mkdtemp(join(tmpdir(), 'modelroute-workbench-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.throws(() => parseBatch({ tasks: [spec('a'), spec('a')] }, root), /重复/);
  assert.throws(() => parseBatch({ tasks: [spec('a', { dependsOn: ['b'] })] }, root), /依赖不存在/);
  assert.throws(() => parseBatch({ tasks: [
    spec('a', { dependsOn: ['b'] }), spec('b', { dependsOn: ['a'] }),
  ] }, root), /循环/);
  assert.throws(() => parseBatch({ tasks: [spec('a', { writes: ['../outside'] })] }, root), /项目目录/);
});

test('starts unrelated workers together and serializes overlapping writes across batches', async t => {
  const root = await mkdtemp(join(tmpdir(), 'modelroute-workbench-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scheduler = new TaskScheduler(4);
  const a = gate();
  const b = gate();
  const bothStarted = gate();
  const started = [];
  const run = async (_task, input) => {
    started.push(input.key);
    if (started.length === 2) bothStarted.release();
    if (input.key === 'a') await a.promise;
    if (input.key === 'b') await b.promise;
    return result(input.key);
  };
  const submit = (sessionId, tasks) => scheduler.submit({
    sessionId, projectDir: root, tasks: parseBatch({ tasks }, root), run,
    onChange() {},
  });
  const first = submit('master1', [
    spec('a', { writes: ['src/views'] }), spec('b', { writes: ['assets'] }),
    spec('d', { writes: [], dependsOn: ['a', 'b'] }),
  ]);
  const second = submit('master2', [spec('c', { writes: ['src/views/home.ts'] })]);
  await bothStarted.promise;
  assert.deepEqual(started, ['a', 'b']);
  a.release();
  await second;
  assert.deepEqual(started, ['a', 'b', 'c']);
  b.release();
  assert.deepEqual((await first).map(task => task.state), ['succeeded', 'succeeded', 'succeeded']);
  assert.deepEqual(started, ['a', 'b', 'c', 'd']);
});

test('cancelled work keeps its lock until it exits and skips dependent work', async t => {
  const root = await mkdtemp(join(tmpdir(), 'modelroute-workbench-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scheduler = new TaskScheduler(4);
  const active = gate();
  const stop = gate();
  let runningTask;
  const started = [];
  const completion = scheduler.submit({
    sessionId: 's', projectDir: root,
    tasks: parseBatch({ tasks: [
      spec('a'), spec('b', { writes: ['file'] }),
      spec('c', { writes: [], dependsOn: ['a'] }),
    ] }, root),
    onChange(task) { if (task.key === 'a') runningTask = task.id; },
    async run(_task, input, signal) {
      started.push(input.key);
      if (input.key === 'a') {
        active.release();
        await stop.promise;
        assert.equal(signal.aborted, true);
      }
      return result(input.key);
    },
  });
  await active.promise;
  assert.equal(scheduler.cancel(runningTask), true);
  assert.deepEqual(started, ['a']);
  stop.release();
  assert.deepEqual((await completion).map(task => task.state), ['cancelled', 'succeeded', 'skipped']);
  assert.deepEqual(started, ['a', 'b']);
});

test('workers can widen a lock after routing without overlapping or deadlocking', async t => {
  const root = await mkdtemp(join(tmpdir(), 'modelroute-workbench-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scheduler = new TaskScheduler(3);
  const allRouting = gate();
  const firstWrite = gate();
  const finishFirst = gate();
  const entered = [];
  let routed = 0;
  const completed = scheduler.submit({
    sessionId: 'session', projectDir: root,
    tasks: parseBatch({ tasks: [spec('a', { writes: ['a'] }), spec('b', { writes: ['b'] })] }, root),
    onChange() {},
    async run(_task, input, _signal, _update, lockProject) {
      if (++routed === 2) allRouting.release();
      await allRouting.promise;
      await lockProject();
      entered.push(input.key);
      if (entered.length === 1) {
        firstWrite.release();
        await finishFirst.promise;
      }
      return result(input.key);
    },
  });
  const first = await Promise.race([firstWrite.promise.then(() => true), completed.then(() => false)]);
  assert.equal(first, true, 'a Worker should obtain the wider scope after routing');
  assert.equal(entered.length, 1);
  finishFirst.release();
  assert.deepEqual((await completed).map(task => task.state), ['succeeded', 'succeeded']);
  assert.equal(entered.length, 2);
});
