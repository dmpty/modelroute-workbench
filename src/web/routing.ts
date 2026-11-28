import { computed, defineComponent, reactive, ref, watch, type PropType } from 'vue';
import type { Model, Role, Routing } from '../shared/types.js';
import { submit } from './api.js';
import ModelPicker from './model-picker.js';
import template from './routing.html?raw';

export default defineComponent({
  template,
  components: { ModelPicker },
  props: {
    value: { type: Object as PropType<Routing>, required: true },
    models: { type: Array as PropType<Model[]>, required: true },
  },
  emits: ['saved', 'models', 'error'],
  setup(props, { emit }) {
    const copied = () => JSON.parse(JSON.stringify(props.value)) as Routing;
    const form = reactive<Routing>(copied());
    const saved = ref(false);
    const saving = ref(false);
    watch(() => JSON.stringify(props.value), () => Object.assign(form, copied()));
    watch(() => JSON.stringify(form), () => { saved.value = false; });
    const roles = [
      { role: 'master', key: 'masterId', label: '主对话', description: '理解需求、分发任务并汇总结果。' },
      { role: 'router', key: 'routerId', label: '路由判断', description: '根据规则为每个任务选择模型。' },
      { role: 'worker', key: 'defaultWorkerId', label: '默认执行', description: '规则未匹配或路由不可用时执行。' },
    ] as const;
    const available = computed(() => props.models.filter(model => model.available));
    const options = (role: Role) => available.value.filter(model => model.roles.includes(role));
    const canSave = computed(() => {
      const hasOption = (role: Role, id: string) => options(role).some(model => model.id === id);
      return roles.every(field => hasOption(field.role, form[field.key]))
        && form.rules.every(rule => hasOption('worker', rule.modelId));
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
    return { form, roles, options, canSave, save, saved, saving };
  },
});
