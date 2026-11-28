import type { Model, Routing } from './types.js';

export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const thinkingLabels: Record<string, string> = {
  off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高',
};

export function workerChoices(routing: Routing) {
  const fallback = {
    id: routing.defaultWorkerId, modelId: routing.defaultWorkerId, thinkingLevel: routing.defaultWorkerThinkingLevel,
  };
  const choices = new Map([[fallback.id, fallback]]);
  const rules = routing.rules.map(rule => {
    const primary = choices.get(rule.modelId);
    const id = primary && primary.thinkingLevel !== rule.thinkingLevel
      ? rule.modelId + '#thinking=' + (rule.thinkingLevel ?? 'default') : rule.modelId;
    choices.set(id, { id, modelId: rule.modelId, thinkingLevel: rule.thinkingLevel });
    return { ...rule, id };
  });
  return { fallback, rules, choices: [...choices.values()] };
}

const byName = new Intl.Collator('zh-CN', { sensitivity: 'base', numeric: true });
const searchable = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

export function filterModels(models: Model[], query: string): Model[] {
  const terms = searchable(query).trim().split(/\s+/).filter(Boolean);
  return models.filter(model => {
    if (!terms.length) return true;
    const text = searchable([model.label, model.provider, model.modelId, model.id, model.kind].join(' '));
    return terms.every(term => text.includes(term));
  }).sort((a, b) => byName.compare(a.label, b.label) || byName.compare(a.provider, b.provider) || a.id.localeCompare(b.id));
}
