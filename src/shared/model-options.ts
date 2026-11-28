import type { Model } from './types.js';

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
