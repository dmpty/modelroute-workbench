import type { Bridge } from './agent.js';

export const routerMcpName = 'modelroute-workbench-router';
export const bridgeUrlEnv = 'MODELROUTE_WORKBENCH_BRIDGE_URL';
export const bridgeTokenEnv = 'MODELROUTE_WORKBENCH_BRIDGE_TOKEN';

export function bridgeFromEnv(): Bridge {
  const url = process.env[bridgeUrlEnv];
  const token = process.env[bridgeTokenEnv];
  if (!url || !token) throw new Error('Master 的任务分发通道不可用。');
  return { url, token };
}

export async function dispatch(bridge: Bridge, body: unknown, signal?: AbortSignal) {
  const response = await fetch(bridge.url, {
    method: 'POST', signal, redirect: 'error',
    headers: { authorization: 'Bearer ' + bridge.token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json() as { error?: string; tasks?: unknown[] };
  if (!response.ok) throw new Error(result.error || '任务分发失败。');
  return result;
}
