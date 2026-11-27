import Type from 'typebox';
import { realpathSync } from 'node:fs';
import { projectPath, relativePath, InputError, list, object, string, strings, slug } from './validation.js';

export const dispatchName = 'dispatch_tasks';
export const dispatchDescription = 'Dispatch independent project tasks. Returns results after all tasks settle. '
  + 'Use dependsOn for task keys in this batch. Supply writes for parallel work. '
  + 'An empty writes array declares read-only work. Omit writes for unknown or project-wide writes. '
  + 'Choose attachments using the IDs in the user message. The router chooses each worker.';

export const dispatchSchema = Type.Object({
  tasks: Type.Array(Type.Object({
    key: Type.String({ description: 'Unique key within this batch. Use letters, digits, underscores or hyphens.' }),
    title: Type.Optional(Type.String({ description: 'Short title for the user.' })),
    prompt: Type.String({ description: 'Self-contained task instruction and acceptance criteria.' }),
    dependsOn: Type.Optional(Type.Array(Type.String())),
    writes: Type.Optional(Type.Array(Type.String({ description: 'Project-relative file or directory.' }))),
    attachmentIds: Type.Optional(Type.Array(Type.String())),
    parameters: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    resumeTaskId: Type.Optional(Type.String({ description: 'ID of a previous task in this conversation.' })),
  }), { minItems: 1, maxItems: 24 }),
}, { additionalProperties: false });

export interface TaskInput {
  key: string;
  title: string;
  prompt: string;
  dependsOn: string[];
  writes?: string[];
  lockPaths: string[];
  attachmentIds: string[];
  parameters: Record<string, unknown>;
  resumeTaskId?: string;
  resumeKey?: string;
}

export function parseBatch(value: unknown, project: string): TaskInput[] {
  project = realpathSync.native(project);
  const items = list(object(value).tasks, '任务列表', 24);
  if (!items.length) throw new InputError('至少需要一个任务。');
  const known = new Map<string, TaskInput>();
  for (const item of items) {
    const raw = object(item, '任务');
    const key = slug(raw.key, '任务键');
    if (known.has(key)) throw new InputError('任务键重复：' + key);
    const prompt = string(raw.prompt, '任务内容', 24000);
    const writes = raw.writes === undefined ? undefined : [...new Set(
      strings(raw.writes, '写入路径').map(path => {
        projectPath(project, path);
        return relativePath(project, path);
      }),
    )];
    known.set(key, {
      key, prompt, title: raw.title === undefined ? prompt.slice(0, 80) : string(raw.title, '标题', 160),
      dependsOn: raw.dependsOn === undefined ? [] : [...new Set(strings(raw.dependsOn, '依赖'))],
      writes, lockPaths: writes?.map(path => projectPath(project, path)) ?? [project],
      attachmentIds: raw.attachmentIds === undefined ? [] : [...new Set(strings(raw.attachmentIds, '附件', 12))],
      parameters: raw.parameters === undefined ? {} : object(raw.parameters, '参数'),
      resumeTaskId: raw.resumeTaskId === undefined ? undefined : slug(raw.resumeTaskId, '前置任务 ID'),
    });
  }
  const visiting = new Set<string>();
  const checked = new Set<string>();
  function visit(key: string) {
    if (checked.has(key)) return;
    if (visiting.has(key)) throw new InputError('任务依赖存在循环：' + key);
    const task = known.get(key);
    if (!task) throw new InputError('任务依赖不存在：' + key);
    visiting.add(key);
    task.dependsOn.forEach(visit);
    visiting.delete(key);
    checked.add(key);
  }
  known.forEach(task => visit(task.key));
  return [...known.values()];
}
