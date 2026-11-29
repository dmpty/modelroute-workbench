import { computed, ref, watch } from 'vue';

export function useTaskPaneResize() {
  const taskResizeTrack = ref<HTMLElement>();
  const taskExtraWidth = ref(0);
  const taskResizeLimit = ref(0);
  const taskResizeValue = computed(() => Math.min(taskExtraWidth.value, taskResizeLimit.value));
  const drag = ref<{ pointerId: number; x: number; width: number }>();
  const resizingTaskPane = computed(() => !!drag.value);

  watch(taskResizeTrack, (track, _, onCleanup) => {
    taskResizeLimit.value = track?.getBoundingClientRect().width ?? 0;
    if (!track) { drag.value = undefined; return; }
    const observer = new ResizeObserver(([entry]) => {
      taskResizeLimit.value = entry.contentRect.width;
    });
    observer.observe(track);
    onCleanup(() => observer.disconnect());
  }, { flush: 'post' });

  const resize = (width: number) => {
    taskExtraWidth.value = Math.min(taskResizeLimit.value, Math.max(0, width));
  };

  function startTaskResize(event: PointerEvent) {
    if (event.button !== 0 || drag.value || taskResizeLimit.value < 1) return;
    const handle = event.currentTarget as HTMLElement;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(event.pointerId);
    drag.value = { pointerId: event.pointerId, x: event.clientX, width: taskResizeValue.value };
  }

  function moveTaskResize(event: PointerEvent) {
    const start = drag.value;
    if (start?.pointerId !== event.pointerId) return;
    resize(start.width + start.x - event.clientX);
  }

  function endTaskResize(event: PointerEvent) {
    if (drag.value?.pointerId === event.pointerId) drag.value = undefined;
  }

  function taskResizeKey(event: KeyboardEvent) {
    if (taskResizeLimit.value < 1) return;
    switch (event.key) {
      case 'ArrowLeft': resize(taskResizeValue.value + 24); break;
      case 'ArrowRight': resize(taskResizeValue.value - 24); break;
      case 'Home': resize(0); break;
      case 'End': resize(taskResizeLimit.value); break;
      default: return;
    }
    event.preventDefault();
  }

  return {
    taskResizeTrack, taskExtraWidth, taskResizeLimit, taskResizeValue, resizingTaskPane,
    startTaskResize, moveTaskResize, endTaskResize, taskResizeKey,
  };
}
