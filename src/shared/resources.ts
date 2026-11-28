export type ResourceSource = 'builtin' | 'user' | 'project' | 'user-package' | 'project-package'
  | 'project-override' | 'native';

export interface SkillResource {
  name: string;
  source: ResourceSource;
  access?: 'explicit' | 'invalid';
}

export interface McpResource {
  name: string;
  source: ResourceSource;
  enabled: boolean;
  transport?: 'stdio' | 'http' | 'sse';
}

export interface ResourceList<T> {
  items: T[];
  state: 'ready' | 'partial' | 'unavailable';
}

export interface RuntimeResources {
  skills: ResourceList<SkillResource>;
  mcp: ResourceList<McpResource>;
}

export interface ResourceInventory {
  pi: RuntimeResources & { projectTrusted?: boolean; mcpExtensionEnabled?: boolean };
  devin: RuntimeResources & { masterMcp: McpResource };
}
