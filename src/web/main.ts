import { computed, createApp, defineComponent, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import type { ApprovalMode, Attachment, Model, ModelSettings, Project, Routing, Session, SessionDetail, TrashProject } from '../shared/types.js';
import { attachmentLimit, busyTaskStates, totalAttachmentLimit } from '../shared/types.js';
import { providerNames, request, submit } from './api.js';
import Chat from './chat.js';
import Icon from './icons.js';
import ModelManager from './models.js';
import ResourceManager from './resources.js';
import RoutingEditor from './routing.js';
import TaskPanel from './task-panel.js';
import { useTaskPaneResize } from './task-pane-resize.js';
import { ThemeSwitch } from './theme.js';
import template from './workbench.html?raw';
import '@fontsource-variable/jetbrains-mono/wght.css';
import './style.css';

type Tab = 'chat' | 'models' | 'routing' | 'resources';
type TrashKind = 'projects' | 'sessions';
interface State { projects: Project[]; sessions: Session[]; routing: Routing }
interface DirectoryList { directory: string; parent: string | null; entries: string[] }

const tabs = [
  { id: 'chat', label: '对话', icon: 'chat' }, { id: 'models', label: '模型', icon: 'cpu' },
  { id: 'routing', label: '路由', icon: 'route' }, { id: 'resources', label: '资源', icon: 'layers' },
] as const;
const blank = { masterId: '', routerId: '', defaultWorkerId: '', rules: [] };
const leaf = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || path;

createApp(defineComponent({
  template,
  components: { Chat, Icon, ModelManager, ResourceManager, RoutingEditor, TaskPanel, ThemeSwitch },
  setup() {
    const state = ref<State>({ projects: [], sessions: [], routing: blank });
    const catalog = ref<ModelSettings>();
    const detail = ref<SessionDetail>();
    const tab = ref<Tab>('chat');
    const projectId = ref(localStorage.getItem('modelroute-workbench.project') ?? '');
    const sessionId = ref(localStorage.getItem('modelroute-workbench.session') ?? '');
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
    const deleteDialog = ref<HTMLDialogElement>();
    const deleteTarget = ref<{ kind: TrashKind; id: string; name: string }>();
    const trashOpen = ref(false);
    const trashGroups = ref<TrashProject[]>();
    const trashProjectId = ref('');
    const trashLink = ref<HTMLButtonElement>();
    const trashBack = ref<HTMLButtonElement>();
    const trashBusy = ref(false);
    const mobileTasks = ref(false);
    const navOpen = ref(false);
    const taskPaneResize = useTaskPaneResize();
    let ws: WebSocket | undefined;
    let nextRefresh: number | undefined;
    let reconnect: number | undefined;
    let refreshPromise: Promise<void> | undefined;
    let refreshAgain = false;
    let refreshModels = false;
    let stopped = false;

    const models = computed(() => catalog.value?.models ?? []);
    const project = computed(() => state.value.projects.find(item => item.id === projectId.value));
    const sessions = computed(() => state.value.sessions.filter(item => item.projectId === projectId.value));
    const trashProject = computed(() => trashGroups.value?.find(group => group.project.id === trashProjectId.value));
    const sidebarProjects = computed(() => trashOpen.value
      ? (trashGroups.value ?? []) : state.value.projects.map(project => ({ project, trashed: false })));
    const sidebarProjectId = computed(() => trashOpen.value ? trashProjectId.value : projectId.value);
    const sidebarSessions = computed(() => trashOpen.value ? (trashProject.value?.sessions ?? []) : sessions.value);
    const hasRunningTurns = computed(() => {
      const target = deleteTarget.value;
      return target && state.value.sessions.some(item => item.status === 'running'
        && (target.kind === 'projects' ? item.projectId === target.id : item.id === target.id));
    });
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
    const pendingApprovals = computed(() => active.value?.approvals.length ?? 0);
    const runningTasks = computed(() => active.value?.tasks.filter(task => busyTaskStates.includes(task.state)).length ?? 0);
    const modelLabel = (model: Model | undefined) => model ? providerNames[model.kind] + ' · ' + model.label : '待配置';
    const notice = (reason: unknown) => { error.value = reason instanceof Error ? reason.message : String(reason); };

    async function reloadDetail() {
      const selectedId = sessionId.value;
      if (!selectedId) { detail.value = undefined; return; }
      const current = await request<SessionDetail>('/sessions/' + selectedId);
      if (sessionId.value === selectedId) detail.value = current;
    }

    function refresh(includeModels = false) {
      refreshModels ||= includeModels;
      if (refreshPromise) { refreshAgain = true; return refreshPromise; }
      refreshPromise = refreshState();
      return refreshPromise;
    }

    async function refreshState() {
      try {
        do {
          refreshAgain = false;
          const fetchModels = refreshModels;
          refreshModels = false;
          try {
            const [next, nextCatalog, nextTrash] = await Promise.all([
              request<State>('/state'),
              fetchModels ? request<ModelSettings>('/models') : undefined,
              trashOpen.value ? request<TrashProject[]>('/trash') : undefined,
            ]);
            state.value = next;
            if (nextCatalog) catalog.value = nextCatalog;
            if (nextTrash && trashOpen.value) {
              trashGroups.value = nextTrash;
              if (!trashProject.value) trashProjectId.value = nextTrash[0]?.project.id ?? '';
            }
            const nextProject = next.projects.find(item => item.id === projectId.value) ?? next.projects[0];
            const nextProjectId = nextProject?.id ?? '';
            const nextSessionId = (next.sessions.find(item => item.id === sessionId.value && item.projectId === nextProjectId)
              ?? next.sessions.find(item => item.projectId === nextProjectId))?.id ?? '';
            if (nextProjectId !== projectId.value || nextSessionId !== sessionId.value) {
              projectId.value = nextProjectId;
              selectSession(nextSessionId);
            }
            await reloadDetail();
          } catch (reason) { if (!refreshAgain) notice(reason); }
        } while (refreshAgain && !stopped);
      } finally { refreshPromise = undefined; }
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
    const closeDrawers = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || dialog.value?.open || deleteDialog.value?.open) return;
      navOpen.value = false;
      mobileTasks.value = false;
    };
    onMounted(() => { void refresh(true); connect(); window.addEventListener('keydown', closeDrawers); });
    onBeforeUnmount(() => {
      stopped = true; clearTimeout(nextRefresh); clearTimeout(reconnect); ws?.close();
      window.removeEventListener('keydown', closeDrawers);
    });

    function storeSelection() {
      localStorage.setItem('modelroute-workbench.project', projectId.value);
      localStorage.setItem('modelroute-workbench.session', sessionId.value);
    }
    function selectSession(id: string) {
      sessionId.value = id;
      detail.value = undefined;
      attachments.value = [];
      text.value = '';
      storeSelection();
    }
    function openSession(id: string, showChat = true) {
      selectSession(id);
      if (showChat) tab.value = 'chat';
      void reloadDetail().catch(notice);
    }
    function openProject(id: string) {
      const showChat = tab.value !== 'resources';
      if (id === projectId.value) {
        if (showChat) tab.value = 'chat';
        return;
      }
      projectId.value = id;
      openSession(sessions.value[0]?.id ?? '', showChat);
    }
    function selectSidebarProject(id: string) {
      if (trashOpen.value) { trashProjectId.value = id; return; }
      openProject(id);
      navOpen.value = false;
    }
    function showTrash() {
      trashOpen.value = true;
      void refresh();
      void nextTick(() => trashBack.value?.focus());
    }
    function hideTrash() {
      trashOpen.value = false;
      void nextTick(() => trashLink.value?.focus());
    }
    function confirmDelete(kind: TrashKind, id: string, name: string) {
      error.value = '';
      deleteTarget.value = { kind, id, name };
      deleteDialog.value?.showModal();
    }
    async function changeTrash(kind: TrashKind, id: string, restore: boolean) {
      if (trashBusy.value) return;
      trashBusy.value = true;
      error.value = '';
      try {
        const path = '/' + kind + '/' + id;
        if (restore) await submit(path + '/restore', 'POST');
        else {
          await submit(path, 'DELETE');
          deleteDialog.value?.close();
        }
        await refresh();
        await nextTick();
        (restore ? trashBack.value : trashLink.value)?.focus();
      } catch (reason) { notice(reason); }
      finally { trashBusy.value = false; }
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
        else if (tab.value !== 'resources') tab.value = 'chat';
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
      state, catalog, active, tab, tabs, project, routes, ready, error, connection, mobileTasks, navOpen,
      ...taskPaneResize,
      pendingApprovals, runningTasks,
      sessionId, modelLabel, attachments, text, sending, uploading, approvalMode,
      dialog, directory, projectName, folderList, browse, leaf, notice, refresh, showProject, addProject,
      selectSidebarProject, openSession, addSession, upload, send, command,
      trashOpen, trashGroups, trashProject, trashLink, trashBack, trashBusy, showTrash, hideTrash,
      sidebarProjects, sidebarProjectId, sidebarSessions, deleteDialog, deleteTarget, hasRunningTurns, confirmDelete, changeTrash,
    };
  },
})).mount('#app');
