import type { Activity, Approval, ApprovalMode, Model, Role } from '../shared/types.js';
import { routerMcpName } from './bridge.js';
import type { StoredAttachment } from './store.js';

export interface AgentHooks {
  text(delta: string): void;
  thinking?(delta: string): void;
  activity(kind: Activity['kind'], title: string, detail?: string): void;
  handle(id: string): void;
  approve(details: Omit<Approval, 'id'>, signal?: AbortSignal): Promise<string | undefined>;
}

export interface Bridge {
  url: string;
  token: string;
}

export interface RunAgent {
  role: Role;
  approvalMode: ApprovalMode;
  model: Model;
  thinkingLevel?: string;
  cwd: string;
  id: string;
  handle?: string;
  prompt: string;
  system?: string;
  bridge?: Bridge;
  attachments: StoredAttachment[];
  writes?: string[];
  signal: AbortSignal;
  hooks: AgentHooks;
}

export interface AgentResult {
  text: string;
  files: string[];
}

export interface Agent {
  run(request: RunAgent): Promise<AgentResult>;
}

export const masterPrompt = 'You are the Master for the user’s local project. Continue the conversation in the user’s language. '
  + `For concrete work, use the dispatch_tasks tool (also available from the ${routerMcpName} MCP server). `
  + 'Use self-contained task text, declare project-relative write paths for independent tasks, and say what must be verified. '
  + 'Omit writes for shell command tasks or tools with unknown write effects so they can take an exclusive project lock. '
  + 'Put dependencies between tasks that need earlier output or touch the same area. Use only attachment IDs provided in the conversation. '
  + 'Use the returned results to decide whether to dispatch follow-up work, and only report actions and results that occurred.';

export function attachmentNote(attachments: StoredAttachment[], includePaths: boolean): string {
  if (!attachments.length) return '';
  return '\n\n附件\n' + attachments.map(item =>
    '- ' + item.name + ' (ID ' + item.id + ')' + (includePaths ? ' · ' + item.path : ''),
  ).join('\n');
}
