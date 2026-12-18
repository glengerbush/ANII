import { calendarDate } from '../calendar';
import { completionRecipients, registrationInstant } from '../domain/completion';
import { moveProjectSlots, projectOrder } from '../domain/project-order';
import { blockedChanges } from './outbox';
import {
  changeVisibility,
  historicalDismissal,
  moveBacklog,
  moveNow,
  queueSchedule,
  queueBlock,
  reconcilePlacements,
  sectionRows,
  visible,
  type PlacementRow,
} from '../domain/placements';
import {
  priorChoreCoverage,
  accrueChore,
  choreOwner,
  choreThrough,
  choreTurn,
  choreTurnBlock,
  checkedChoreDates,
  choreBoundary,
} from '../domain/chores';
import { projectMembershipBlock, wouldCreateCycle } from '../domain/rules';

import {
  inspectListMove,
  inspectNowMove,
  moveGroup,
  observe,
  type Entity,
  type Row,
} from '../domain/observation';
export type { Row } from '../domain/observation';
export type RecordData = { kind: string; publicId: string; revision: number; value: Row | null };
export type Command = {
  operationId: string;
  actor: string;
  day: string;
  sequence: number;
  action: Row;
  dependsOn: string[];
};
export type Pending = {
  command: Command;
  title: string;
  person: string;
  original: Row;
  profileNames?: Record<string, string>;
  problem?: string;
  current?: Row;
  reviewDay?: string;
  changesSchedule?: boolean;
};
export type Replica = {
  identity: { serverId: string; generation: string };
  deviceId: string;
  cursor: number;
  sequence: number;
  records: Record<string, RecordData>;
  pending: Pending[];
  synced: number;
  timeZone: string;
  // Only present during a native evaluation of pre-snapshot changes.
  registrationDays?: Record<string, string>;
  profileId: number;
  preferences: Row;
  quarantine?: boolean;
  profileDirty?: boolean;
};

// Keep temporary numeric identifiers in the range accepted by the native UI.
// Commands and relationships across devices always refer to stable public IDs.
export function temporary(key: string) {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (Math.imul(31, hash) + key.charCodeAt(i)) >>> 0;
  return 1_000_000_000 + (hash % 1_000_000_000);
}
export function required<T>(value: T | undefined | null, message = 'This item is no longer available.'): T {
  if (value == null) throw new Error(message);
  return value;
}
const ordered = (a: Row, b: Row) => a.position - b.position || a.task_id - b.task_id;
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

