import { checkAssignment } from './plan-identity';

export type TaskFields = Readonly<Record<string, string | readonly string[]>>;
const common = {
  schedule:'schedule', state:'state', edit:'edit', deleteTask:'deleteTask', dependency:'dependency',
  removeDependency:'removeDependency', addProject:'addProject', removeProject:'removeProject', createProjectTag:'createProjectTag'
} as const;
export const taskOperations = {
  now:{...common, quickAdd:'quickAdd', section:'section', remove:'remove', reorder:'reorder', move:'moveNow'},
  backlog:{...common, create:'create', plan:'plan', move:'moveBacklog'},
  project:{...common, create:'createInProject', plan:'plan', move:'moveProject'},
  completed:common,
  calendar:{schedule:'schedule', unschedule:'unschedule'}
} as const;
export type TaskViewName = keyof typeof taskOperations;
type Values<T> = T[keyof T];
export type TaskOperation = Values<{[V in TaskViewName]: Values<typeof taskOperations[V]>}>;
export function taskOperation(view:string, action:string):TaskOperation|undefined {
  if (!Object.hasOwn(taskOperations,view)) return undefined;
  const operations = taskOperations[view as TaskViewName];
  return Object.hasOwn(operations,action) ? operations[action as keyof typeof operations] as TaskOperation : undefined;
}


// Compare the transition count seen at the click. A complete/reopen cycle
// changes it even when the Task returns to the same state.
export function checkCompletion(expected: string | undefined, current = 0) {
  if (expected !== undefined && expected !== String(current))
    throw Error('Task completion changed. Refresh and review the task before continuing.');
}

export function checkMove(expected: string | undefined, current: number) {
  if (expected !== undefined && expected !== String(current))
    throw Error('This task moved. Refresh before reordering.');
}

export function taskIntent(operation: TaskOperation, fields: Record<string,string>) {
  const idField = ['edit','state','deleteTask','section','remove','reorder','moveNow'].includes(operation)
    ? 'id' : 'taskId';
  // Use the operation's canonical ID for both identity checks and writes.
  // Older local editors sometimes supplied only the alternate spelling.
  const taskId = fields[idField] ?? fields[idField === 'id' ? 'taskId' : 'id'];
  const { state, planned = 'true', section, position, direction, edge, group } = fields;
  switch (operation) {
    case 'state':
      if (state !== 'open' && state !== 'completed') throw Error('Unsupported task state');
      break;
    case 'plan':
      if (planned !== 'true' && planned !== 'false') throw Error('Choose whether this task belongs in Now.');
      break;
    case 'dependency':
      if (Object.hasOwn(fields, 'kind')) throw Error('Dependency kinds are no longer supported. Reload and try again.');
      break;
    case 'schedule':
      checkAssignment(fields.assigneeId, fields.startDate);
      break;
    case 'reorder':
      if (direction !== 'up' && direction !== 'down') throw Error('Choose a valid direction.');
      break;
    case 'section':
    case 'moveNow':
      if (operation === 'moveNow' && (fields.anchorId !== undefined || edge !== undefined) &&
          (!Number.isSafeInteger(Number(fields.anchorId)) || !Number(fields.anchorId) || !['before','after'].includes(edge)))
        throw Error('Choose a valid destination task.');
      if (!['focus','also'].includes(section) ||
          (operation === 'moveNow' && (!position?.trim() || !Number.isSafeInteger(Number(position)))))
        throw Error('Choose a valid section and position.');
      break;
    case 'moveProject':
    case 'moveBacklog':
      if (!['before','after'].includes(edge) || (operation === 'moveBacklog' && !['queued','unqueued'].includes(group)))
        throw Error('Choose valid tasks to reorder.');
      break;
  }
  // Older Now clients sent positions alone. For ordered lists an omitted
  // version is valid only before the first move, even on a local save.
  const moveVersion = fields.moveVersion ??
    (operation === 'moveProject' || operation === 'moveBacklog' ? '0' : undefined);
  return { taskId, idField, moveVersion, queued: operation === 'plan' && planned === 'true', completed: state === 'completed' };
}
