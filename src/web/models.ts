import { computed, defineComponent, onBeforeUnmount, reactive, ref, watch, type PropType } from 'vue';
import type { AuthFlow, Model, ModelSettings } from '../shared/types.js';
import { filterModels } from '../shared/model-options.js';
import { request, submit } from './api.js';
import Icon from './icons.js';
import template from './models.html?raw';

const apiTypes = [
  { id: 'openai-completions', label: 'OpenAI Chat Completions' },
  { id: 'openai-responses', label: 'OpenAI Responses' },
  { id: 'anthropic-messages', label: 'Anthropic Messages' },
  { id: 'google-generative-ai', label: 'Google Generative AI' },
];

export default defineComponent({
  template,
  components: { Icon },
  props: { catalog: { type: Object as PropType<ModelSettings>, required: true } },
  emits: ['refresh', 'error'],
  setup(props, { emit }) {
    const working = ref(false);
    const status = ref('');
    const provider = ref('');
    const key = ref('');
    const filter = ref('');
    const showUnavailable = ref(false);
    const flow = ref<AuthFlow>();
    const authInput = ref('');
    const scriptDirectory = ref('');
    const trusted = ref(false);
    const fusionLead = ref('');
    const fusionId = ref('');
    const fusionName = ref('');
    const credentials = reactive<Record<string, string>>({});
    const modelInputs = reactive<Record<string, string>>({});
    const draft = reactive({
      provider: '', baseUrl: '', api: 'openai-completions', modelId: '', name: '', apiKey: '',
      contextWindow: 32768, maxTokens: 4096, image: false, reasoning: false, toolCalling: true, arkCompat: false,
    });
    let timer: number | undefined;

    watch(() => props.catalog.providers, providers => {
      if (!providers.some(item => item.id === provider.value)) {
        provider.value = providers.find(item => item.configured)?.id ?? providers.find(item => item.id === 'openai')?.id ?? providers[0]?.id ?? '';
      }
    }, { immediate: true });
    watch(provider, () => { key.value = ''; filter.value = ''; });
    const chosen = computed(() => props.catalog.providers.find(item => item.id === provider.value));
    const devinModels = computed(() => filterModels(props.catalog.models.filter(model =>
      model.kind === 'devin' && (!model.fusion || model.fusionConfigured)), ''));
    const fusionOptions = computed(() => props.catalog.models.filter(model => model.fusion));
    const fusionLeads = computed(() => [...new Map(fusionOptions.value.map(model =>
      [model.fusion!.leadId, { id: model.fusion!.leadId, label: model.fusion!.leadLabel }])).values()]
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true })));
    const fusionPairs = computed(() => fusionOptions.value.filter(model => model.fusion?.leadId === fusionLead.value)
      .sort((a, b) => a.fusion!.sidekickLabel.localeCompare(b.fusion!.sidekickLabel)));
    const chosenFusion = computed(() => fusionPairs.value.find(model => model.id === fusionId.value));
    watch(fusionId, () => { fusionName.value = chosenFusion.value?.fusionConfigured ? chosenFusion.value.label : ''; });
    const scriptModels = computed(() => new Map(props.catalog.models.filter(model => model.kind === 'script')
      .map(model => [model.provider + ':' + model.modelId, model])));
    const nativeModels = computed(() => {
      const query = filter.value.trim().toLowerCase();
      return filterModels(props.catalog.models.filter(model => model.kind === 'pi' && model.provider === provider.value
        && (showUnavailable.value || model.available)), query);
    });

    async function action(work: () => Promise<unknown>, message = '') {
      working.value = true;
      status.value = '';
      try {
        await work();
        status.value = message;
      } catch (error) { emit('error', (error as Error).message); }
      finally { working.value = false; }
    }
    const reload = () => emit('refresh');
    const toggleModel = (model: Model | undefined, event: Event) => action(async () => {
      if (!model || !(event.target instanceof HTMLInputElement)) return;
      const checkbox = event.target;
      try { await submit('/models/visibility', 'PUT', { id: model.id, enabled: checkbox.checked }); }
      catch (error) { checkbox.checked = model.enabled !== false; throw error; }
      reload();
    });
    const addFusion = () => action(async () => {
      if (!chosenFusion.value) return;
      await submit('/models/devin/fusion', 'PUT', { id: chosenFusion.value.id, name: fusionName.value });
      fusionId.value = '';
      reload();
    }, 'Fusion 已加入模型列表。');
    const saveKey = (remove = false) => action(async () => {
      await submit('/models/pi/key', 'PUT', { provider: provider.value, key: remove ? '' : key.value });
      key.value = '';
      reload();
    }, remove ? '本地凭证已清除。' : '凭证已保存。');
    const saveProvider = () => action(async () => {
      await submit('/models/pi/provider', 'PUT', draft);
      provider.value = draft.provider;
      draft.apiKey = '';
      reload();
    }, '提供商已保存。');
    const installScript = () => action(async () => {
      await submit('/models/scripts', 'POST', { directory: scriptDirectory.value, trusted: trusted.value });
      scriptDirectory.value = '';
      trusted.value = false;
      reload();
    }, '脚本已启用。');
    const setScript = (id: string, value: object, message: string) => action(async () => {
      await submit('/models/scripts/' + encodeURIComponent(id), 'PUT', value);
      reload();
    }, message);
    const saveScriptKey = async (id: string, name: string, remove = false) => {
      const field = id + ':' + name;
      const value = remove ? '' : credentials[field];
      credentials[field] = '';
      await setScript(id, { credential: name, value }, remove ? '本地凭证已清除。' : '凭证已保存。');
    };
    const saveRemoteModel = async (id: string, model: string) => {
      const field = id + ':' + model;
      await setScript(id, { model, remoteModel: modelInputs[field] ?? '' }, '模型 ID 已保存。');
      delete modelInputs[field];
    };
    const sync = (devin = false) => action(async () => {
      await submit('/models/' + (devin ? 'devin/sync' : 'refresh'), 'POST');
      reload();
    }, '模型列表已更新。');
    const arkPreset = () => Object.assign(draft, {
      provider: 'ark', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      api: 'openai-completions', apiKey: '$ARK_API_KEY', arkCompat: true,
    });

    async function checkFlow(id: string) {
      try {
        flow.value = await request<AuthFlow>('/auth/' + id);
        if (flow.value.status === 'pending') timer = window.setTimeout(() => { void checkFlow(id); }, 800);
        else reload();
      } catch (error) { emit('error', (error as Error).message); }
    }
    const login = (id: string) => action(async () => {
      flow.value = await submit<AuthFlow>('/auth', 'POST', { provider: id });
      authInput.value = '';
      void checkFlow(flow.value.id);
    });
    const answer = () => action(async () => {
      if (!flow.value) return;
      await submit('/auth/' + flow.value.id + '/answer', 'POST', { value: authInput.value });
      authInput.value = '';
    });
    const cancelLogin = () => action(async () => {
      if (flow.value) await submit('/auth/' + flow.value.id, 'DELETE');
    });
    const dismiss = () => { flow.value = undefined; };
    onBeforeUnmount(() => window.clearTimeout(timer));
    return {
      working, status, provider, chosen, key, filter, showUnavailable, nativeModels, devinModels,
      scriptModels, fusionLead, fusionId, fusionName, fusionLeads, fusionPairs, chosenFusion, addFusion, toggleModel,
      draft, apiTypes, scriptDirectory, trusted, credentials, modelInputs, flow, authInput, login, answer, cancelLogin, dismiss,
      saveKey, saveProvider, installScript, setScript, saveScriptKey, saveRemoteModel, sync, arkPreset,
    };
  },
});
