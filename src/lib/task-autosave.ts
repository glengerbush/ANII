import { draftFields, parseTaskEdit, type TaskDraft } from './domain/task-edit';
export { draftFields, type TaskDraft };
export const taskDraftKey = (planId: string, taskKey: string, actor?:string) =>
  actor ? `anii:task-draft:v3:${planId}:${actor}:${taskKey}` : `anii:task-draft:v2:${planId}:${taskKey}`;
// Numeric-only drafts and drafts from an earlier plan cannot be attached
// safely. Keep them available for explicit local export.
export function unmatchedDraftKeys(storage: Pick<Storage,'length'|'key'>, planId:string, actor?:string, capturePrefix?:string) {
  const keys:string[]=[];
  for(let i=0;i<storage.length;i++){
    const key=storage.key(i);
    if(key && (/^anii:task-draft:v1:\d+$/.test(key) ||
        (key.startsWith('anii:task-draft:v2:') && (!!actor || !key.startsWith(taskDraftKey(planId,'')))) ||
        (key.startsWith('anii:task-draft:v3:') && !key.startsWith(taskDraftKey(planId,'',actor))) ||
        (key.startsWith('anii:capture:') && !(capturePrefix && key.startsWith(capturePrefix))))) keys.push(key);
  }
  return keys;
}

export function taskDraft(task: {title:string;details?:string;duration_bucket?:string|null;due_at?:string|null;remaining_effort_minutes?:number|null;lead_time_days?:number|null}): TaskDraft {
  return {title:task.title,details:task.details??'',duration:task.duration_bucket??'',dueAt:task.due_at??'',remainingHours:task.remaining_effort_minutes==null?'':String(task.remaining_effort_minutes/60),leadTimeDays:String(task.lead_time_days??0)};
}
function validDraft(value: unknown): value is TaskDraft {
  return !!value && typeof value === 'object' && draftFields.every(field => typeof (value as TaskDraft)[field] === 'string');
}
function equal(a: TaskDraft, b: TaskDraft) { return draftFields.every(field => a[field] === b[field]); }
function validationError(draft: TaskDraft) {
  try { parseTaskEdit(draft); }
  catch (error) { return error instanceof Error ? error.message : 'Check task details.'; }
  return '';
}
type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;
export type SaveState = { key: string; draft: TaskDraft; pending: boolean; dirty: boolean; saving: boolean; error: string; recovered: boolean; storageError: boolean };
export type TaskAutosaveOptions = { initial: TaskDraft; key: string; storage?: DraftStorage; save: (draft: TaskDraft, original: TaskDraft) => Promise<void>; changed: (state: SaveState) => void };

// A declined action cannot have committed. A transport error can.
export class TaskSaveRejected extends Error {}

// Each revision has an immutable storage key. A late acknowledgement can
// retire only the revision its editor owns, even across tabs and remounts.
type Revision = { key: string; raw: string };

const cleanup = new WeakMap<DraftStorage, Map<string, string>>();

function retire(storage: DraftStorage, { key, raw }: Revision) {
  try {
    // Legacy drafts can still use the same key for multiple writes.
    if (storage.getItem(key) === raw) {
      try { storage.removeItem(key); }
      catch { storage.setItem(key, 'null'); }
    }
    cleanup.get(storage)?.delete(key);
  } catch {
    // Even the empty marker failed. Retry on the next discovery in this
    // window, without ever submitting an already confirmed edit again.
    if (!cleanup.has(storage)) cleanup.set(storage, new Map());
    cleanup.get(storage)!.set(key, raw);
  }
}

// Use server normalization (trimmed title, whole minutes, line endings).
function normalized(draft: TaskDraft, observed = false) {
  const values = parseTaskEdit(draft, observed);
  return taskDraft({ ...values, title: values.title! });
}

