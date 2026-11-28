import { computed, createApp, defineComponent, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import type { ApprovalMode, Attachment, Model, ModelSettings, Project, Routing, Session, SessionDetail } from '../shared/types.js';
import { attachmentLimit, totalAttachmentLimit } from '../shared/types.js';
import { providerNames, request, submit } from './api.js';
import Chat from './chat.js';
import ModelManager from './models.js';
import RoutingEditor from './routing.js';
import TaskPanel from './task-panel.js';
import template from './workbench.html?raw';
import './style.css';

type Tab = 'chat' | 'models' | 'routing';
interface State { projects: Project[]; sessions: Session[]; routing: Routing }
interface DirectoryList { directory: string; parent: string | null; entries: string[] }

const tabs = [
  { id: 'chat', label: '对话' }, { id: 'models', label: '模型' }, { id: 'routing', label: '路由' },
] as const;
const blank = { masterId: '', routerId: '', defaultWorkerId: '', rules: [] };
const leaf = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || path;

createApp(defineComponent({
  template,
  components: { Chat, ModelManager, RoutingEditor, TaskPanel },
  setup() {
    const state = ref<State>({ projects: [], sessions: [], routing: blank });
    const catalog = ref<ModelSettings>();
    const detail = ref<SessionDetail>();
    const tab = ref<Tab>('chat');
    const projectId = ref(localStorage.getItem('pi-devin.project') ?? '');
    const sessionId = ref(localStorage.getItem('pi-devin.session') ?? '');
    const connection = ref('连接中');
    const error = ref('');
    const sending = ref(false);
    const uploading = ref(false);
    const text = ref('');
    const attachments = ref<Attachment[]>([]);
    const directory = ref('');
    const projectName = ref('');
    const folderList = ref<DirectoryList>();
    const dialog = ref<HTMLDialogElement>();
    const mobileTasks = ref(false);
    let ws: WebSocket | undefined;
    let nextRefresh: number | undefined;
    let reconnect: number | undefined;
    let refreshInProgress = false;
    let refreshAgain = false;
    let refreshModels = false;
    let stopped = false;

    const models = computed(() => catalog.value?.models ?? []);
    const project = computed(() => state.value.projects.find(item => item.id === projectId.value));
    const sessions = computed(() => state.value.sessions.filter(item => item.projectId === projectId.value));
    const active = computed(() => detail.value?.session.id === sessionId.value ? detail.value : undefined);
    const approvalDrafts = reactive<Record<string, ApprovalMode>>({});
    const approvalMode = computed({
      get: () => approvalDrafts[sessionId.value] ?? active.value?.session.approvalMode ?? 'ask',
      set: mode => { if (sessionId.value) approvalDrafts[sessionId.value] = mode; },
    });
    const selected = (id: string) => models.value.find(model => model.id === id);
    const ready = computed(() => [
      state.value.routing.masterId, state.value.routing.routerId, state.value.routing.defaultWorkerId,
    ].every(id => selected(id)?.available));
    const routes = computed(() => [
      { role: 'Master', model: active.value?.session.master ?? selected(state.value.routing.masterId) },
      { role: 'Router', model: selected(state.value.routing.routerId) },
      { role: 'Worker', model: selected(state.value.routing.defaultWorkerId) },
    ]);
    const modelLabel = (model: Model | undefined) => model ? providerNames[model.kind] + ' · ' + model.label : '待配置';
    const notice = (reason: unknown) => { error.value = reason instanceof Error ? reason.message : String(reason); };

    async function reloadDetail() {
      const selectedId = sessionId.value;
      if (!selectedId) { detail.value = undefined; return; }
      const current = await request<SessionDetail>('/sessions/' + selectedId);
      if (sessionId.value === selectedId) detail.value = current;
    }

    async function refresh(includeModels = false) {
      refreshModels ||= includeModels;
      if (refreshInProgress) { refreshAgain = true; return; }
      refreshInProgress = true;
      try {
        do {
          refreshAgain = false;
          const fetchModels = refreshModels;
          refreshModels = false;
          const [next, nextCatalog] = await Promise.all([
            request<State>('/state'),
            fetchModels ? request<ModelSettings>('/models') : undefined,
          ]);
          state.value = next;
          if (nextCatalog) catalog.value = nextCatalog;
          if (!next.projects.some(item => item.id === projectId.value)) projectId.value = next.projects[0]?.id ?? '';
          if (!next.sessions.some(item => item.id === sessionId.value && item.projectId === projectId.value)) {
            sessionId.value = sessions.value[0]?.id ?? '';
          }
          await reloadDetail();
        } while (refreshAgain && !stopped);
      } catch (reason) { notice(reason); }
      finally { refreshInProgress = false; }
    }

    function connect() {
      if (stopped) return;
      ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/events');
      ws.onopen = () => { connection.value = '本地已连接'; void refresh(true); };
      ws.onmessage = event => {
        const change = JSON.parse(event.data) as { type: string; sessionId?: string };
        if (change.type !== 'changed') return;
        refreshModels ||= !change.sessionId;
        if (nextRefresh === undefined) nextRefresh = window.setTimeout(() => {
          nextRefresh = undefined;
          void refresh();
        }, 90);
      };
      ws.onclose = () => {
        connection.value = '正在重连';
        if (!stopped) reconnect = window.setTimeout(connect, 1600);
      };
    }
    onMounted(() => { void refresh(true); connect(); });
    onBeforeUnmount(() => { stopped = true; clearTimeout(nextRefresh); clearTimeout(reconnect); ws?.close(); });

    function storeSelection() {
      localStorage.setItem('pi-devin.project', projectId.value);
      localStorage.setItem('pi-devin.session', sessionId.value);
    }
    function openSession(id: string) {
      sessionId.value = id;
      detail.value = undefined;
      attachments.value = [];
      text.value = '';
      tab.value = 'chat';
      storeSelection();
      void reloadDetail().catch(notice);
    }
    function openProject(id: string) {
      if (id === projectId.value) return;
      projectId.value = id;
      openSession(sessions.value[0]?.id ?? '');
    }
    async function browse(path = '') {
      try { folderList.value = await request('/directories?path=' + encodeURIComponent(path)); }
      catch (reason) { notice(reason); }
    }
    function showProject() {
      directory.value = '';
      projectName.value = '';
      dialog.value?.showModal();
      void browse();
    }
    async function addProject() {
      try {
        const added = await submit<Project>('/projects', 'POST', { directory: directory.value, name: projectName.value });
        dialog.value?.close();
        await refresh();
        if (projectId.value !== added.id) openProject(added.id);
        else tab.value = 'chat';
      } catch (reason) { notice(reason); }
    }
    async function addSession() {
      error.value = '';
      if (!projectId.value) { showProject(); return; }
      if (!ready.value) { tab.value = 'routing'; return; }
      try {
        const created = await submit<Session>('/sessions', 'POST', { projectId: projectId.value });
        openSession(created.id);
        await refresh();
      } catch (reason) { notice(reason); }
    }
    async function upload(list: FileList | null) {
      if (!list?.length || !sessionId.value || uploading.value) return;
      const id = sessionId.value;
      uploading.value = true;
      error.value = '';
      try {
        for (const file of Array.from(list)) {
          if (id !== sessionId.value) break;
          if (attachments.value.length >= 12) throw new Error('单次最多添加 12 个附件。');
          if (file.size > attachmentLimit) throw new Error(file.name + ' 超过 18 MB。');
          if (attachments.value.reduce((size, item) => size + item.size, file.size) > totalAttachmentLimit) {
            throw new Error('单次提交的附件总大小不能超过 22 MB。');
          }
          const query = new URLSearchParams({ name: file.name, mime: file.type || 'application/octet-stream' });
          const uploaded = await request<Attachment>('/sessions/' + id + '/attachments?' + query.toString(), {
            method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file,
          });
          if (id === sessionId.value) attachments.value.push(uploaded);
        }
      } catch (reason) { notice(reason); }
      finally { uploading.value = false; }
    }
    async function send() {
      if (!sessionId.value || sending.value || uploading.value || active.value?.session.status === 'running'
        || (!text.value.trim() && !attachments.value.length)) return;
      const id = sessionId.value;
      sending.value = true;
      error.value = '';
      try {
        await submit('/sessions/' + id + '/messages', 'POST', {
          text: text.value, attachmentIds: attachments.value.map(item => item.id), approvalMode: approvalMode.value,
        });
        if (id === sessionId.value) { text.value = ''; attachments.value = []; }
        await refresh();
      } catch (reason) { notice(reason); }
      finally { sending.value = false; }
    }
    async function command(path: string, value?: unknown) {
      try { await submit(path, 'POST', value); await refresh(); }
      catch (reason) { notice(reason); }
    }

    return {
      state, catalog, active, tab, tabs, project, sessions, routes, ready, error, connection, mobileTasks,
      projectId, sessionId, selected, modelLabel, attachments, text, sending, uploading, approvalMode,
      dialog, directory, projectName, folderList, browse, leaf, notice, refresh, showProject, addProject,
      openProject, openSession, addSession, upload, send, command,
    };
  },
})).mount('#app');