/** A disposable projection. Rebuild from the confirmed base plus the durable outbox. */
export class Plan {
  private tables = new Map<string, Row[]>();
  private keys = new Map<string, Row>();
  constructor(private replica: Replica) {
    for (const r of Object.values(replica.records)) if (r.value) this.add(r.kind, { ...r.value, key: r.publicId, rev: r.revision });
  }
  rows(kind: string) {
    if (!this.tables.has(kind)) this.tables.set(kind, []);
    return this.tables.get(kind)!;
  }
  add(kind: string, row: Row) {
    if (row.key) this.keys.set(row.key, row);
    this.rows(kind).push(row);
    return row;
  }
  remove(kind: string, match: (r: Row) => boolean) {
    this.tables.set(
      kind,
      this.rows(kind).filter((r) => {
        if (!match(r)) return true;
        if (r.key) this.keys.delete(r.key);
        return false;
      }),
    );
  }
  get(kind: string, key: string) {
    const row = this.keys.get(key);
    if (!row || !this.rows(kind).includes(row)) throw new Error('Missing ' + kind.replaceAll('_', ' ') + '.');
    return row;
  }
  findById(kind: string, id: number) {
    const rows = this.rows(kind);
    const exact = rows.find((r) => r.id === id);
    if (exact || id < 1_000_000_000 || !Number.isSafeInteger(id)) return exact;
    // A stale local route may match two different server records after
    // another device syncs. Never pick a destination based on pull order.
    const aliases = rows.filter((r) => r.key && temporary(r.key) === id);
    return aliases.length === 1 ? aliases[0] : undefined;
  }
  availableKey(kind: string, key: string) {
    const id = temporary(key);
    return !this.keys.has(key) && !this.rows(kind).some((r) => r.id === id || (r.key && temporary(r.key) === id));
  }
  byId(kind: string, id: number) {
    return required(this.findById(kind, id));
  }
  person(key: string) {
    return this.get('profiles', key).id as number;
  }
  keyFor(kind: Entity, id: number): string {
    return this.byId(kind, id).key;
  }
  dismissedProfiles(taskId: number, day: string) {
    return this.rows('task_day_hides')
      .filter(h => h.task_id === taskId && h.hide_date === day)
      .map(h => h.profile_id as number);
  }
  schedule(id: number) {
    return this.rows('task_schedules').find((s) => s.task_id === id);
  }
  // Build once per read, after replay. A mutation can change both schedules and hides.
  visibilityFor(day: string) {
    const schedules = new Map(this.rows('task_schedules').map((r) => [r.task_id, r]));
    const hidden = new Map<number, Set<number>>();
    for (const h of this.rows('task_day_hides')) {
      if (h.hide_date !== day) continue;
      if (!hidden.has(h.profile_id)) hidden.set(h.profile_id, new Set());
      hidden.get(h.profile_id)!.add(h.task_id);
    }
    return (task: Row, person: number) => {
      const s = schedules.get(task.id);
      return {
        state: task.state,
        start_date: s?.start_date ?? null,
        assignee_id: s?.assignee_id ?? null,
        hidden: hidden.get(person)?.has(task.id) ?? false,
      };
    };
  }
  moveVersion(person: number, task: number): number {
    return (
      this.rows('task_placements').find((r) => r.profile_id === person && r.task_id === task)?.moveVersion ??
      0
    );
  }
  private storePlacements(person: number, changes: PlacementRow[], moved?: number) {
    if (!changes.length) return;
    const placements = new Map(
      this.rows('task_placements')
        .filter((r) => r.profile_id === person)
        .map((r) => [r.task_id, r]),
    );
    for (const row of changes) {
      const existing = placements.get(row.task_id);
      if (existing && moved === row.task_id) existing.moveVersion = (existing.moveVersion ?? 0) + 1;
      if (existing) Object.assign(existing, row);
      else this.add('task_placements', { profile_id: person, ...row });
    }
  }
  placements(person: number, day: string, visibility = this.visibilityFor(day)) {
    const positions = new Map(
      this.rows('task_placements')
        .filter((r) => r.profile_id === person)
        .map((r) => [r.task_id, r]),
    );
    const inputs = this.rows('tasks').map((t) => {
      const p = positions.get(t.id);
      return {
        task_id: t.id,
        created_at: t.created_at,
        ...visibility(t, person),
        position: p?.position ?? null,
        queued: p?.queued ?? null,
        focus_position: p?.focus_position ?? null,
      };
    });
    const { backlog, changes } = reconcilePlacements(inputs, person, day);
    this.storePlacements(person, changes);
    return backlog;
  }
  private placeAll(day: string) {
    const visibility = this.visibilityFor(day);
    for (const profile of this.rows('profiles')) this.placements(profile.id, day, visibility);
  }
  projectSlots(projectId?: number, tasks: ReadonlyMap<number, Row> = new Map(this.rows('tasks').map(task => [task.id, task]))) {
    return this.rows('task_projects').flatMap(link => {
      if (projectId !== undefined && link.project_id !== projectId) return [];
      const task = tasks.get(link.task_id);
      if (!task) return [];
      return [{ link, task_id: link.task_id, position: link.position, state: task.state, created_at: task.created_at }];
    });
  }
  projectGroup(id: number) {
    return this.projectSlots(id).filter(slot => slot.state === 'open').sort(projectOrder).map(slot => slot.link);
  }
  group(a: Row, person: number, day: string) {
    return moveGroup(this, a, person, day);
  }
  assignees(id: number) {
    return this.rows('chore_assignees')
      .filter((r) => r.chore_id === id)
      .sort(ordered)
      .map((r) => r.profile_id as number);
  }
  accrue(day: string, chores = this.rows('chores')) {
    for (const c of chores) {
      const span = accrueChore(c.active, c.generated_through, c.rule, day);
      if (!span) continue;
      if (span.count) {
        const current = this.outstanding(c.id);
        if (current) {
          current.last_due_date = span.last;
          current.occurrence_count += span.count;
          current.revision++;
        } else {
          const ids = this.assignees(c.id),
            key = c.key + span.first;
          this.add('chore_occurrences', {
            key,
            id: temporary(key),
            chore_id: c.id,
            due_date: span.first,
            last_due_date: span.last,
            occurrence_count: span.count,
            assignee_id: choreOwner(ids, c.next_assignee),
            completed_at: null,
            completed_by: null,
            revision: 0,
          });
        }
      }
      c.generated_through = span.through;
    }
  }
  outstanding(id: number) {
    return this.rows('chore_occurrences').find((o) => o.chore_id === id && !o.completed_at);
  }
  private prepareDefinition(c: Row, day: string, a: Row) {
    const open = this.outstanding(c.id);
    const before = JSON.parse(a.before);
    const rewind = priorChoreCoverage(
      { active: c.active, rule: c.rule, generated_through: c.generated_through, turnVersion: c.turnVersion },
      open && {
        due_date: open.due_date,
        last_due_date: open.last_due_date,
        occurrence_count: open.occurrence_count,
        assignee_id: open.assignee_id,
      },
      day,
      before,
      choreOwner(this.assignees(c.id), c.next_assignee),
    );
    if (!rewind) return;
    if (
      before.revision !== c.revision ||
      (before.outstanding &&
        before.outstanding.person !==
          (open?.assignee_id == null ? null : this.keyFor('profiles', open.assignee_id)))
    )
      throw Error('Review the current occurrence.');
    if (rewind.trim && open) {
      if (rewind.prior)
        Object.assign(open, {
          occurrence_count: rewind.prior.count,
          last_due_date: rewind.prior.last,
          revision: open.revision + 1,
        });
      else this.remove('chore_occurrences', (o) => o === open);
    }
    c.generated_through = day;
  }
  occurrence(a: Row) {
    const c = this.get('chores', a.target);
    return required(
      this.rows('chore_occurrences').find((o) => o.chore_id === c.id && o.due_date === a.due),
      'This chore occurrence changed.',
    );
  }
  projectMembers(id: number) {
    return this.rows('task_projects')
      .filter((r) => r.project_id === id)
      .map((r) => this.keyFor('tasks', r.task_id));
  }
  labels(task: number) {
    return this.rows('task_projects')
      .filter((r) => r.task_id === task)
      .map((r) => this.keyFor('projects', r.project_id));
  }
  dependencies(task: number) {
    return this.rows('dependencies')
      .filter((r) => r.task_id === task || r.prerequisite_task_id === task)
      .map((r) => this.keyFor('tasks', r.task_id) + '/' + this.keyFor('tasks', r.prerequisite_task_id));
  }
  linked(task: number, kind: 'projects' | 'tasks', id: number) {
    if (kind === 'projects')
      return this.rows('task_projects').some((r) => r.task_id === task && r.project_id === id);
    return this.rows('dependencies').some((r) => r.task_id === task && r.prerequisite_task_id === id);
  }
  observe(a: Row, person: number, day: string) {
    return observe(this, a, person, day);
  }
  // A review decision must be tied to both the displayed Schedule and the
  // exact Task revision. These extra fields stay out of the wire precondition.
  reviewValues(a: Row, person: number, day: string): Row {
    if (a.op === 'nowMove') {
      const { rows, original, blocked } = inspectNowMove(this, a, person, day);
      const section = original.section;
      const group = section ? sectionRows(rows, section) : [];
      const id = this.get('tasks', a.target).id;
      const i = group.findIndex((r) => r.task_id === id);
      const neighbor = (index: number) => (group[index] ? this.keyFor('tasks', group[index].task_id) : null);
      return { ...original, before: neighbor(i - 1), after: neighbor(i + 1), blocked };
    }
    if (a.op === 'backlogMove' || a.op === 'projectMove') {
      const { original, blocked } = inspectListMove(this, a, person, day);
      return { ...original, blocked };
    }
    const current = this.observe(a, person, day);
    if (a.op === 'dependency') return { ...current, blocked: this.prerequisite(a).blocked };
    if (a.op === 'check') {
      const blocked =
        a.on && current.through > day
          ? 'Use the server version and review the new dates before checking this chore.'
          : choreTurnBlock(a.on, this.newerTurn(this.occurrence(a)));
      return { ...current, blocked };
    }
    if (a.op === 'assignChore' && current.completed)
      return { ...current, blocked: 'Reopen the chore before assigning it.' };
    if (a.op === 'schedule' && a.start && current.state !== 'open')
      return { ...current, blocked: 'Reopen this task before scheduling it.' };
    if (a.op === 'projectState' || a.op === 'deleteProject') {
      const project = this.get('projects', a.target);
      return { ...current, name: project.name, rev: project.rev };
    }
    if (a.op === 'link' && a.on)
      return {
        ...current,
        blocked: projectMembershipBlock(this.get('projects', a.ref).state, current.linked),
      };
    if (a.op === 'queue') return { ...current, blocked: this.queueBlock(a, person, day) };
    if (a.op !== 'state' && a.op !== 'deleteTask') return current;
    const task = this.get('tasks', a.target);
    return { ...current, title: task.title, details: task.details, rev: task.rev };
  }
  link(task: number, project: number) {
    const members = this.rows('task_projects').filter((r) => r.project_id === project);
    if (!members.some((r) => r.task_id === task))
      this.add('task_projects', {
        task_id: task,
        project_id: project,
        moveVersion: JSON.parse(this.byId('tasks', task).priorMoves ?? '{}')[project] ?? 0,
        position: Math.max(-1, ...members.map((m) => m.position)) + 1,
      });
  }
  private newerTurn(o: Row) {
    return this.rows('chore_occurrences').some((r) => r.chore_id === o.chore_id && r.due_date > o.due_date);
  }
  // Resolve and validate both ends before mutating the projection. Removing
  // an outgoing edge from this task cannot change a path back to it.
  private prerequisite(a: Row) {
    const id = this.get('tasks', a.target).id;
    const pre = this.get('tasks', a.ref).id;
    const old = a.old ? this.get('tasks', a.old).id : undefined;
    const linked = this.linked(id, 'tasks', pre);
    let blocked;
    if (old !== undefined && !this.linked(id, 'tasks', old))
      blocked = 'The previous prerequisite changed. Review the task first.';
    else if (old !== undefined && old !== pre && linked) blocked = 'This prerequisite already exists.';
    else if (
      a.on &&
      !linked &&
      wouldCreateCycle(
        this.rows('dependencies').map((r) => [r.task_id, r.prerequisite_task_id]),
        id,
        pre,
      )
    )
      blocked = 'Dependency would create a cycle.';
    return { pre, old, linked, blocked };
  }
  private queueBlock(a: Row, person: number, day: string) {
    const task = this.get('tasks', a.target);
    const owner = this.schedule(task.id)?.assignee_id;
    return queueBlock(this.visibilityFor(day)(task, owner ?? person), person, day, a.on);
  }
  private setSchedule(task: number, start: string | null, person: number | null, day: string) {
    this.advanceSchedule(task, start, person);
    this.remove('task_schedules', (s) => s.task_id === task);
    this.remove('task_day_hides', (h) => h.task_id === task && h.hide_date === day);
    if (start) this.add('task_schedules', { task_id: task, start_date: start, assignee_id: person });
  }
  private advanceSchedule(task: number, start: string | null, owner: number | null) {
    const current = this.schedule(task);
    if ((current?.start_date ?? null) === start && (current?.assignee_id ?? null) === owner) return;
    const row = this.byId('tasks', task);
    row.scheduleVersion = (row.scheduleVersion ?? 0) + 1;
  }
  private changeState(task: Row, action: Row, person: number, day: string) {
    if (task.state === (action.on ? 'completed' : 'open')) return;
    task.stateVersion = (task.stateVersion ?? 0) + 1;
    this.remove('task_completions', (r) => r.task_id === task.id);
    if (action.on) {
      const visibility = this.visibilityFor(day);
      const profiles = this.rows('profiles').map(p => ({ id:p.id, key:p.key, created_at:p.created_at }));
      const recipients = completionRecipients(profiles, person, day, action.profilesSeen,
        p => this.replica.registrationDays?.[p.key] ?? calendarDate(this.replica.timeZone, registrationInstant(p.created_at)),
        id => visible(visibility(task, id), id, day));
      for (const id of recipients)
        this.add('task_completions', {
          task_id: task.id, profile_id: id, day_date: day, completed_at: stamp(),
        });
    }
    task.state = action.on ? 'completed' : 'open';
    task.completionActor = action.on ? person : null;
    task.completed_at = action.on ? stamp() : null;
  }
  apply({ action: a, actor, day, sequence }: Command, planDay = day) {
    this.accrue(day);
    const key = a.publicId ?? a.target;
    // An overlapping pull can contain a creation before its upload receipt
    // arrives. Project later edits onto the confirmed row, keeping the original
    // command pending until the server confirms this device's operation.
    if ((a.kind === 'createProject' || a.kind === 'createTask' || a.op === 'newChore') && this.keys.has(key))
      return;
    const fresh = { key, id: temporary(key), rev: 1, created_at: stamp(), completed_at: null };
    if (a.kind === 'createProject') {
      this.add('projects', { ...fresh, name: a.name, state: 'active' });
      return;
    }
    if (a.kind === 'createTask') {
      // Unattributed drafts belong in Backlog, never in the fallback Profile's Queue.
      const person = this.rows('profiles').find((p) => p.key === actor)?.id ?? null;
      this.add('tasks', {
        ...fresh,
        title: a.title,
        details: a.details ?? '',
        state: 'open',
        creator_id: person,
        duration_bucket: null,
        due_at: null,
        remaining_effort_minutes: null,
        lead_time_days: 0,
        ...a.estimates,
      });
      // The draft stays visible in Backlog even when its Project is gone.
      const parent = a.project && this.rows('projects').find((p) => p.key === a.project);
      if (parent && !projectMembershipBlock(parent.state)) this.link(fresh.id, parent.id);
      if (a.queue && person !== null)
        changeVisibility(day, planDay, d => this.placeAll(d), d => this.setSchedule(fresh.id, d, person, d));
      else this.placeAll(planDay);
      return;
    }
    if (a.kind === 'editTask') {
      Object.assign(this.get('tasks', key), a.changes);
      return;
    }
    const person = this.person(actor);
    if (a.kind === 'renameProject') {
      this.get('projects', key).name = a.name;
      return;
    }
    if (a.op === 'projectState') {
      const p = this.get('projects', key);
      if ((p.state === 'archived') === a.on) return;
      p.stateVersion = (p.stateVersion ?? 0) + 1;
      p.state = a.on ? 'archived' : 'active';
      // SQLite records confirmation time. Before that, order by local action sequence.
      p.completed_at = null;
      p.completion_day = a.on ? day : null;
      p.completionSequence = a.on ? sequence : 0;
      return;
    }
    if (a.op === 'deleteProject') {
      const p = this.get('projects', key);
      this.remove('task_projects', (r) => r.project_id === p.id);
      this.remove('projects', (r) => r === p);
      return;
    }
    if (['editChore', 'newChore', 'active', 'assignChore', 'check'].includes(a.op)) {
      // Resolve the full rotation before changing any local Chore fields.
      const rotation = a.people?.map((key: string) => this.person(key));
      const c =
        a.op === 'newChore'
          ? this.add('chores', {
              ...fresh,
              next_assignee: 0,
              revision: 0,
              active: 1,
              generated_through: null,
            })
          : this.get('chores', key);
      if (a.op === 'editChore' || (a.op === 'active' && !!c.active !== a.on))
        this.prepareDefinition(c, day, a);
      if (a.op === 'check' || a.op === 'assignChore') {
        const o = this.occurrence(a);
        const checked = checkedChoreDates(
          { active: c.active, rule: c.rule, boundary: c.boundary },
          o.due_date, day, a.op === 'assignChore' ? 'assign' : a.on, JSON.parse(a.before), this.observe(a, person, day),
        );
        if (!checked) return;
        if (a.op === 'assignChore') {
          o.assignee_id = a.owner ? this.person(a.owner) : null;
        } else {
          c.next_assignee = choreTurn(c.next_assignee, a.on, this.newerTurn(o), this.assignees(c.id).length);
          c.turnVersion = (c.turnVersion ?? 0) + 1;
          // Replaying multiple days reconstructs identical timestamps. Keep Undo on the latest turn.
          o.completionSequence = a.on ? sequence : 0;
          o.completed_at = a.on ? stamp() : null;
          o.completed_by = a.on ? person : null;
          if (checked.split) {
            o.last_due_date = checked.through;
            o.occurrence_count = checked.count;
            const through = c.generated_through;
            c.generated_through = day;
            this.accrue(through, [c]);
          }
        }
        o.revision++;
      } else if (a.op === 'active') {
        if (!!c.active === a.on) return;
        c.active = Number(a.on);
        c.revision++;
        c.generated_through = choreThrough(c.generated_through, day, a.on);
      } else {
        c.title = a.title;
        c.notes = a.notes;
        c.rule = JSON.stringify(a.rule);
        if (a.op === 'editChore') {
          c.revision++;
          c.generated_through = choreThrough(c.generated_through, day);
        }
        this.remove('chore_assignees', (r) => r.chore_id === c.id);
        rotation.forEach((id: number, i: number) =>
          this.add('chore_assignees', { chore_id: c.id, profile_id: id, position: i }),
        );
      }
      this.accrue(day);
      if (a.op === 'editChore' || a.op === 'active') {
        const o = this.outstanding(c.id);
        c.boundary = JSON.stringify(choreBoundary(day, o && {
          due_date: o.due_date, last_due_date: o.last_due_date, occurrence_count: o.occurrence_count,
        }));
      }
      return;
    }
    const task = this.get('tasks', key),
      id = task.id;
    if (a.op === 'queue' && !a.on && historicalDismissal(day, planDay, task.state)) {
      if (task.state === 'completed' && task.completionActor != null && person !== task.completionActor)
        this.remove('task_completions', (r) => r.task_id === id && r.profile_id === person && r.day_date === day);
      if (!this.visibilityFor(day)(task, person).hidden)
        this.add('task_day_hides', { task_id: id, profile_id: person, hide_date: day });
      return;
    }
    // Preserve each recipient's personal order between consecutive offline
    // changes, even when only the acting Profile is looking at Now.
    const updateVisibility = (change: (actionDay: string) => void) =>
      changeVisibility(day, planDay, d => this.placeAll(d), change);
    switch (a.op) {
      case 'deleteTask':
        for (const table of [
          'task_schedules',
          'task_day_hides',
          'task_completions',
          'task_projects',
          'task_placements',
          'dependencies',
        ])
          this.remove(table, (r) => r.task_id === id || r.prerequisite_task_id === id);
        this.remove('tasks', (r) => r === task);
        break;
      case 'state':
        updateVisibility(d => this.changeState(task, a, person, d));
        break;
      case 'schedule':
        updateVisibility(d => this.setSchedule(id, a.start, a.owner ? this.person(a.owner) : null, d));
        break;
      case 'queue': {
        const blocked = this.queueBlock(a, person, day);
        if (blocked) throw Error(blocked);
        updateVisibility(actionDay => {
          this.remove(
            'task_day_hides',
            (h) => h.task_id === id && h.profile_id === person && h.hide_date === actionDay,
          );
          if (!a.on) this.add('task_day_hides', { task_id: id, profile_id: person, hide_date: actionDay });
          else {
            const s = this.schedule(id);
            const next = queueSchedule(s?.start_date ?? null, s?.assignee_id ?? null, person, actionDay);
            this.advanceSchedule(id, next.start_date, next.assignee_id);
            if (s) Object.assign(s, next);
            else this.add('task_schedules', { task_id: id, ...next });
          }
        });
        break;
      }
      case 'link': {
        const p = this.get('projects', a.ref);
        if (a.on) {
          const blocked = projectMembershipBlock(p.state, this.linked(id, 'projects', p.id));
          if (blocked) throw Error(blocked);
          this.link(id, p.id);
        } else {
          const membership = this.rows('task_projects').find((r) => r.task_id === id && r.project_id === p.id);
          if (membership) {
            task.priorMoves = JSON.stringify({ ...JSON.parse(task.priorMoves ?? '{}'), [p.id]: membership.moveVersion ?? 0 });
            this.remove('task_projects', (r) => r === membership);
          }
        }
        break;
      }
      case 'dependency': {
        const { pre, old, linked, blocked } = this.prerequisite(a);
        if (blocked) throw Error(blocked);
        if (a.on && linked) break;
        if (!a.on || old !== undefined)
          this.remove('dependencies', (r) => r.task_id === id && r.prerequisite_task_id === (old ?? pre));
        if (a.on) this.add('dependencies', { task_id: id, prerequisite_task_id: pre });
        break;
      }
      case 'backlogMove':
        this.storePlacements(
          person,
          moveBacklog(this.placements(person, planDay), id, this.get('tasks', a.ref).id, a.edge, a.group),
          id,
        );
        break;
      case 'nowMove': {
        const { rows, blocked, position } = inspectNowMove(this, a, person, planDay);
        if (blocked) throw Error(blocked);
        this.storePlacements(person, moveNow(rows, id, a.section, position).changes, id);
        break;
      }
      case 'projectMove': {
        const slots = this.projectSlots(this.get('projects', a.project).id);
        const moved = moveProjectSlots(slots, id, this.get('tasks', a.ref).id, a.edge);
        moved.forEach(({link}, position) => {
          link.position = position;
          if (link.task_id === id) link.moveVersion = (link.moveVersion ?? 0) + 1;
        });
        break;
      }
      default:
        throw Error('Unsupported offline action.');
    }
  }
}