// Keep one possible alternate value per field across lost replies. An undo
// must still send every such field. If a third value landed, the server
// will reject the comparison and require review instead of silently skipping it.
function mergeAttempt(saved: TaskDraft, pending: TaskDraft | undefined, snapshot: TaskDraft) {
  if (!pending) return snapshot;
  const before = normalized(saved, true);
  const prior = normalized(pending);
  const merged = {...snapshot};
  for (const field of draftFields) if (prior[field] !== before[field]) merged[field] = pending[field];
  return merged;
}

// Only advance a field's baseline to our submission if we can see that
// value. Leave ambiguity isolated to the fields that still need a guard.
function reconcile(saved: TaskDraft, submitted: TaskDraft, current: TaskDraft, settled: boolean) {
  const original = {...saved};
  const remaining = {...submitted};
  try {
    const before = normalized(saved, true);
    const sent = normalized(submitted);
    const latest = normalized(current, true);
    for (const field of draftFields) {
      if (sent[field] === before[field]) remaining[field] = saved[field];
      else if (latest[field] === sent[field]) original[field] = submitted[field];
      else if (settled && latest[field] === before[field]) remaining[field] = saved[field];
    }
  } catch { /* Invalid legacy observations cannot confirm a submission. */ }
  return {original, uncertain: equal(original, remaining) ? undefined : remaining};
}

// A lost response may mean the write landed. A revert needs to compare
// against what we sent. The server accepts our old value as an idempotent
// retry, applies the revert over our submission, and rejects a third value.
function retryBaseline(original: TaskDraft, submitted: TaskDraft, draft: TaskDraft) {
  const base = {...original};
  try {
    const before = normalized(original, true);
    const desired = normalized(draft);
    for (const field of draftFields) if (desired[field] === before[field]) base[field] = submitted[field];
  } catch { /* Invalid edits cannot be sent yet. */ }
  return base;
}

// A peer may have changed fields this editor never touched.
function observed(draft: TaskDraft, original: TaskDraft | undefined, current: TaskDraft) {
  try {
    const changes = normalized(draft);
    const before = original && normalized(original, true);
    const latest = normalized(current, true);
    return draftFields.every(field => changes[field] === before?.[field] || changes[field] === latest[field]);
  } catch { return false; } // Invalid edits still need review.
}

// All Task cards mounted together share one enumeration. Cache key names
// only for this synchronous pass. A later tab event gets a fresh index and
// every ownership/cleanup decision still reads the current stored value.
const discovery = new WeakMap<DraftStorage, Map<string, string[]>>();
function revisionKeys(storage: DraftStorage, base: string) {
  const indexed = base.startsWith('anii:task-draft:v3:');
  let groups = indexed ? discovery.get(storage) : undefined;
  if (!groups) {
    groups = new Map();
    const length = storage.length;
    for (let i = 0; i < length; i++) {
      const key = storage.key(i);
      if (!key) continue;
      // v3 keys end in plan, actor, Task and an optional revision suffix.
      if (indexed && !key.startsWith('anii:task-draft:v3:')) continue;
      const owner = indexed ? key.split(':', 6).join(':') : base;
      if (!indexed && key !== base && !key.startsWith(base + ':')) continue;
      if (!groups.has(owner)) groups.set(owner, []);
      groups.get(owner)!.push(key);
    }
    if (indexed) {
      discovery.set(storage, groups);
      queueMicrotask(() => discovery.delete(storage));
    }
  }
  return groups.get(base) ?? [];
}

