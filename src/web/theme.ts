import { defineComponent, nextTick, ref } from 'vue';
import Icon from './icons.js';

export type ThemePreference = 'light' | 'system' | 'dark';

const storageKey = 'modelroute-workbench.theme';
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
const stored = localStorage.getItem(storageKey);
const preference = ref<ThemePreference>(stored === 'light' || stored === 'dark' ? stored : 'system');

function apply() {
  const resolved = preference.value === 'system' ? (darkQuery.matches ? 'dark' : 'light') : preference.value;
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themePreference = preference.value;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', resolved === 'dark' ? '#0c0e13' : '#f2f3f6');
}

function setTheme(next: ThemePreference) {
  if (next === preference.value) return;
  const update = async () => {
    preference.value = next;
    if (next === 'system') localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, next);
    apply();
    await nextTick();
  };
  if (motionQuery.matches || !('startViewTransition' in document)) void update();
  else document.startViewTransition(update);
}

apply();
darkQuery.addEventListener('change', apply);

const options = [
  { id: 'light', label: '浅色', icon: 'sun' },
  { id: 'system', label: '跟随系统', icon: 'monitor' },
  { id: 'dark', label: '深色', icon: 'moon' },
] as const;

export const ThemeSwitch = defineComponent({
  components: { Icon },
  template: `<div class="theme-switch" role="group" aria-label="外观">
    <button v-for="option in options" :key="option.id" type="button" :title="option.label" :aria-label="option.label"
      :aria-pressed="preference === option.id" @click="setTheme(option.id)"><Icon :name="option.icon" :size="15" /></button>
  </div>`,
  setup: () => ({ options, preference, setTheme }),
});