export function project(state: Replica, day: string, until?: string) {
  const plan = new Plan(state);
  const blocked = blockedChanges(state);
  for (const p of state.pending) {
    if (p.command.operationId === until) break;
    // Keep local creations visible even when their parent needs review.
    // Existing items show the confirmed values. Review holds the draft.
    const a = p.command.action;
    const draft =
      a.kind === 'createTask' ||
      a.kind === 'createProject' ||
      a.op === 'newChore' ||
      (!state.records[a.publicId ?? a.target] && (a.kind === 'editTask' || (a.op === 'queue' && a.on)));
    if (blocked.has(p.command.operationId) && !draft) continue;
    try {
      plan.apply(p.command, day);
    } catch {
      /* Deleted parents and invalid placements remain recoverable in Review. */
    }
  }
  plan.accrue(day);
  return plan;
}

// Adjacent rejected Schedules are skipped during replay and their observations
// only read the plan. Any intervening command, other kind of review or new
// day requires its own projection. Never reuse a Plan across publications.
export function reviewReader(state: Replica) {
  let previous: { index: number; day: string; plan: Plan } | undefined;
  return (index: number, day: string) => {
    const { command, problem } = state.pending[index];
    const { action, actor, operationId } = command;
    const schedule = problem && action.kind === 'change' && action.op === 'schedule';
    const plan = schedule && previous?.index === index - 1 && previous.day === day
      ? previous.plan
      : project(state, day, operationId);
    previous = schedule ? { index, day, plan } : undefined;
    return plan.reviewValues(action, plan.person(actor), day);
  };
}
