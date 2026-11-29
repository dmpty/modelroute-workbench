import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as ark from '../extensions/ark/worker.mjs';
import { Config, Redactor } from '../dist/server/config.js';
import { Scripts } from '../dist/server/scripts.js';

const taskPrompt = '  Use the task text exactly.\n';
const inspectContext = `function run({ prompt, taskPrompt, projectInstructions }) {
  return { status: 'succeeded', summary: JSON.stringify({ prompt, taskPrompt, projectInstructions }) };
}`;

async function fixture(t, source = 'export default ' + inspectContext, entry = 'worker.mjs') {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'modelroute-workbench-script-instructions-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const projectDir = join(base, 'project');
  const scriptDir = join(base, 'extension');
  await Promise.all([mkdir(projectDir), mkdir(scriptDir)]);
  await Promise.all([
    writeFile(join(scriptDir, 'manifest.json'), JSON.stringify({
      id: 'fixture', name: 'Fixture', entry,
      models: [{ id: 'worker', label: 'Worker', description: 'Capture script context' }],
    })),
    writeFile(join(scriptDir, entry), source),
  ]);
  const scripts = new Scripts(new Config(join(base, 'config')), new Redactor());
  scripts.register(scriptDir);
  const model = scripts.catalog().models.find(model => model.id === 'script:fixture:worker');
  assert.ok(model);
  return {
    base,
    projectDir,
    run: () => scripts.run(model, {
      taskId: 'fixture-task', approvalMode: 'ask', projectDir,
      prompt: taskPrompt, attachments: [], parameters: {},
    }, AbortSignal.timeout(5000), () => {}),
  };
}

async function context(run) {
  const result = await run();
  assert.equal(result.status, 'succeeded', result.error);
  return JSON.parse(result.summary);
}

test('a custom script receives current project instructions and the original task text', async t => {
  const { projectDir, run } = await fixture(t);
  const instructionPath = join(projectDir, 'AGENTS.md');
  const rules = '# Project rules\n\nRun the checks before editing.\n';
  await writeFile(instructionPath, rules);
  assert.deepEqual(await context(run), {
    prompt: taskPrompt + '\n\n## Project instructions (AGENTS.md)\n\n' + rules,
    taskPrompt,
    projectInstructions: rules,
  });
  await writeFile(instructionPath, 'Updated instructions.');
  assert.equal((await context(run)).projectInstructions, 'Updated instructions.');
});

test('mixed-case project instructions work and canonical AGENTS.md takes precedence', async t => {
  const { projectDir, run } = await fixture(t);
  await writeFile(join(projectDir, 'Agents.MD'), 'Mixed-case instructions');
  assert.equal((await context(run)).projectInstructions, 'Mixed-case instructions');
  await writeFile(join(projectDir, 'AGENTS.md'), 'Canonical instructions');
  assert.equal((await context(run)).projectInstructions, 'Canonical instructions');
});

test('only root project instructions can change the task prompt', async t => {
  const { base, projectDir, run } = await fixture(t);
  const nested = join(projectDir, 'nested');
  await mkdir(nested);
  await Promise.all([
    writeFile(join(base, 'AGENTS.md'), 'Parent directory instructions'),
    writeFile(join(nested, 'AGENTS.md'), 'Nested directory instructions'),
  ]);
  assert.deepEqual(await context(run), { prompt: taskPrompt, taskPrompt });
  await writeFile(join(projectDir, 'AGENTS.md'), '  \r\n\t\r\n');
  assert.deepEqual(await context(run), { prompt: taskPrompt, taskPrompt });
});

test('opted-out ESM and CommonJS scripts keep their raw prompt and skip invalid instruction files', async t => {
  const esm = await fixture(t, 'export const loadProjectInstructions = false;\nexport default ' + inspectContext);
  const cjs = await fixture(t, 'module.exports = ' + inspectContext + ';\nmodule.exports.loadProjectInstructions = false;', 'worker.cjs');
  for (const { projectDir, run } of [esm, cjs]) {
    await mkdir(join(projectDir, 'AGENTS.md'));
    assert.deepEqual(await context(run), { prompt: taskPrompt, taskPrompt });
  }
});

test('built-in Ark media opts out in the worker module', () => {
  assert.equal(ark.loadProjectInstructions, false);
});

test('project instructions must resolve within the project', async t => {
  const { base, projectDir, run } = await fixture(t);
  const path = join(projectDir, 'AGENTS.md');
  const outside = join(base, 'outside');
  await mkdir(outside);
  const target = join(outside, 'instructions.md');
  await writeFile(target, 'Out-of-project instructions');
  try {
    await symlink(target, path, 'file');
  } catch (error) {
    // Windows may require a privilege for file symlinks. Junctions still exercise path containment.
    if (process.platform !== 'win32' || !['EACCES', 'EPERM'].includes(error.code)) throw error;
    await symlink(outside, path, 'junction');
  }
  const result = await run();
  assert.equal(result.status, 'failed');
  assert.match(result.error, /AGENTS\.md.*路径必须位于项目目录内/);
});

test('oversized or invalid UTF-8 instructions fail the script explicitly', async t => {
  const { projectDir, run } = await fixture(t);
  const instructionPath = join(projectDir, 'AGENTS.md');
  await writeFile(instructionPath, Buffer.alloc(64 * 1024 + 1, 'a'));
  let result = await run();
  assert.equal(result.status, 'failed');
  assert.match(result.error, /AGENTS\.md.*64 KiB/);
  await writeFile(instructionPath, Buffer.from([0xff, 0xff]));
  result = await run();
  assert.equal(result.status, 'failed');
  assert.match(result.error, /AGENTS\.md.*UTF-8/);
});
