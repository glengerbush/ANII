import { invalidateAll } from '$app/navigation';
import { page } from '$app/state';
import { moveAnchor, type Section } from './domain/placements';
import { FOCUS_LIMIT } from './domain/rules';
import { planForms } from './plan-form';
import { submitChange } from './save-receipt';
import { getTaskSaves } from './task-save-context';
import { captureTaskPosition } from './task-scroll';

type Task = { id: number; key: string; title: string; section?: string; moveVersion?: number };
type Order =
  | { kind: 'list'; listId: string; tasks: Task[]; label: string; fields: Record<string, string> }
  | { kind: 'now'; date: string; focus: Task[]; also: Task[] };
type Group = Section | 'list';
type Target = { section: Group; position: number; invalid: boolean };
type Pickup = {
  snapshot: string;
  task: Task;
  section: Group;
  index: number;
  pointer?: { id: number; x: number; y: number };
  active: boolean;
};

const full = 'Focus already has three tasks.';
const identity = (task: Task) => [task.id, task.key, task.section, task.moveVersion];

// A pickup can outlive a refresh in another tab. Never apply it to a
// different plan, Profile, day or list, even after waiting for autosave.
function owner() {
  const { planId, activeProfile, currentDate } = page.data;
  return JSON.stringify([planId, activeProfile.key, activeProfile.id, currentDate, page.url.pathname]);
}

