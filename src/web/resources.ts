import { computed, defineComponent, onBeforeUnmount, ref, watch, type PropType } from 'vue';
import type { ResourceInventory, ResourceSource } from '../shared/resources.js';
import type { Project } from '../shared/types.js';
import { request } from './api.js';
import Icon from './icons.js';
import template from './resources.html?raw';

const sourceLabels: Record<ResourceSource, string> = {
  builtin: '内置', user: '用户', project: '项目', 'user-package': '用户包', 'project-package': '项目包',
  'project-override': '用户配置 · 项目覆盖', native: 'Devin 原生',
};
const transportLabels = { stdio: 'stdio', http: 'HTTP', sse: 'SSE' };

export default defineComponent({
  template,
  components: { Icon },
  props: { project: Object as PropType<Project> },
  setup(props) {
    const inventory = ref<ResourceInventory>();
    const loading = ref(false);
    const error = ref('');
    let pending: AbortController | undefined;

    async function load() {
      pending?.abort();
      const id = props.project?.id;
      if (!id) { loading.value = false; error.value = ''; return; }
      const attempt = new AbortController();
      pending = attempt;
      loading.value = true;
      error.value = '';
      try {
        const next = await request<ResourceInventory>('/projects/' + encodeURIComponent(id) + '/resources', {
          signal: attempt.signal,
        });
        if (!attempt.signal.aborted) inventory.value = next;
      } catch (reason) {
        if (!attempt.signal.aborted) error.value = reason instanceof Error ? reason.message : '读取资源失败。';
      } finally {
        if (pending === attempt) {
          pending = undefined;
          loading.value = false;
        }
      }
    }

    watch(() => props.project?.id, () => {
      inventory.value = undefined;
      void load();
    }, { immediate: true });
    onBeforeUnmount(() => pending?.abort());

    const runtimes = computed(() => {
      if (!inventory.value) return [];
      const { pi, devin } = inventory.value;
      return [
        {
          id: 'pi', title: 'Pi', caption: '本地配置与已安装包',
          skills: pi.skills, mcp: pi.mcp,
          roles: [
            { name: 'Master', text: 'dispatch_tasks 分发任务 · 原生 MCP 停用' },
            { name: 'Router', text: '隔离运行 · Skills 与 MCP 停用' },
            { name: 'Worker', text: '支持工具的模型使用原生 Skills 与 MCP' },
          ],
          trustRestricted: pi.projectTrusted === false,
          mcpDisabled: pi.mcpExtensionEnabled === false,
          masterMcp: undefined,
        },
        {
          id: 'devin', title: 'Devin ACP', caption: '所选项目的 Devin CLI 清单',
          skills: devin.skills, mcp: devin.mcp,
          roles: [
            { name: 'Master', text: '原生 Skills 与 MCP · 注入任务分发服务' },
            { name: 'Router', text: '在隔离目录运行 summarizer' },
            { name: 'Worker', text: '原生 Skills 与 MCP' },
          ],
          trustRestricted: false,
          mcpDisabled: false,
          masterMcp: devin.masterMcp,
        },
      ];
    });

    return { error, loading, load, runtimes, sourceLabels, transportLabels };
  },
});
