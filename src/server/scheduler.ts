import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { Task, TaskResult } from '../shared/types.js';
import type { TaskInput } from './task-tool.js';
import { errorText, inside } from './validation.js';

type UpdateTask = (patch: Partial<Pick<Task, 'state' | 'model' | 'current' | 'percent' | 'activity' | 'activityCount'>>) => void;

interface Batch {
  sessionId: string;
  projectDir: string;
  tasks: TaskInput[];
  signal?: AbortSignal;
  run(task: Task, input: TaskInput, signal: AbortSignal, update: UpdateTask, lockProject: () => Promise<void>): Promise<TaskResult>;
  onChange(task: Task): void;
}

interface Job {
  task: Task;
  input: TaskInput;
  dependencies: Job[];
  lockPaths: string[];
  projectDir: string;
  projectLock?: () => void;
  signal: AbortController;
  notify: Batch['onChange'];
  run: Batch['run'];
  resolve: (task: Task) => void;
}

function terminal(status: TaskResult['status'], summary: string, error?: string): TaskResult {
  return { status, summary, files: [], artifacts: [], error };
}

function overlaps(paths: string[], otherPaths: string[]) {
  return paths.some(path => otherPaths.some(other => inside(path, other) || inside(other, path)));
}

export class TaskScheduler {
  private readonly jobs = new Map<string, Job>();
  private readonly active = new Set<Job>();

  constructor(private readonly concurrency = 4) {}

  async submit(batch: Batch): Promise<Task[]> {
    const batchId = randomUUID();
    const projectDir = realpathSync.native(batch.projectDir);
    const jobs = new Map<string, Job>();
    const completed = batch.tasks.map(input => new Promise<Task>(resolve => {
      const now = new Date().toISOString();
      const task: Task = {
        id: randomUUID(), sessionId: batch.sessionId, batchId, key: input.key, title: input.title,
        prompt: input.prompt, dependsOn: input.dependsOn, writes: input.writes, state: 'waiting',
        activity: [], createdAt: now, updatedAt: now,
      };
      jobs.set(input.key, {
        task, input, dependencies: [], lockPaths: input.lockPaths, projectDir,
        signal: new AbortController(), notify: batch.onChange, run: batch.run, resolve,
      });
    }));
    const cancel = () => {
      for (const job of jobs.values()) this.requestCancel(job);
      this.pump();
    };
    for (const job of jobs.values()) {
      job.dependencies = job.input.dependsOn.map(key => jobs.get(key)!);
      this.jobs.set(job.task.id, job);
      this.publish(job, {});
    }
    batch.signal?.addEventListener('abort', cancel, { once: true });
    if (batch.signal?.aborted) cancel();
    else this.pump();
    try {
      return await Promise.all(completed);
    } finally {
      batch.signal?.removeEventListener('abort', cancel);
      for (const job of jobs.values()) this.jobs.delete(job.task.id);
    }
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.task.result) return false;
    this.requestCancel(job);
    this.pump();
    return true;
  }

  private requestCancel(job: Job) {
    if (job.task.result || job.signal.signal.aborted) return;
    job.signal.abort();
    if (this.active.has(job)) this.publish(job, { state: 'cancelling', current: '正在取消' });
    else this.finish(job, terminal('cancelled', '任务已取消。'));
  }

  private publish(job: Job, patch: Partial<Task>) {
    job.task = { ...job.task, ...patch, updatedAt: new Date().toISOString() };
    job.notify(job.task);
  }

  private finish(job: Job, result: TaskResult) {
    this.publish(job, { state: result.status, result, current: undefined, percent: undefined });
    job.resolve(job.task);
  }

  private pump() {
    for (const job of this.active) {
      const resume = job.projectLock;
      if (!resume) continue;
      const cancelled = job.signal.signal.aborted;
      if (!cancelled && [...this.active].some(other => other !== job && overlaps([job.projectDir], other.lockPaths))) continue;
      if (!cancelled) job.lockPaths = [job.projectDir];
      job.projectLock = undefined;
      resume();
    }

    let skipped = false;
    do {
      skipped = false;
      for (const job of this.jobs.values()) {
        if (job.task.state !== 'waiting') continue;
        const failed = job.dependencies.find(dependency =>
          dependency.task.result && dependency.task.state !== 'succeeded',
        );
        if (failed) {
          this.finish(job, terminal('skipped', '前置任务未成功：' + failed.task.key));
          skipped = true;
          continue;
        }
        if (this.active.size >= this.concurrency
          || job.dependencies.some(dependency => dependency.task.state !== 'succeeded')
          || [...this.active].some(other => this.conflicts(job, other))) continue;
        this.active.add(job);
        this.publish(job, { state: 'routing', current: '选择执行模型' });
        void this.execute(job);
      }
    } while (skipped);
  }

  private conflicts(job: Job, active: Job) {
    if (job.input.resumeKey && job.input.resumeKey === active.input.resumeKey) return true;
    return overlaps(job.lockPaths, active.projectLock ? [active.projectDir] : active.lockPaths);
  }

  private lockProject(job: Job): Promise<void> {
    if (job.signal.signal.aborted || job.lockPaths.some(path => inside(path, job.projectDir))) return Promise.resolve();
    return new Promise(resolve => {
      // Drop narrower claims while waiting so another routed Worker can widen its claim and finish.
      job.lockPaths = [];
      job.projectLock = resolve;
      this.pump();
    });
  }

  private async execute(job: Job) {
    let result: TaskResult;
    try {
      result = await job.run(job.task, job.input, job.signal.signal, patch => {
        if (!job.signal.signal.aborted) this.publish(job, patch);
      }, () => this.lockProject(job));
    } catch (error) {
      result = terminal('failed', '执行失败。', errorText(error));
    }
    if (job.signal.signal.aborted) {
      result = { ...result, status: 'cancelled', summary: '任务已取消。', error: undefined };
    }
    this.active.delete(job);
    this.finish(job, result);
    this.pump();
  }
}
