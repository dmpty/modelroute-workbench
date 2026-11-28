import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  busyTaskStates, type Activity, type Attachment, type Message, type Model,
  type ApprovalMode, type Project, type Session, type Task,
} from '../shared/types.js';
import { InputError } from './validation.js';

export interface StoredAttachment extends Attachment {
  path: string;
}

interface JsonRow {
  body: string;
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dataDir, 'workbench.sqlite'));
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, path_key TEXT NOT NULL UNIQUE, body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        body TEXT NOT NULL, handle TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), body TEXT NOT NULL, handle TEXT
      );
      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id), body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS activity (
        session_id TEXT PRIMARY KEY REFERENCES sessions(id), body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS session_project ON sessions(project_id);
      CREATE INDEX IF NOT EXISTS message_session ON messages(session_id);
      CREATE INDEX IF NOT EXISTS task_session ON tasks(session_id);
    `);
  }

  close() { this.db.close(); }

  recover() {
    this.transaction(() => {
      for (const session of this.sessions()) {
        if (session.status === 'running') this.saveSession({ ...session, status: 'idle' });
        for (const message of this.messages(session.id)) {
          if (message.status === 'streaming') {
            this.saveMessage(session.id, { ...message, status: 'failed', text: message.text || '上次执行已中断。' });
          }
        }
        for (const task of this.tasks(session.id)) {
          if (busyTaskStates.includes(task.state)) {
            this.saveTask({
              ...task, state: 'failed', current: undefined, percent: undefined, updatedAt: new Date().toISOString(),
              result: { status: 'failed', summary: '进程退出时任务仍在执行。', files: [], artifacts: [] },
            });
          }
        }
      }
    });
  }

  projects(): Project[] {
    return this.many<Project>('SELECT body FROM projects ORDER BY rowid DESC');
  }

  project(id: string): Project | undefined {
    return this.one<Project>('SELECT body FROM projects WHERE id = ?', id);
  }

  addProject(directory: string, name: string): Project {
    const key = process.platform === 'win32' ? directory.toLowerCase() : directory;
    const existing = this.one<Project>('SELECT body FROM projects WHERE path_key = ?', key);
    if (existing) return existing;
    const project = { id: randomUUID(), directory, name, createdAt: new Date().toISOString() };
    this.db.prepare('INSERT INTO projects VALUES (?, ?, ?)').run(project.id, key, JSON.stringify(project));
    return project;
  }

  sessions(projectId?: string): Session[] {
    const sessions = projectId
      ? this.many<Session>('SELECT body FROM sessions WHERE project_id = ?', projectId)
      : this.many<Session>('SELECT body FROM sessions');
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  session(id: string): Session | undefined {
    return this.one<Session>('SELECT body FROM sessions WHERE id = ?', id);
  }

  addSession(projectId: string, master: Model): Session {
    const session: Session = {
      id: randomUUID(), projectId, master, title: '新对话', status: 'idle', updatedAt: new Date().toISOString(),
    };
    this.db.prepare('INSERT INTO sessions (id, project_id, body) VALUES (?, ?, ?)')
      .run(session.id, projectId, JSON.stringify(session));
    return session;
  }

  saveSession(session: Session) {
    this.db.prepare('UPDATE sessions SET body = ? WHERE id = ?').run(JSON.stringify(session), session.id);
  }

  sessionHandle(id: string): string | undefined {
    const row = this.db.prepare('SELECT handle FROM sessions WHERE id = ?').get(id);
    return typeof row?.handle === 'string' ? row.handle : undefined;
  }

  setSessionHandle(id: string, handle: string) {
    this.db.prepare('UPDATE sessions SET handle = ? WHERE id = ?').run(handle, id);
  }

  beginTurn(session: Session, message: Message, reply: Message, approvalMode: ApprovalMode) {
    this.transaction(() => {
      const current = this.session(session.id);
      if (!current || current.status === 'running') throw new InputError('对话正在执行。', 409);
      this.saveSession({
        ...current, status: 'running', approvalMode, updatedAt: message.createdAt,
        title: current.title === '新对话' ? (message.text.slice(0, 48) || '附件对话') : current.title,
      });
      this.saveMessage(session.id, message);
      this.saveMessage(session.id, reply);
    });
  }

  finishTurn(id: string, message: Message) {
    this.transaction(() => {
      this.saveMessage(id, message);
      const session = this.session(id)!;
      this.saveSession({ ...session, status: 'idle', updatedAt: new Date().toISOString() });
    });
  }

  messages(id: string): Message[] {
    return this.many<Message>('SELECT body FROM messages WHERE session_id = ? ORDER BY rowid', id);
  }

  saveMessage(sessionId: string, message: Message) {
    this.db.prepare(`INSERT INTO messages VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET body = excluded.body`).run(message.id, sessionId, JSON.stringify(message));
  }

  tasks(id: string): Task[] {
    return this.many<Task>('SELECT body FROM tasks WHERE session_id = ? ORDER BY rowid', id);
  }

  task(id: string): Task | undefined {
    return this.one<Task>('SELECT body FROM tasks WHERE id = ?', id);
  }

  saveTask(task: Task) {
    this.db.prepare(`INSERT INTO tasks (id, session_id, body) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET body = excluded.body`).run(task.id, task.sessionId, JSON.stringify(task));
  }

  taskHandle(id: string): string | undefined {
    const row = this.db.prepare('SELECT handle FROM tasks WHERE id = ?').get(id);
    return typeof row?.handle === 'string' ? row.handle : undefined;
  }

  setTaskHandle(id: string, handle: string) {
    this.db.prepare('UPDATE tasks SET handle = ? WHERE id = ?').run(handle, id);
  }

  saveAttachment(sessionId: string, attachment: StoredAttachment) {
    this.db.prepare('INSERT INTO attachments VALUES (?, ?, ?)').run(attachment.id, sessionId, JSON.stringify(attachment));
  }

  attachment(sessionId: string, id: string): StoredAttachment | undefined {
    return this.one<StoredAttachment>('SELECT body FROM attachments WHERE session_id = ? AND id = ?', sessionId, id);
  }

  activity(sessionId: string): Activity[] {
    return this.one<Activity[]>('SELECT body FROM activity WHERE session_id = ?', sessionId) ?? [];
  }

  appendActivity(sessionId: string, entry: Activity) {
    const entries = [...this.activity(sessionId), entry].slice(-150);
    this.db.prepare(`INSERT INTO activity VALUES (?, ?)
      ON CONFLICT(session_id) DO UPDATE SET body = excluded.body`).run(sessionId, JSON.stringify(entries));
  }

  private transaction(action: () => void) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      action();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private one<T>(query: string, ...args: string[]): T | undefined {
    const record = this.db.prepare(query).get(...args) as JsonRow | undefined;
    return record === undefined ? undefined : JSON.parse(record.body) as T;
  }

  private many<T>(query: string, ...args: string[]): T[] {
    const records = this.db.prepare(query).all(...args) as unknown as JsonRow[];
    return records.map(record => JSON.parse(record.body) as T);
  }
}