function revisions(storage: DraftStorage, base: string, current?: TaskDraft) {
  const keys = revisionKeys(storage, base);
  // Finish enumerating before removal, which changes the storage indexes.
  const drafts: (Revision & { value: TaskDraft; original?: TaskDraft; uncertain?: TaskDraft })[] = [];
  for (const key of keys.sort().reverse()) {
    const raw = storage.getItem(key);
    if (raw === null) continue;
    if (raw === 'null' || cleanup.get(storage)?.get(key) === raw) {
      retire(storage, { key, raw });
      continue;
    }
    let value: unknown;
    try { value = JSON.parse(raw); } catch { continue; }
    if (!validDraft(value)) continue;
    let original = 'original' in value && validDraft(value.original) ? value.original : undefined;
    const submitted = 'submitted' in value && validDraft(value.submitted) ? value.submitted : undefined;
    let uncertain: TaskDraft | undefined;
    if (current) {
      const settled = 'settled' in value && value.settled === true;
      if (submitted && original) {
        ({ original, uncertain } = reconcile(original, submitted, current, settled));
      } else if (original && equal(value, original)) continue; // Legacy ambiguous revert.
      const baseline = original && uncertain ? retryBaseline(original, uncertain, value) : original;
      if (observed(value, baseline, current)) {
        if (!uncertain || settled) retire(storage, { key, raw });
        continue;
      }
    }
    drafts.push({ key, raw, value, original, uncertain });
  }
  return drafts;
}

export function draftKeys(storage: DraftStorage, base: string, current?: TaskDraft) {
  return revisions(storage, base, current).map(({key}) => key);
}

