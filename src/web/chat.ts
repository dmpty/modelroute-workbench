import { computed, defineComponent, nextTick, ref, watch, type PropType } from 'vue';
import type { ApprovalMode, Attachment, Project, SessionDetail } from '../shared/types.js';
import { thinkingLabels } from '../shared/model-options.js';
import { clock } from './api.js';
import Icon from './icons.js';
import MarkdownReply from './markdown-reply.js';
import template from './chat.html?raw';

const modes = [
  { id: 'ask', label: '请求批准', icon: 'shield', description: '文件写入和命令在工作台逐条审批。' },
  { id: 'assist', label: '帮我批准', icon: 'shield-check', description: '自动批准明确范围内的编辑，命令仍需审批。' },
  { id: 'full', label: '完整权限', icon: 'zap', description: '工具无需逐条批准，Devin 切到 Bypass。' },
] as const;

export default defineComponent({
  template,
  components: { Icon, MarkdownReply },
  props: {
    project: Object as PropType<Project>,
    detail: Object as PropType<SessionDetail>,
    ready: Boolean,
    sending: Boolean,
    attachments: { type: Array as PropType<Attachment[]>, required: true },
    uploading: Boolean,
    modelValue: { type: String, required: true },
    approvalMode: { type: String as PropType<ApprovalMode>, required: true },
  },
  emits: ['update:modelValue', 'update:approvalMode', 'attach', 'remove', 'send', 'cancel', 'project', 'session', 'routing'],
  setup(props, { emit }) {
    const scroll = ref<HTMLElement>();
    const fileInput = ref<HTMLInputElement>();
    const input = ref<HTMLTextAreaElement>();
    const permission = ref<HTMLElement>();
    const permissionTrigger = ref<HTMLButtonElement>();
    const permissionMenu = ref<HTMLElement>();
    const permissionOpen = ref(false);
    const busy = computed(() => props.detail?.session.status === 'running');
    const currentMode = computed(() => modes.find(mode => mode.id === props.approvalMode) ?? modes[0]);
    watch(() => [props.detail?.session.id, props.detail?.messages.at(-1)?.text.length], async () => {
      const element = scroll.value;
      if (!element || element.scrollHeight - element.clientHeight - element.scrollTop > 140) return;
      await nextTick();
      element.scrollTop = element.scrollHeight;
    });
    watch(() => props.detail?.session.id, async () => {
      await nextTick();
      if (scroll.value) scroll.value.scrollTop = scroll.value.scrollHeight;
    });
    watch(() => props.modelValue, () => nextTick(grow));
    watch(busy, value => { if (value) permissionOpen.value = false; });
    function grow() {
      const element = input.value;
      if (!element) return;
      element.style.height = 'auto';
      element.style.height = Math.min(element.scrollHeight + 2, window.innerHeight * 0.4) + 'px';
    }
    function parts(text: string) {
      return text.split('```').map((body, index) => {
        if (index % 2 === 0) return { text: body, language: '', code: false };
        const end = body.indexOf('\n');
        return { text: end === -1 ? body : body.slice(end + 1), language: end === -1 ? '' : body.slice(0, end), code: true };
      }).filter(part => part.text || part.language);
    }
    const menuItems = () => [...(permissionMenu.value?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])];
    async function togglePermission() {
      permissionOpen.value = !permissionOpen.value;
      if (!permissionOpen.value) return;
      await nextTick();
      (menuItems().find(item => item.getAttribute('aria-checked') === 'true') ?? menuItems()[0])?.focus();
    }
    function closePermission(focus = true) {
      permissionOpen.value = false;
      if (focus) permissionTrigger.value?.focus();
    }
    function chooseMode(mode: ApprovalMode) {
      emit('update:approvalMode', mode);
      closePermission();
    }
    function leavePermission(event: FocusEvent) {
      if (!permission.value?.contains(event.relatedTarget as Node | null)) closePermission(false);
    }
    function permissionKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && permissionOpen.value) {
        event.preventDefault();
        closePermission();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      if (!permissionOpen.value) { void togglePermission(); return; }
      const items = menuItems();
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      const down = event.key === 'ArrowDown';
      items[index < 0 ? (down ? 0 : items.length - 1) : (index + (down ? 1 : items.length - 1)) % items.length]?.focus();
    }
    return {
      scroll, fileInput, input, busy, clock, parts, thinkingLabels, grow, modes, currentMode,
      permission, permissionTrigger, permissionMenu, permissionOpen, togglePermission, chooseMode, leavePermission, permissionKey,
    };
  },
});
