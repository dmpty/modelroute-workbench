import { computed, defineComponent, reactive, type PropType } from 'vue';
import { busyTaskStates, type SessionDetail, type TaskState } from '../shared/types.js';
import { thinkingLabels } from '../shared/model-options.js';
import { clock, providerNames } from './api.js';
import Icon from './icons.js';
import MarkdownReply from './markdown-reply.js';
import template from './task-panel.html?raw';

const labels: Record<TaskState, string> = {
  waiting: '等待', routing: '路由中', running: '执行中', cancelling: '取消中',
  succeeded: '已完成', failed: '失败', cancelled: '已取消', skipped: '已跳过',
};
const stateIcons: Record<TaskState, string> = {
  waiting: 'state-waiting', routing: 'state-running', running: 'state-running', cancelling: 'state-running',
  succeeded: 'state-succeeded', failed: 'state-failed', cancelled: 'state-cancelled', skipped: 'state-skipped',
};
const tone = (option: { value: string; label: string }) => {
  const text = option.value + ' ' + option.label;
  return /reject|deny|拒绝/i.test(text) ? 'danger' : /allow|approve|批准|允许/i.test(text) ? 'confirm' : '';
};

export default defineComponent({
  template,
  components: { Icon, MarkdownReply },
  props: { detail: Object as PropType<SessionDetail> },
  emits: ['cancel', 'approve', 'close'],
  setup(props) {
    const tasks = computed(() => [...(props.detail?.tasks ?? [])].reverse());
    const active = computed(() => tasks.value.filter(task => busyTaskStates.includes(task.state)).length);
    const values = reactive<Record<string, string>>({});
    const artifactUrl = (id: string, index: number) => '/api/tasks/' + id + '/artifacts/' + index;
    return { tasks, active, labels, stateIcons, tone, clock, values, artifactUrl, busyTaskStates, providerNames, thinkingLabels };
  },
});
