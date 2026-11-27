import { randomUUID } from 'node:crypto';
import type { Approval } from '../shared/types.js';
import { InputError } from './validation.js';

export class Approvals {
  private readonly pending = new Map<string, {
    sessionId: string; approval: Approval; finish: (value?: string) => void;
  }>();

  constructor(private readonly changed: (sessionId: string) => void) {}

  list(sessionId: string): Approval[] {
    return [...this.pending.values()].filter(entry => entry.sessionId === sessionId).map(entry => entry.approval);
  }

  ask(sessionId: string, details: Omit<Approval, 'id'>, signal: AbortSignal): Promise<string | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    const approval = { ...details, id: randomUUID() };
    return new Promise(resolve => {
      const cancel = () => finish();
      const finish = (value?: string) => {
        this.pending.delete(approval.id);
        signal.removeEventListener('abort', cancel);
        resolve(value);
        this.changed(sessionId);
      };
      this.pending.set(approval.id, { sessionId, approval, finish });
      signal.addEventListener('abort', cancel, { once: true });
      this.changed(sessionId);
    });
  }

  answer(sessionId: string, id: string, value?: string) {
    const entry = this.pending.get(id);
    if (!entry || entry.sessionId !== sessionId) throw new InputError('审批请求已结束。', 404);
    if (value !== undefined && entry.approval.type === 'choice'
      && !entry.approval.options?.some(option => option.value === value)) throw new InputError('审批选项无效。');
    entry.finish(value);
  }
}
