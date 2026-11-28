import DOMPurify from 'dompurify';
import { computed, defineComponent } from 'vue';
import { renderReply } from '../shared/reply-markdown.js';

export default defineComponent({
  template: '<div class="markdown-reply" v-html="html"></div>',
  props: {
    text: { type: String, required: true },
    sessionId: { type: String, required: true },
  },
  setup(props) {
    const html = computed(() => DOMPurify.sanitize(renderReply(props.text, props.sessionId), {
      USE_PROFILES: { html: true },
      ADD_ATTR: ['target', 'decoding', 'referrerpolicy'],
    }));
    return { html };
  },
});
