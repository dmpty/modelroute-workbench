import { computed, defineComponent, nextTick, ref, useId, type PropType } from 'vue';
import type { Model } from '../shared/types.js';
import { filterModels } from '../shared/model-options.js';
import { providerNames } from './api.js';
import template from './model-picker.html?raw';

export default defineComponent({
  template,
  props: {
    modelValue: { type: String, required: true },
    label: { type: String, required: true },
    options: { type: Array as PropType<Model[]>, required: true },
  },
  emits: ['update:modelValue'],
  setup(props, { emit }) {
    const opened = ref(false);
    const query = ref('');
    const cursor = ref(-1);
    const menu = ref<HTMLElement>();
    const listId = useId();
    const choices = computed(() => filterModels(props.options, query.value));
    const selected = computed(() => props.options.find(model => model.id === props.modelValue));
    const display = computed(() => selected.value
      ? selected.value.label + ' · ' + selected.value.provider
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
      emit('update:modelValue', model.id);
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

    return { opened, query, cursor, menu, listId, choices, display, providerNames, open, close, search, choose, keydown };
  },
});
