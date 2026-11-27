export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api' + path, init);
  if (!response.ok) {
    const detail = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(detail.error || '请求失败（' + response.status + '）');
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export function submit<T>(path: string, method: 'POST' | 'PUT' | 'DELETE', value?: unknown): Promise<T> {
  return request<T>(path, {
    method,
    ...(value === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }),
  });
}

export const clock = (date: string) => new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', hour12: false,
}).format(new Date(date));

export const providerNames = { pi: 'Pi', devin: 'Devin', script: '脚本' };
