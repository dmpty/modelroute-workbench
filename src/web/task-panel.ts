import { computed, defineComponent, reactive, type PropType } from 'vue';
import { busyTaskStates, type SessionDetail, type TaskState } from '../shared/types.js';
import { clock, providerNames } from './api.js';
import MarkdownReply from './markdown-reply.js';
import template from './task-panel.html?raw';

const labels: Record<TaskState, string> = {
  waiting: '等待', routing: '路由中', running: '执行中', cancelling: '取消中',
  succeeded: '已完成', failed: '失败', cancelled: '已取消', skipped: '已跳过',
};

export default defineComponent({
  template,
  components: { MarkdownReply },
  props: { detail: Object as PropType<SessionDetail> },
  emits: ['cancel', 'approve'],
  setup(props) {
    const tasks = computed(() => [...(props.detail?.tasks ?? [])].reverse());
    const active = computed(() => tasks.value.filter(task => busyTaskStates.includes(task.state)).length);
    const values = reactive<Record<string, string>>({});
    const artifactUrl = (id: string, index: number) => '/api/tasks/' + id + '/artifacts/' + index;
    return { tasks, active, labels, clock, values, artifactUrl, busyTaskStates, providerNames };
  },
});
