import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createServer } from '../dist/server/http.js';

test('project trash persists across restarts and keeps individually deleted sessions in the bin', async t => {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'modelroute-trash-')));
  const data = join(root, 'data');
  const directory = join(root, 'project');
  await Promise.all([mkdir(data), mkdir(directory)]);
  const localFile = join(directory, 'keep.txt');
  await writeFile(localFile, 'project file');
  process.env.PI_CODING_AGENT_DIR = join(root, 'pi');
  process.env.MODELROUTE_WORKBENCH_DEVIN_BIN = join(root, 'no-devin');
  let app;
  t.after(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });

  const createdAt = new Date().toISOString();
  const project = { id: 'legacy-project', name: 'Legacy project', directory, createdAt };
  const master = {
    id: 'pi:fixture:demo', kind: 'pi', provider: 'fixture', modelId: 'demo', label: 'Demo', roles: ['master'], available: true,
  };
  const own = { id: 'own', projectId: project.id, title: 'Deleted on its own', status: 'idle', master, updatedAt: createdAt };
  const child = { ...own, id: 'child', title: 'Deleted with the project' };
  const message = { id: 'message', role: 'user', text: 'Keep my history', status: 'done', attachments: [], createdAt };

  const legacy = new DatabaseSync(join(data, 'workbench.sqlite'));
  try {
    legacy.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, path_key TEXT NOT NULL UNIQUE, body TEXT NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), body TEXT NOT NULL, handle TEXT);
      CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), body TEXT NOT NULL);
    `);
    const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
    legacy.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(project.id, key, JSON.stringify(project));
    const insert = legacy.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)');
    for (const session of [own, child]) insert.run(session.id, project.id, JSON.stringify(session), 'native-session');
    legacy.prepare('INSERT INTO messages VALUES (?, ?, ?)').run(message.id, child.id, JSON.stringify(message));
  } finally { legacy.close(); }

  app = await createServer(data);
  const api = async (method, path, status = 200, payload) => {
    const response = await app.inject({ method, url: '/api' + path, headers: { host: 'localhost' }, payload });
    assert.equal(response.statusCode, status, method + ' ' + path + ' ' + response.body);
    return response.body ? response.json() : undefined;
  };

  assert.deepEqual((await api('GET', '/state')).sessions, [own, child]);
  await api('DELETE', '/sessions/own', 204);
  await api('DELETE', '/sessions/own', 204);
  await api('GET', '/sessions/own', 404);
  assert.deepEqual((await api('GET', '/state')).sessions, [child]);
  assert.deepEqual(await api('GET', '/trash'), [{ project, trashed: false, sessions: [own] }]);

  await api('DELETE', '/projects/' + project.id, 204);
  await api('GET', '/projects/' + project.id + '/resources', 404);
  await api('POST', '/sessions', 404, { projectId: project.id });
  await api('POST', '/projects', 409, { directory });
  await api('GET', '/sessions/child', 404);
  await api('POST', '/sessions/child/restore', 409);
  const state = await api('GET', '/state');
  assert.deepEqual(state.projects, []);
  assert.deepEqual(state.sessions, []);
  assert.equal(await readFile(localFile, 'utf8'), 'project file');

  await app.close();
  app = undefined;
  app = await createServer(data);
  assert.deepEqual(await api('GET', '/trash'), [{ project, trashed: true, sessions: [own, child] }]);
  await api('POST', '/projects/' + project.id + '/restore', 204);
  assert.deepEqual((await api('GET', '/state')).sessions, [child]);
  assert.deepEqual((await api('GET', '/sessions/child')).messages, [message]);
  assert.deepEqual(await api('GET', '/trash'), [{ project, trashed: false, sessions: [own] }]);
  await api('POST', '/sessions/own/restore', 204);
  assert.deepEqual((await api('GET', '/state')).sessions, [own, child]);
  assert.deepEqual(await api('GET', '/trash'), []);
});
