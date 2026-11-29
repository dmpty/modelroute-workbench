export type ModelKind = 'pi' | 'devin' | 'script';
export type Role = 'master' | 'router' | 'worker';
export type ApprovalMode = 'ask' | 'assist' | 'full';

export interface FusionOption {
  leadId: string;
  leadLabel: string;
  sidekickId: string;
  sidekickLabel: string;
}

export interface Model {
  id: string;
  kind: ModelKind;
  provider: string;
  modelId: string;
  label: string;
  roles: Role[];
  available: boolean;
  enabled?: boolean;
  thinkingLevels?: string[];
  fusion?: FusionOption;
  fusionConfigured?: boolean;
  image?: boolean;
  toolCalling?: boolean;
}

export interface Routing {
  masterId: string;
  masterThinkingLevel?: string;
  routerId: string;
  routerThinkingLevel?: string;
  defaultWorkerId: string;
  defaultWorkerThinkingLevel?: string;
  rules: { description: string; modelId: string; thinkingLevel?: string }[];
}

export interface Project {
  id: string;
  name: string;
  directory: string;
  createdAt: string;
}

export interface Session {
  id: string;
  projectId: string;
  master: Model;
  thinkingLevel?: string;
  title: string;
  status: 'idle' | 'running';
  approvalMode?: ApprovalMode;
  updatedAt: string;
}

export interface TrashProject {
  project: Project;
  trashed: boolean;
  sessions: Session[];
}

export interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  attachments: Attachment[];
  status: 'streaming' | 'done' | 'failed' | 'cancelled';
  createdAt: string;
  process?: { thinking?: string; activity: Activity[]; activityCount?: number };
}

export type TaskState = 'waiting' | 'routing' | 'running' | 'cancelling'
  | 'succeeded' | 'failed' | 'cancelled' | 'skipped';

export interface Artifact {
  path: string;
  name: string;
  kind: 'image' | 'video' | 'file';
}

export interface TaskResult {
  status: 'succeeded' | 'failed' | 'cancelled' | 'skipped';
  summary: string;
  files: string[];
  artifacts: Artifact[];
  error?: string;
}

export interface Activity {
  kind: 'tool' | 'info' | 'warning';
  title: string;
  detail?: string;
  at: string;
}

export interface Task {
  id: string;
  sessionId: string;
  batchId: string;
  key: string;
  title: string;
  prompt: string;
  dependsOn: string[];
  writes?: string[];
  state: TaskState;
  model?: Model;
  thinkingLevel?: string;
  current?: string;
  percent?: number;
  activity: Activity[];
  activityCount?: number;
  result?: TaskResult;
  createdAt: string;
  updatedAt: string;
}

export interface Approval {
  id: string;
  taskId?: string;
  title: string;
  detail?: string;
  type: 'choice' | 'input';
  options?: { value: string; label: string }[];
}

export interface SessionDetail {
  session: Session;
  messages: Message[];
  tasks: Task[];
  approvals: Approval[];
  activity: Activity[];
}

export interface ScriptInfo {
  id: string;
  name: string;
  directory: string;
  enabled: boolean;
  builtIn: boolean;
  credentials: { name: string; label: string; configured: boolean }[];
  models: { id: string; label: string; description: string; remoteModel?: string; configurable: boolean }[];
}

export interface ProviderInfo {
  id: string;
  label: string;
  configured: boolean;
  oauth: boolean;
  custom: boolean;
}

export interface AuthFlow {
  id: string;
  status: 'pending' | 'succeeded' | 'failed' | 'cancelled';
  message: string;
  url?: string;
  code?: string;
  input?: { message: string; options?: { id: string; label: string }[] };
}

export interface ModelSettings {
  models: Model[];
  providers: ProviderInfo[];
  scripts: ScriptInfo[];
  devin: { available: boolean; signedIn: boolean; message: string };
  piError?: string;
}

export const busyTaskStates: TaskState[] = ['waiting', 'routing', 'running', 'cancelling'];
export const attachmentLimit = 18 * 1024 * 1024;
export const totalAttachmentLimit = 22 * 1024 * 1024;
