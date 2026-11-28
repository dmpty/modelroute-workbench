import { computed, defineComponent, nextTick, ref, useId, watch, type PropType } from 'vue';
import type { Model } from '../shared/types.js';
import { filterModels, thinkingLabels } from '../shared/model-options.js';
import { providerNames, request } from './api.js';
import Icon from './icons.js';
import template from './model-picker.html?raw';

export default defineComponent({
  template,
  components: { Icon },
  props: {
    modelValue: { type: String, required: true },
    label: { type: String, required: true },
    options: { type: Array as PropType<Model[]>, required: true },
    selectedModel: Object as PropType<Model>,
    thinkingLevel: String,
  },
  emits: ['update:modelValue', 'update:thinkingLevel'],
  setup(props, { emit }) {
    const opened = ref(false);
    const query = ref('');
    const cursor = ref(-1);
    const menu = ref<HTMLElement>();
    const readLevels = ref<string[]>();
    const levelStatus = ref<'loading' | 'error'>();
    const retry = ref(0);
    const listId = useId();
    const choices = computed(() => filterModels(props.options, query.value));
    const selected = computed(() => props.selectedModel?.id === props.modelValue ? props.selectedModel
      : props.options.find(model => model.id === props.modelValue));
    const levels = computed(() => selected.value?.thinkingLevels ?? readLevels.value ?? []);
    const nativeModel = computed(() => selected.value?.kind === 'devin' && selected.value.available
      && selected.value.enabled !== false && selected.value.thinkingLevels === undefined ? selected.value.id : '');
    watch([nativeModel, retry], async ([id], _previous, onCleanup) => {
      readLevels.value = undefined;
      levelStatus.value = undefined;
      if (!id) return;
      const attempt = new AbortController();
      onCleanup(() => attempt.abort());
      levelStatus.value = 'loading';
      try {
        const result = await request<{ levels: string[] }>('/models/thinking?id=' + encodeURIComponent(id), { signal: attempt.signal });
        if (!attempt.signal.aborted) {
          readLevels.value = result.levels;
          levelStatus.value = undefined;
        }
      } catch {
        if (!attempt.signal.aborted) levelStatus.value = 'error';
      }
    }, { immediate: true });
    const display = computed(() => selected.value
      ? selected.value.label + ' · ' + selected.value.provider
        + (selected.value.enabled === false ? '（已停用）' : !selected.value.available ? '（不可用）' : '')
      : props.modelValue ? props.modelValue + '（不可用）' : '');

    function open() {
      if (opened.value) return;
      query.value = '';
      cursor.value = -1;
      opened.value = true;
    }

    function close() {
      opened.value = false;
      query.value = '';
      cursor.value = -1;
    }

    function search(value: string) {
      open();
      query.value = value;
      cursor.value = choices.value.length ? 0 : -1;
    }

    function choose(model: Model) {
      if (props.modelValue !== model.id) {
        emit('update:modelValue', model.id);
        emit('update:thinkingLevel', undefined);
      }
      close();
    }

    function keydown(event: KeyboardEvent) {
      if (event.isComposing) return;
      if (event.key === 'Escape' && opened.value) {
        event.preventDefault();
        close();
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        if (opened.value) {
          const choice = choices.value[cursor.value];
          if (choice) choose(choice);
        } else open();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      open();
      const count = choices.value.length;
      if (!count) return;
      cursor.value = cursor.value < 0 ? (event.key === 'ArrowDown' ? 0 : count - 1)
        : (cursor.value + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
      void nextTick(() => menu.value?.children[cursor.value]?.scrollIntoView({ block: 'nearest' }));
    }

    return {
      opened, query, cursor, menu, listId, choices, selected, levels, levelStatus, retry, display, providerNames, thinkingLabels,
      open, close, search, choose, keydown,
    };
  },
});