/** One serialized writer per open task; drafts survive component removal and page reloads. */
export class TaskAutosave {
  private draft: TaskDraft;
  private saved: TaskDraft;
  private timer?: ReturnType<typeof setTimeout>;
  private flight?: Promise<boolean>;
  private active?: TaskDraft;
  private uncertain?: TaskDraft;
  private get saving() { return !!this.active; }
  private error = '';
  private clientError = '';
  private paused = false;
  private recovered = false;
  private storageError = false;
  private disposed = false;
  private revision?: Revision;
  constructor(private options: TaskAutosaveOptions) {
    this.draft = {...options.initial};
    this.saved = {...options.initial};
    const storage = options.storage;
    if (storage) {
      try {
        const [revision] = revisions(storage, options.key, options.initial);
        if (revision) {
          const { key, raw, value, original } = revision;
          this.revision = { key, raw };
          this.draft = Object.fromEntries(draftFields.map(field => [field, value[field]])) as TaskDraft;
          if (original) this.saved = original;
          this.uncertain = revision.uncertain;
          this.recovered = true;
        }
      } catch { this.storageError = true; }
    }
    this.emit();
  }
  private get dirty() { return !!this.uncertain || !equal(this.draft, this.saved); }
  get pending() { return this.saving || !!this.clientError || this.dirty; }
  // A Profile switch must replace the displayed fields and their baseline as
  // one operation. A dirty or in-flight revision belongs to its first writer.
  handoff(options: TaskAutosaveOptions): TaskAutosave {
    if (this.pending || this.options.key === options.key) return this;
    this.dispose();
    return new TaskAutosave(options);
  }
  private emit() {
    if (!this.disposed) this.options.changed({key:this.options.key,draft:{...this.draft},pending:this.pending,dirty:this.dirty,saving:this.saving,error:this.error,recovered:this.recovered,storageError:this.storageError});
  }
  private persist(settling = false) {
    try {
      if (!this.options.storage) throw new Error('Storage unavailable');
      const previous = this.revision;
      // A remounted editor may already have superseded the in-flight edit.
      if (settling && previous && this.options.storage.getItem(previous.key) !== previous.raw) return;
      if (this.pending) {
        const key = this.options.key + ':' + Date.now() + ':' + crypto.getRandomValues(new Uint32Array(4)).join('-');
        // The retry baseline can be a mix of the two snapshots. Preserve
        // both originals so a fresh read can tell which one actually landed.
        const raw = JSON.stringify({...this.draft, original:this.saved,
          submitted:this.active ?? this.uncertain, settled:!this.active && this.uncertain ? true : undefined});
        this.options.storage.setItem(key, raw);
        discovery.delete(this.options.storage);
        this.revision = { key, raw };
      } else this.revision = undefined;
      if (previous) retire(this.options.storage, previous);
      this.storageError = false;
    } catch { this.storageError = true; }
  }
  pause() { this.paused = true; clearTimeout(this.timer); }
  update(draft: TaskDraft, immediate = false, clientError = '') {
    this.clientError = clientError;
    this.paused = false;
    this.draft = {...draft};
    this.error = '';
    clearTimeout(this.timer);
    this.persist();
    this.emit();
    if (immediate) void this.flush();
    else if (this.pending) this.timer = setTimeout(() => void this.flush(), 3000);
  }
  flush(): Promise<boolean> {
    clearTimeout(this.timer);
    if (this.paused) return Promise.resolve(false);
    if (this.clientError) { this.error = this.clientError; this.emit(); return Promise.resolve(false); }
    if (this.flight) return this.flight;
    if (!this.pending) return Promise.resolve(true);
    // Defer work one microtask so even synchronous validation failures clear flight.
    this.flight = Promise.resolve().then(async () => {
      while (this.dirty) {
        const snapshot = {...this.draft};
        if (this.paused) return false;
        this.error = this.clientError || validationError(snapshot);
        if (this.error) { this.emit(); return false; }
        const original = this.uncertain ? retryBaseline(this.saved, this.uncertain, snapshot) : this.saved;
        const revision = this.revision;
        const retry = !!this.uncertain;
        this.active = mergeAttempt(this.saved, this.uncertain, snapshot);
        this.emit();
        try {
          await this.options.save(snapshot,original);
          this.uncertain = undefined;
          this.saved = snapshot;
          this.recovered = false;
        } catch (error) {
          if (!(error instanceof TaskSaveRejected)) this.uncertain = this.active;
          else if (!this.dirty && !this.clientError) return true;
          this.error = error instanceof Error ? error.message : 'Could not save. Your edits are kept; retry.';
          return false;
        } finally {
          this.active = undefined;
          if (!this.error || this.storageError) this.persist();
          // Refresh any stored attempt after a rejection or transport error.
          else if (retry || revision !== this.revision) this.persist(true);
          this.emit();
        }
      }
      return true;
    }).finally(() => { this.flight = undefined; });
    return this.flight;
  }
  // An explicit discard releases only this editor's revision. Other windows
  // and the independent Schedule journal can still own unsaved work.
  discard(latest: TaskDraft) {
    if (this.disposed || this.flight || this.paused) return;
    clearTimeout(this.timer);
    try {
      if (this.revision && this.options.storage?.getItem(this.revision.key) === this.revision.raw)
        this.options.storage.removeItem(this.revision.key);
    } catch {
      this.error = 'Could not remove the stored draft. Your edits are still here.';
      this.emit();
      return;
    }
    this.revision = undefined;
    this.uncertain = undefined;
    this.error = this.clientError = '';
    this.recovered = this.storageError = false;
    this.draft = {...latest};
    this.saved = {...latest};
    this.emit();
  }
  dispose() {
    clearTimeout(this.timer);
    this.disposed = true;
    // Do not abort a write already sent to the server. The latest local draft is retained.
  }
}

export type PendingTaskSave = { readonly pending: boolean; flush: () => Promise<boolean> };
export class TaskSaveGroup {
  private editors = new Set<PendingTaskSave>();
  private failures = 0;

  // Relationship writes start immediately. Join them to any current close
  // or navigation attempt, even if a row finishes while another is saving.
  async track(receipt: Promise<boolean>) {
    const stop = this.register({ pending: true, flush: () => receipt });
    try {
      if (!await receipt) this.failures++;
    } finally {
      stop();
    }
  }
  register(...editors: PendingTaskSave[]) {
    for (const editor of editors) this.editors.add(editor);
    return () => { for (const editor of editors) this.editors.delete(editor); };
  }
  private hasPending(except?: PendingTaskSave) {
    return [...this.editors].some(editor => editor !== except && editor.pending);
  }
  get pending() { return this.hasPending(); }
  async flush(except?: PendingTaskSave) {
    const failures = this.failures;
    // An edit can arrive while another editor's request is in flight.
    do {
      const results = await Promise.all([...this.editors].map(editor => editor === except || editor.flush()));
      if (this.failures !== failures || results.some(result => !result)) return false;
    } while (this.hasPending(except));
    return true;
  }
}
