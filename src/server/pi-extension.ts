import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { bridgeFromEnv, dispatch } from './bridge.js';
import { dispatchDescription, dispatchName, dispatchSchema } from './task-tool.js';
import { allowsFileWrite, hasWholeProjectScope } from './validation.js';

const readTools = new Set(['read', 'grep', 'find', 'ls', 'tool_search', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']);

export default function extension(pi: ExtensionAPI) {
  if (process.env.MODELROUTE_WORKBENCH_ROLE === 'master') {
    pi.registerTool({
      name: dispatchName,
      label: '分发任务',
      description: dispatchDescription,
      parameters: dispatchSchema,
      async execute(_id, parameters, signal) {
        const result = await dispatch(bridgeFromEnv(), parameters, signal);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
      },
    });
  }
  if (process.env.MODELROUTE_WORKBENCH_ROLE !== 'worker') return;

  const writes = JSON.parse(process.env.MODELROUTE_WORKBENCH_WRITE_SCOPE || 'null') as string[] | null;
  const approvalMode = process.env.MODELROUTE_WORKBENCH_APPROVAL_MODE;
  pi.on('tool_call', async (event, ctx) => {
    if (readTools.has(event.toolName)) return;
    const input = event.input as Record<string, unknown>;
    if (writes && !writes.length) return { block: true, reason: '此任务声明为只读。' };
    const fileEdit = event.toolName === 'write' || event.toolName === 'edit';
    if (fileEdit) {
      if (typeof input.path !== 'string' || !allowsFileWrite(ctx.cwd, writes ?? undefined, input.path)) {
        return { block: true, reason: '此文件未包含在任务声明的写入范围内。' };
      }
    } else if (!hasWholeProjectScope(writes ?? undefined)) {
      return { block: true, reason: '命令或此工具的写入范围无法预判。请通过项目独占任务执行。' };
    }
    if (approvalMode === 'full' || (approvalMode === 'assist' && fileEdit && !hasWholeProjectScope(writes ?? undefined))) return;
    const detail = typeof input.command === 'string' ? input.command : (input.path || event.toolName);
    if (!await ctx.ui.confirm('允许执行 ' + event.toolName, String(detail))) {
      return { block: true, reason: '用户未批准此工具操作。' };
    }
  });
}
