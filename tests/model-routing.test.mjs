import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Config, Redactor } from '../dist/server/config.js';
import { ModelCatalog } from '../dist/server/model-settings.js';
import { workerChoices } from '../dist/shared/model-options.js';

test('keeps a hidden model in existing rules without offering it to new routes', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'modelroute-workbench-models-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const model = id => ({
    id, kind: 'script', provider: 'test', modelId: id, label: id, available: true,
    roles: ['master', 'router', 'worker'], thinkingLevels: ['low', 'high'],
  });
  const catalog = new ModelCatalog(new Config(directory), {
    catalog: () => ({ models: [model('base'), model('secondary')], scripts: [] }),
  }, {}, new Redactor(), () => {});
  const routing = {
    masterId: 'base', routerId: 'base', defaultWorkerId: 'base', masterThinkingLevel: 'high',
    rules: [{ description: 'old', modelId: 'secondary', thinkingLevel: 'low' }],
  };
  assert.deepEqual(await catalog.setRouting(routing), routing);
  catalog.setModelEnabled({ id: 'secondary', enabled: false });
  assert.equal(catalog.snapshot().models.find(item => item.id === 'secondary').enabled, false);
  assert.equal(catalog.routing().rules[0].modelId, 'secondary');
  const edited = { ...routing, rules: [{ ...routing.rules[0], description: 'edited' }] };
  assert.deepEqual(await catalog.setRouting(edited), edited);
  await assert.rejects(catalog.setRouting({ ...edited, rules: [...edited.rules, ...edited.rules] }), /启用|不可用/);
  await assert.rejects(catalog.setRouting({ ...edited, masterId: 'secondary' }), /启用|不可用/);
  await assert.rejects(catalog.setRouting({ ...edited, masterThinkingLevel: 'max' }), /思考强度/);
});

test('routes distinct thinking levels of the same worker model to different choices', () => {
  const routing = {
    defaultWorkerId: 'devin/devin/swe-2', defaultWorkerThinkingLevel: 'low',
    rules: [
      { description: 'simple', modelId: 'devin/devin/swe-2', thinkingLevel: 'low' },
      { description: 'complex', modelId: 'devin/devin/swe-2', thinkingLevel: 'high' },
      { description: 'also complex', modelId: 'devin/devin/swe-2', thinkingLevel: 'high' },
    ],
  };
  const choices = workerChoices(routing);
  assert.equal(choices.fallback.id, routing.defaultWorkerId);
  assert.equal(choices.rules[0].id, choices.fallback.id);
  assert.notEqual(choices.rules[1].id, choices.fallback.id);
  assert.equal(choices.rules[2].id, choices.rules[1].id);
  assert.equal(choices.rules[1].thinkingLevel, 'high');
});

test('adds advertised Fusion pairs and verifies thinking levels for the specific model', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'modelroute-workbench-fusion-'));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const modelId = 'fusion-swe-2-medium-fast-sidekick-friend-medium';
  const id = 'devin:devin:' + modelId;
  const model = {
    id, modelId, label: 'Fusion (SWE-2 Medium Fast + Friend Medium)', kind: 'devin', provider: 'devin',
    roles: ['master', 'router', 'worker'], available: true,
    fusion: { leadId: 'swe-2-medium-fast', leadLabel: 'SWE-2 Medium Fast', sidekickId: 'friend-medium', sidekickLabel: 'Friend Medium' },
  };
  let reads = 0;
  const devin = {
    async status() { return { available: true, signedIn: true }; },
    async list() { return [{ ...model }]; },
    async thinkingLevels(selected) {
      reads++;
      assert.equal(selected.modelId, modelId);
      return ['medium', 'high'];
    },
  };
  const catalog = new ModelCatalog(new Config(directory), {
    catalog: () => ({ models: [], scripts: [] }),
  }, devin, new Redactor(), () => {});
  await catalog.syncDevin();
  assert.equal(catalog.snapshot().models[0].enabled, false);
  assert.throws(() => catalog.saveFusion({ id: 'unadvertised', name: 'Invalid pair' }), /组合/);
  catalog.saveFusion({ id, name: 'My pair' });
  assert.equal(catalog.snapshot().models[0].label, 'My pair');
  assert.equal(catalog.snapshot().models[0].enabled, true);
  const routing = {
    masterId: id, routerId: id, defaultWorkerId: id, masterThinkingLevel: 'high', rules: [],
  };
  const [levels, saved] = await Promise.all([catalog.thinkingOptions(id), catalog.setRouting(routing)]);
  assert.deepEqual(levels, ['medium', 'high']);
  assert.deepEqual(saved, routing);
  assert.equal(reads, 1);
  await assert.rejects(catalog.setRouting({ ...routing, masterThinkingLevel: 'max' }), /思考强度/);
});
