import { bridgeFromEnv, dispatch, routerMcpName } from './bridge.js';
import { jsonLines } from './process.js';
import { dispatchName, dispatchDescription, dispatchSchema } from './task-tool.js';
import { errorText } from './validation.js';

const versions = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);

jsonLines(process.stdin, record => {
  if (!Object.hasOwn(record, 'id')) return;
  void respond();
  async function respond() {
    const write = (value: object) => process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: record.id, ...value }) + '\n',
    );
    let result: unknown;
    switch (record.method) {
      case 'initialize':
        result = {
          protocolVersion: versions.has(record.params?.protocolVersion) ? record.params.protocolVersion : '2025-11-25',
          serverInfo: { name: routerMcpName, version: '0.1.0' },
          capabilities: { tools: {} },
        };
        break;
      case 'ping':
        result = {};
        break;
      case 'tools/list':
        result = { tools: [{ name: dispatchName, description: dispatchDescription, inputSchema: dispatchSchema }] };
        break;
      case 'tools/call':
        try {
          if (record.params?.name !== dispatchName) throw new Error('未知分发工具。');
          const value = await dispatch(bridgeFromEnv(), record.params.arguments);
          result = { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
        } catch (error) {
          result = { content: [{ type: 'text', text: errorText(error) }], isError: true };
        }
        break;
      default:
        write({ error: { code: -32601, message: 'Method not found' } });
        return;
    }
    write({ result });
  }
});
