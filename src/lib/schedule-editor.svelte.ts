import { observeSchedule, scheduleJournal, writeSchedule, type ScheduleActor, type ScheduleDraft } from './schedule-draft';
import { submitChange } from './save-receipt';

type Task = Parameters<typeof observeSchedule>[0];

function currentAssignee(task: Task) {
  return task.start_date ? (task.assignee_id === null ? 'everyone' : String(task.assignee_id)) : '';
}

// A Task's content can autosave while its Schedule waits for explicit
// confirmation. Only the Profile that started a revision may submit it.
export class ScheduleEditor {
  private static mounted = new Set<ScheduleEditor>();
  private journal: ReturnType<typeof scheduleJournal>;
  draft = $state.raw<ScheduleDraft>();
  busy = $state(false);
  dirty = $state(false);
  stored = $state(false);
  cleanup = $state(false);
  error = $state('');

  constructor(private plan: string, taskKey: string, private task: () => Task, private actor: () => ScheduleActor) {
    this.journal = scheduleJournal(plan, taskKey);
  }

  get otherAuthor() { return this.dirty && this.draft?.actor.key !== this.actor().key; }
  get locked() { return this.busy || this.otherAuthor; }
  get unsafe() { return this.dirty && !this.stored; }
  get blocksNavigation() { return this.unsafe || (this.dirty && !this.busy && !this.otherAuthor); }
  get needsRecovery() { return !!this.journal.read() || this.journal.cleanupPending; }

  watchReceipts() {
    ScheduleEditor.mounted.add(this);
    return () => { ScheduleEditor.mounted.delete(this); };
  }

  open() {
    const task = this.task();
    const saved = this.journal.read();
    this.draft = saved ?? {
      ...observeSchedule(task, this.actor()), date: task.start_date ?? '',
      assignee: currentAssignee(task),
    };
    this.dirty = !!saved;
    this.stored = !!saved && !this.journal.memoryOnly;
    this.cleanup = this.journal.cleanupPending;
    this.error = '';
  }

  edit(change: Partial<Pick<ScheduleDraft, 'date' | 'assignee'>>) {
    if (!this.draft || this.locked) return;
    // Typing a date after a failed removal switches back to scheduling.
    if (this.draft.assignee === 'none' && change.date !== undefined && change.assignee === undefined)
      change = { ...change, assignee: currentAssignee(this.task()) };
    const {key, id, name} = this.actor();
    this.draft = {...this.draft, ...change, actor: this.dirty ? this.draft.actor : {key, id, name}};
    this.dirty = true;
    this.stored = this.journal.store(this.draft);
    this.cleanup = this.journal.cleanupPending;
    this.error = '';
  }

  discard() {
    if (this.busy) return;
    if (this.journal.discard()) this.open();
    else this.error = 'Could not discard the stored schedule. Your changes are still here.';
  }

  retryCleanup() { this.cleanup = !this.journal.retryCleanup(); }

  canLeave(closing = false) {
    if (closing && this.busy) return false;
    if (closing ? !this.dirty : !this.blocksNavigation) return true;
    this.error = 'Save or discard your schedule changes before ' + (closing ? 'closing.' : 'leaving.');
    return false;
  }

  async save(action: string, remove: boolean, flush: () => Promise<boolean>, refresh: () => Promise<void>) {
    if (!this.draft || this.locked) return;
    // Both the dedicated button and the No one option must recover as a removal.
    if (remove && this.draft.assignee !== 'none') this.edit({assignee:'none'});
    if (!this.draft.assignee) {
      this.error = 'Choose a profile or Everyone to save a start date.';
      return;
    }
    if (!this.dirty) this.edit({});
    // Freeze the revision while Task edits flush and the receipt is pending.
    this.busy = true;
    this.error = '';
    try {
      if (!await flush()) {
        this.error = 'Save your task edits before changing assignment.';
        return;
      }
      if (this.otherAuthor) return;
      const body = new FormData();
      body.set('planId', this.plan);
      writeSchedule(body, this.draft, this.task(), this.actor());
      const submitted = this.journal.revision;
      const acknowledge = this.journal.receipt();
      const result = await submitChange(action, body, async () => {
        // A refresh can remount the editor before it resolves.
        this.cleanup = !acknowledge();
        this.dirty = this.stored = false;
        await refresh();
        this.open();
      });
      this.error = result.error;
      // A remounted editor may have recovered the submitted revision while
      // the response was pending. Read the refreshed Schedule and version
      // only if that editor still holds exactly the submitted draft.
      if (result.saved && submitted) for (const current of ScheduleEditor.mounted) {
        if (current !== this && current.plan === this.plan && current.journal.revision === submitted)
          current.open();
      }
    } catch {
      this.error = 'Could not save schedule. Try again.';
    } finally {
      this.busy = false;
    }
  }
}
