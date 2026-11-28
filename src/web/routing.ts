import { computed, defineComponent, reactive, ref, watch, type PropType } from 'vue';
import type { Model, Role, Routing } from '../shared/types.js';
import { submit } from './api.js';
import Icon from './icons.js';
import ModelPicker from './model-picker.js';
import template from './routing.html?raw';

export default defineComponent({
  template,
  components: { Icon, ModelPicker },
  props: {
    value: { type: Object as PropType<Routing>, required: true },
    models: { type: Array as PropType<Model[]>, required: true },
  },
  emits: ['saved', 'models', 'error'],
  setup(props, { emit }) {
    const copied = (): Routing => ({
      ...props.value,
      masterThinkingLevel: props.value.masterThinkingLevel,
      routerThinkingLevel: props.value.routerThinkingLevel,
      defaultWorkerThinkingLevel: props.value.defaultWorkerThinkingLevel,
      rules: props.value.rules.map(rule => ({ ...rule })),
    });
    const form = reactive<Routing>(copied());
    const saved = ref(false);
    const saving = ref(false);
    watch(() => JSON.stringify(props.value), () => Object.assign(form, copied()));
    watch(() => JSON.stringify(form), () => { saved.value = false; });
    const roles = [
      { role: 'master', key: 'masterId', level: 'masterThinkingLevel', label: '主对话', description: '理解需求、分发任务并汇总结果。' },
      { role: 'router', key: 'routerId', level: 'routerThinkingLevel', label: '路由判断', description: '根据规则为每个任务选择模型。' },
      { role: 'worker', key: 'defaultWorkerId', level: 'defaultWorkerThinkingLevel', label: '默认执行', description: '规则未匹配或路由不可用时执行。' },
    ] as const;
    const available = computed(() => props.models.filter(model => model.available && model.enabled !== false));
    const selected = (id: string) => props.models.find(model => model.id === id);
    const options = (role: Role) => available.value.filter(model => model.roles.includes(role));
    const canSave = computed(() => {
      const hasOption = (role: Role, id: string) => options(role).some(model => model.id === id);
      return roles.every(field => hasOption(field.role, form[field.key])
        || (form[field.key] && form[field.key] === props.value[field.key] && form[field.level] === props.value[field.level]))
        && form.rules.every(rule => hasOption('worker', rule.modelId)
          || props.value.rules.some(old => old.modelId === rule.modelId && old.thinkingLevel === rule.thinkingLevel));
    });
    async function save() {
      saving.value = true;
      try {
        const routing = await submit<Routing>('/routing', 'PUT', form);
        emit('saved', routing);
        saved.value = true;
      } catch (error) { emit('error', String((error as Error).message)); }
      finally { saving.value = false; }
    }
    return { form, roles, options, selected, canSave, save, saved, saving };
  },
});
