import { computed, defineComponent, nextTick, ref, watch, type PropType } from 'vue';
import type { ApprovalMode, Attachment, Project, SessionDetail } from '../shared/types.js';
import { clock } from './api.js';
import MarkdownReply from './markdown-reply.js';
import template from './chat.html?raw';

export default defineComponent({
  template,
  components: { MarkdownReply },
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
  setup(props) {
    const scroll = ref<HTMLElement>();
    const fileInput = ref<HTMLInputElement>();
    const busy = computed(() => props.detail?.session.status === 'running');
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
    function parts(text: string) {
      return text.split('```').map((body, index) => {
        if (index % 2 === 0) return { text: body, language: '', code: false };
        const end = body.indexOf('\n');
        return { text: end === -1 ? body : body.slice(end + 1), language: end === -1 ? '' : body.slice(0, end), code: true };
      }).filter(part => part.text || part.language);
    }
    return { scroll, fileInput, busy, clock, parts };
  },
});
