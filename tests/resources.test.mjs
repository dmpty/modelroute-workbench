import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ProjectTrustStore } from '@earendil-works/pi-coding-agent';
import { Redactor } from '../dist/server/config.js';
import { inspectResources } from '../dist/server/resources.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'modelroute-workbench-resources-'));
  const cwd = join(root, 'project');
  const agentDir = join(root, 'pi-agent');
  await mkdir(cwd);
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { force: true, recursive: true });
  });
  return { cwd, agentDir };
}

async function put(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
}

function skill(name, details = '') {
  return '---\nname: ' + name + '\ndescription: Local testing skill\n' + details + '---\n';
}

test('Pi inventory applies native project trust, package discovery, and MCP overrides', async t => {
  const { cwd, agentDir } = await fixture(t);
  const redactor = new Redactor();
  const trust = new ProjectTrustStore(agentDir);
  const server = { command: 'mcp-command-fixture', args: ['mcp-argument-fixture'], env: { TOKEN: 'mcp-secret-fixture' } };
  await put(join(agentDir, 'settings.json'), { packages: ['./fixture-package'] });
  await put(join(agentDir, 'fixture-package', 'skills', 'fixture-package-skill', 'SKILL.md'), skill('fixture-package-skill'));
  await put(join(agentDir, 'skills', 'fixture-user-skill', 'SKILL.md'), skill('fixture-user-skill'));
  await put(join(cwd, '.agents', 'skills', 'fixture-project-skill', 'SKILL.md'),
    skill('fixture-project-skill', 'disable-model-invocation: true\n'));
  await put(join(agentDir, 'mcp.json'), { mcpServers: { fixture_global: server } });
  await put(join(cwd, '.pi', 'mcp.json'), {
    mcpServers: { fixture_global: { enabled: false }, fixture_project: { url: 'https://mcp-address-fixture.local/mcp' } },
  });

  const native = async () => [];
  const untrusted = await inspectResources(cwd, redactor, native);
  assert.equal(untrusted.pi.projectTrusted, false);
  assert.ok(untrusted.pi.skills.items.some(item => item.name === 'fixture-user-skill' && item.source === 'user'));
  assert.ok(untrusted.pi.skills.items.some(item => item.name === 'fixture-package-skill' && item.source === 'user-package'));
  assert.ok(!untrusted.pi.skills.items.some(item => item.name === 'fixture-project-skill'));
  assert.deepEqual(untrusted.pi.mcp.items, [{ name: 'fixture_global', source: 'user', enabled: true, transport: 'stdio' }]);

  trust.set(cwd, true);
  const trusted = await inspectResources(cwd, redactor, native);
  assert.equal(trusted.pi.projectTrusted, true);
  assert.deepEqual(trusted.pi.skills.items.find(item => item.name === 'fixture-project-skill'),
    { name: 'fixture-project-skill', source: 'project', access: 'explicit' });
  assert.deepEqual(trusted.pi.mcp.items, [
    { name: 'fixture_global', source: 'project-override', enabled: false, transport: 'stdio' },
    { name: 'fixture_project', source: 'project', enabled: true, transport: 'http' },
  ]);
  const encoded = JSON.stringify(trusted);
  for (const hidden of ['mcp-command-fixture', 'mcp-argument-fixture', 'mcp-secret-fixture', 'mcp-address-fixture']) {
    assert.ok(!encoded.includes(hidden));
  }
});

test('Devin inventory preserves safe metadata and keeps the Master MCP separate', async t => {
  const { cwd, agentDir } = await fixture(t);
  await put(join(agentDir, 'settings.json'), { extensions: ['-builtin:mcp'] });
  const calls = [];
  const inventory = await inspectResources(cwd, new Redactor(), async (kind, directory) => {
    calls.push([kind, directory]);
    if (kind === 'skills') return [
      { name: 'native-one', provider: 'Builtin', triggers: ['model', 'user'], description: 'private-description' },
      { name: 'native-two', provider: 'Devin', base_dir: join(cwd, '.agents', 'skills', 'native-two'), triggers: ['user'] },
    ];
    return [{
      name: 'devin-native', source: join(cwd, '.devin', 'config.json'), transport: 'http', enabled: false,
      url: 'https://private-network.local/token', args: ['private-arg'], disabled_reason: 'private-error',
    }];
  });
  assert.deepEqual(calls, [['skills', cwd], ['mcp', cwd]]);
  assert.equal(inventory.pi.mcpExtensionEnabled, false);
  assert.deepEqual(inventory.devin.skills.items, [
    { name: 'native-one', source: 'builtin' },
    { name: 'native-two', source: 'project', access: 'explicit' },
  ]);
  assert.deepEqual(inventory.devin.mcp.items, [{ name: 'devin-native', source: 'project', transport: 'http', enabled: false }]);
  assert.deepEqual(inventory.devin.masterMcp, { name: 'modelroute-workbench-router', source: 'builtin', transport: 'stdio', enabled: true });
  assert.doesNotMatch(JSON.stringify(inventory), /private-|config\.json|base_dir/);
});

test('Pi inventory reads inherited trust while the native trust store is locked', async t => {
  const { cwd, agentDir } = await fixture(t);
  await put(join(agentDir, 'trust.json'), { [realpathSync(dirname(cwd))]: true });
  await mkdir(join(agentDir, 'trust.json.lock'));
  await put(join(cwd, '.pi', 'skills', 'fixture-inherited-skill', 'SKILL.md'), skill('fixture-inherited-skill'));
  const inventory = await inspectResources(cwd, new Redactor(), async () => []);
  assert.equal(inventory.pi.projectTrusted, true);
  assert.ok(inventory.pi.skills.items.some(item => item.name === 'fixture-inherited-skill' && item.source === 'project'));
});

test('an unavailable native list leaves the other resource lists usable', async t => {
  const { cwd } = await fixture(t);
  const inventory = await inspectResources(cwd, new Redactor(), async kind => {
    if (kind === 'mcp') throw new Error('raw CLI stderr with secret');
    return [];
  });
  assert.deepEqual(inventory.devin.skills, { items: [], state: 'ready' });
  assert.deepEqual(inventory.devin.mcp, { items: [], state: 'unavailable' });
  assert.equal(inventory.devin.masterMcp.name, 'modelroute-workbench-router');
  assert.doesNotMatch(JSON.stringify(inventory), /raw CLI stderr/);
});