export function taskDrag(read: () => Order) {
  const form = planForms();
  const saves = getTaskSaves();
  const order = $derived(read());
  const snapshot = $derived(JSON.stringify([owner(), order.kind === 'list'
    ? [order.listId, order.tasks.map(identity)]
    : [order.date, order.focus.map(identity), order.also.map(identity)]]));
  let pickup = $state<Pickup | null>(null);
  let target = $state<Target | null>(null);
  let moving = $state(false);
  let error = $state('');
  let announcement = $state('');

  $effect(() => {
    if (pickup && pickup.snapshot !== snapshot) cancel();
  });

  function tasks(section: Group) {
    return order.kind === 'list' ? order.tasks : section === 'focus' ? order.focus : order.also;
  }

  function destination(section: Group, position: number): Target {
    const count = tasks(section).length - Number(section === pickup?.section);
    return { section, position: Math.max(0, Math.min(position, count)), invalid: section === 'focus' && count >= FOCUS_LIMIT };
  }

  function label(section: Group) {
    return order.kind === 'list' ? order.label : section === 'focus' ? 'Focus' : 'Queue';
  }

  function cancel(message = 'Move cancelled.') {
    pickup = target = null;
    announcement = message;
  }

  function begin(task: Task, section: Group, index: number, event?: PointerEvent) {
    if (moving || pickup || (event?.pointerType === 'mouse' && event.button !== 0)) return;
    if (event) (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    pickup = {
      task, section, index, snapshot, active: !event,
      pointer: event && { id: event.pointerId, x: event.clientX, y: event.clientY },
    };
    target = destination(section, index);
    if (!event) announcement = `Picked up ${task.title}. Use arrow keys to move, Space to place, or Escape to cancel.`;
  }

  function pointerTarget(x: number, y: number, source: Pickup) {
    const element = document.elementFromPoint(x, y);
    const group = element?.closest<HTMLElement>('[data-order-list]')?.dataset.orderList;
    if (order.kind === 'list' ? group !== order.listId : group !== 'focus' && group !== 'also') return null;
    const section = order.kind === 'list' ? 'list' : group as Section;
    const item = element?.closest<HTMLElement>('[data-drag-item]');
    if (!item) return destination(section, tasks(section).length);
    const rect = item.getBoundingClientRect();
    let position = Number(item.dataset.index) + Number(y > rect.top + rect.height / 2);
    if (section === source.section && position > source.index) position--;
    return destination(section, position);
  }

  function pointerMove(event: PointerEvent) {
    if (!pickup?.pointer || pickup.pointer.id !== event.pointerId) return;
    const { clientX: x, clientY: y } = event;
    if (!pickup.active && Math.hypot(x - pickup.pointer.x, y - pickup.pointer.y) < 6) return;
    pickup.active = true;
    event.preventDefault();
    target = pointerTarget(x, y, pickup);
    if (y < 80) window.scrollBy(0, -12);
    else if (y > window.innerHeight - 80) window.scrollBy(0, 12);
  }

  function keydown(event: KeyboardEvent, task: Task, section: Group, index: number) {
    const key = event.key;
    if (!pickup) {
      if (moving || (key !== ' ' && key !== 'Enter')) return;
      event.preventDefault();
      return begin(task, section, index);
    }
    if (pickup.pointer || pickup.task.id !== task.id || !target) return;
    if (key === 'Tab') return cancel();
    if (key === 'Escape') { event.preventDefault(); return cancel(); }
    if (key === ' ' || key === 'Enter') { event.preventDefault(); return drop(); }
    if (key === 'ArrowDown' || key === 'ArrowUp')
      target = destination(target.section, target.position + (key === 'ArrowDown' ? 1 : -1));
    else if (order.kind === 'now' && (key === 'ArrowLeft' || key === 'ArrowRight'))
      target = destination(key === 'ArrowLeft' ? 'focus' : 'also', target.position);
    else if (order.kind === 'list' && (key === 'Home' || key === 'End'))
      target = destination('list', key === 'Home' ? 0 : order.tasks.length - 1);
    else return;
    event.preventDefault();
    announcement = target.invalid ? full : `Move target: ${label(target.section)}, position ${target.position + 1}.`;
  }

  function drop() {
    if (!pickup?.active || pickup.snapshot !== snapshot || !target ||
      (pickup.section === target.section && pickup.index === target.position)) return cancel();
    if (target.invalid) return cancel(full);
    void move(pickup.task, target);
  }

  async function move(task: Task, { section, position }: Target) {
    if (moving) return;
    const actor = owner();
    const body = form(task.key);
    const anchor = moveAnchor(tasks(section).map(t => t.id), task.id, position);
    if (order.kind === 'list') {
      if (!anchor) return cancel();
      for (const [key, value] of Object.entries(order.fields)) body.set(key, value);
      body.set('taskId', String(task.id));
    } else {
      body.set('planDate', order.date);
      body.set('id', String(task.id));
      body.set('section', section);
      body.set('position', String(position));
    }
    body.set('moveVersion', String(task.moveVersion ?? 0));
    if (anchor) {
      body.set('anchorId', String(anchor.anchorId));
      body.set('edge', anchor.edge);
    }
    const restore = captureTaskPosition(task.id);
    const location = (order.kind === 'list' ? 'in ' : 'to ') + label(section);
    moving = true;
    error = '';
    pickup = target = null;
    let saved = false;
    try {
      if (!await saves.flush()) { error = 'Save your task edits before moving it.'; return; }
      if (actor !== owner()) return cancel();
      const result = await submitChange('?/move', body, invalidateAll);
      saved = result.saved;
      error = result.error;
      if (saved) announcement = `Moved ${task.title} ${location}, position ${position + 1}.`;
    } catch {
      error = 'Could not move the task. Check your connection and try again.';
    } finally {
      moving = false;
      if (actor === owner()) {
        await restore();
        if (saved && actor === owner())
          document.querySelector<HTMLElement>(`[data-drag-handle="${task.id}"]`)?.focus({ preventScroll: true });
      }
    }
  }

  function active(task: Task) {
    return !!pickup?.active && pickup.task.id === task.id;
  }
  function controls(task: Task, index: number, section: Group = 'list') {
    return {
      active: active(task), disabled: moving,
      instructionsId: order.kind === 'list' ? `order-help-${order.listId}` : 'drag-instructions',
      onpointerdown: (event: PointerEvent) => begin(task, section, index, event),
      onpointermove: pointerMove,
      onpointerup: (event: PointerEvent) => { if (pickup?.pointer?.id === event.pointerId) drop(); },
      onpointercancel: () => cancel(),
      onblur: () => { if (pickup && !pickup.pointer && pickup.task.id === task.id) cancel(); },
      onkeydown: (event: KeyboardEvent) => keydown(event, task, section, index),
    };
  }

  return {
    active, controls,
    get moving() { return moving; },
    get error() { return error; },
    get announcement() { return announcement; },
    get target() { return target; },
    insertionIndex(section: Group = 'list') {
      if (!target || target.section !== section) return -1;
      return target.position + Number(pickup?.section === section && target.position >= pickup.index);
    },
    workNow(task: Task) { return move(task, { section: 'focus', position: 0, invalid: false }); },
  };
}

export type DragControls = ReturnType<ReturnType<typeof taskDrag>['controls']>;
