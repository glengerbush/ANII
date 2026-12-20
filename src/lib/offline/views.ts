import { recentProjectsFirst } from '../domain/project-history';
import { backlogFilters, historyFilters, matchesText, scheduledOrder, type Scheduled } from '../domain/task-search';
import { planId } from '../domain/plan-identity';
import { nowPlacements, visible } from '../domain/placements';
import { calendarProfile, calendarRange, historyDates, validDate } from '../calendar';
import { nowWarnings, type WarningTask } from '../domain/now-warnings';
import { choreReads } from './chore-reads';
import { taskReads } from './task-reads';
import { project } from './commands';
import type { Replica, Row } from './plan';

export function snapshot(state: Replica, day: string, view: string, q: Row = {}, person = state.profileId) {
  const plan = project(state, day);
  const profiles = plan.rows('profiles').sort((a, b) => a.name.localeCompare(b.name));
  const activeProfile = profiles.find((p) => p.id === person) ?? profiles[0];
  if (!activeProfile) throw Error('No profiles available. Connect to sync.');
  person = activeProfile.id;
  const names = new Map(profiles.map(p => [p.id, p.name]));
  const profile = (id: number) => names.get(id) ?? null;
  const changed = new Set(state.pending.map(({ command: { action: a } }) => a.target ?? a.publicId));
  const raw = (data: Row, redirect?: 'projects') => ({
    redirect,
    apiVersion: 1,
    planId: planId(state.identity),
    planRevision: state.cursor,
    activeProfile,
    profiles,
    currentDate: day,
    settings: state.preferences,
    timeZone: state.timeZone,
    appearance: state.preferences,
    aiOnline: !!state.preferences.aiOnline,
    data,
  });
  if (view === 'chores') return raw(choreReads(plan, day, changed, profile));
  const { tasks, projects, members, blocked, details } = taskReads(plan, changed);
  const showCompleted = q.showCompleted === '1' || q.state === 'completed';
  const requested = view === 'project' ? plan.findById('projects', Number(q.id)) : undefined;
  const projectList = () => ({
    projects: projects.filter((p) => p.state === 'active'),
    showCompleted,
    completedProjects: projects.filter((p) => p.state === 'archived').sort(recentProjectsFirst),
  });
  if (view === 'projects' || (view === 'project' && !requested))
    return raw(projectList(), view === 'project' ? 'projects' : undefined);
  const { projectIds, projectNames, taskMeta } = details();
  const visibility = plan.visibilityFor(day);
  const placements = plan.placements(person, day, visibility);
  const versions = new Map(
    (requested
      ? plan.rows('task_projects').filter((r) => r.project_id === requested.id)
      : plan.rows('task_placements').filter((r) => r.profile_id === person)
    ).map((r) => [r.task_id, r.moveVersion ?? 0]),
  );
  const byTask = new Map(placements.map((r) => [r.task_id, r]));
  const allTasks: (Row & Scheduled & WarningTask)[] = tasks.map((t) => {
    const r = byTask.get(t.id),
      s = visibility(t, person),
      who = s.assignee_id;
    const owner = who && who !== person && visible(visibility(t, who), who, day) ? profile(who) : undefined;
    const names = projectNames.get(t.id) ?? [];
    return {
      ...t,
      key: t.key, due_at: t.due_at, duration_bucket: t.duration_bucket,
      pending: changed.has(t.key),
      moveVersion: versions.get(t.id) ?? 0,
      queued: !!r?.queued,
      section: r?.focus_position != null ? 'focus' : 'also',
      position: r?.focus_position ?? r?.position,
      project_ids: projectIds.get(t.id) ?? [],
      project_names: names,
      project_name: names[0] ?? null,
      start_date: s.start_date ?? null,
      assignee_id: who ?? null,
      assignee_name: profile(who),
      otherQueueOwner: owner,
      blocked: Number(blocked.has(t.id)),
    };
  });
  const lookup = new Map(allTasks.map((t) => [t.id, t]));
  const date = validDate(q.date ?? '') ? q.date : day;
  const calendar = () => {
    const mode = q.view === 'week' ? 'week' : 'month',
      range = calendarRange(date, mode),
      selectedProfile = calendarProfile(q.profile, person, id => profiles.some(p => p.id === id));
    return {
      ...range,
      date: day,
      anchor: date,
      view: mode,
      selectedProfile,
      searchTasks: allTasks.filter((t) => t.state === 'open'),
      tasks: allTasks
        .filter(
          (t) =>
            t.start_date !== null &&
            t.start_date >= range.rangeStart &&
            t.start_date <= range.rangeEnd &&
            (selectedProfile === 'all' || !t.assignee_id || t.assignee_id === Number(selectedProfile)),
        )
        .sort(scheduledOrder),
    };
  };
  if (view === 'calendar') return raw(calendar());
  const plannedTaskIds = placements.filter((r) => r.queued).map((r) => r.task_id);
  const shared = {
    date: day,
    calendarDate: day,
    allTasks,
    taskMeta,
    projects,
    plannedTaskIds,
    showCompleted,
  };
  if (requested) {
    const id = requested.id;
    return raw({
      ...shared,
      project: projects.find((p) => p.id === id),
      tasks: (members.get(id) ?? []).map((t) => lookup.get(t.id)!),
    });
  }
  // A local Project may acquire its SQLite ID while a filtered page is open.
  const selectedProject = plan.findById('projects', Number(q.project));
  const query = selectedProject ? { ...q, project: String(selectedProject.id) } : q;
  const availableProjects = projects.map(p => p.id);
  const filters = backlogFilters(query, profiles.map(p => p.id), availableProjects);
  const matchesSearch = (t: Row, search: ReturnType<typeof backlogFilters> | ReturnType<typeof historyFilters>) =>
    (!search.q || matchesText(t.title, t.details, search.q)) &&
    (search.project === 'none' ? !t.project_ids.length : !search.project || t.project_ids.includes(search.project));
  const matches = (t: Row) => {
    if (!matchesSearch(t, filters)) return false;
    if (filters.due && !t.due_at) return false;
    if (
      filters.assignee === 'unassigned'
        ? t.start_date
        : filters.assignee === 'everyone'
          ? !t.start_date || t.assignee_id
          : filters.assignee && t.assignee_id !== Number(filters.assignee)
    )
      return false;
    if (
      filters.creator === 'unknown'
        ? t.creator_id
        : filters.creator && t.creator_id !== Number(filters.creator)
    )
      return false;
    return true;
  };
  const ordered = placements.map((r) => lookup.get(r.task_id)!);
  const backlog = () => ({
    filters,
    tasks: ordered.filter((t) => matches(t) && (q.state !== 'blocked' || t.blocked)),
    completedTasks: allTasks
      .filter((t) => t.state === 'completed' && matches(t))
      .sort((a, b) => String(b.completed_at).localeCompare(String(a.completed_at)) || b.id - a.id),
  });
  if (view === 'backlog') return raw({ ...shared, ...backlog() });
  const history = plan
    .rows('task_completions')
    .filter((c) => c.profile_id === person && lookup.has(c.task_id))
    .sort((a, b) => b.day_date.localeCompare(a.day_date) || b.completed_at.localeCompare(a.completed_at) || b.task_id - a.task_id)
    .map((c) => ({ ...lookup.get(c.task_id), completion_day: c.day_date, day_completed_at: c.completed_at }));
  if (view === 'completed') {
    const dates = historyDates(q.date ?? day) ?? historyDates(day)!;
    const search = historyFilters(query, availableProjects);
    return raw({
      ...shared,
      ...dates,
      activeDate: day,
      mode: q.mode === 'all' ? 'all' : 'day',
      filters: search,
      tasks: history.filter(t => q.mode === 'all' ? matchesSearch(t, search) : t.completion_day === dates.date),
    });
  }
  const now = nowPlacements(placements).map(({ taskId, section, position }) => {
    // Now has section-relative positions. Keep Backlog and Calendar positions intact.
    const row = lookup.get(taskId)!;
    const task = view === 'tabs' ? { ...row } : row;
    task.section = section;
    task.position = position;
    return task;
  });
  const nowData = {
    tasks: now,
    dueChores: choreReads(plan, day, changed, profile, person).dueChores,
    completedTasks: history.filter((t) => t.completion_day === day),
    ...nowWarnings(now, day, Number(state.preferences.daily_capacity_minutes ?? 480)),
  };
  if (view !== 'tabs') return raw({ ...shared, ...nowData });

  // Android reads all bottom tabs in one pass. Send references into allTasks
  // for unchanged rows so large task descriptions only cross QuickJS once.
  const list = backlog(), grid = calendar();
  const ids = (rows: Row[]) => rows.map(t => t.id);
  return raw({
    shared,
    now: nowData,
    backlog: { ...list, tasks: ids(list.tasks), completedTasks: ids(list.completedTasks) },
    calendar: { ...grid, tasks: ids(grid.tasks), searchTasks: ids(grid.searchTasks) },
    projects: projectList(),
    chores: choreReads(plan, day, changed, profile),
  });
}
