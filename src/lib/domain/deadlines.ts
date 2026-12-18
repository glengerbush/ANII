import { durationMinutes, type TaskState } from './rules';

export type DeadlineTask={id:number;title:string;state:TaskState;due_at:string|null;duration_bucket:string|null;remaining_effort_minutes:number|null;lead_time_days:number};
export type DeadlineEdge={task_id:number;prerequisite_task_id:number};
export type DeadlineForecast={taskId:number;title:string;dueAt:string;startBy:string|null;effortMinutes:number;workDays:number|null;leadDays:number;bufferDays:number;incompleteEstimates:string[];prerequisites:{id:number;title:string}[]};

function dateNumber(value:string){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return null;
  const time=Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===value?time:null;
}

// A conservative start estimate: all remaining effort plus the longest chain of
// calendar lead times. Parallel branches share effort capacity; shared ancestors
// count once. Completed prerequisites stop traversal.
export function forecastDeadlines(tasks:DeadlineTask[],edges:DeadlineEdge[],date:string,capacity:number,bufferDays:number):DeadlineForecast[]{
  const now=dateNumber(date);if(now===null)throw new Error('Invalid planning date');
  const byId=new Map(tasks.map(task=>[task.id,task]));const parents=new Map<number,number[]>();
  for(const edge of edges){
    if(!parents.has(edge.task_id))parents.set(edge.task_id,[]);
    parents.get(edge.task_id)!.push(edge.prerequisite_task_id);
  }
  const forecasts:DeadlineForecast[]=[];
  for(const task of tasks){
    const due=task.due_at?dateNumber(task.due_at.slice(0,10)):null;
    if(task.state!=='open'||due===null||due<=now)continue;
    // Finish each node after its prerequisites. Explicit frames keep deep
    // plans off the JS call stack, and each shared prerequisite contributes effort once.
    const included = new Map<number, DeadlineTask>();
    const leadCache = new Map<number, number>();
    const stack = [{ id: task.id, finish: false }];
    while (stack.length) {
      const { id, finish } = stack.pop()!;
      const node = byId.get(id);
      if (!node || node.state === 'completed' || leadCache.has(id)) continue;
      const dependencies = parents.get(id) ?? [];
      if (finish) {
        let longest = 0;
        for (const parent of dependencies) longest = Math.max(longest, leadCache.get(parent) ?? 0);
        leadCache.set(id, node.lead_time_days + longest);
        continue;
      }
      if (included.has(id)) throw new Error('Dependency cycle');
      included.set(id, node);
      stack.push({ id, finish: true });
      for (let i = dependencies.length - 1; i >= 0; i--) stack.push({ id: dependencies[i], finish: false });
    }
    const leadDays = leadCache.get(task.id)!;
    let effortMinutes=0;const incompleteEstimates:string[]=[];
    for(const node of included.values()){
      effortMinutes+=node.remaining_effort_minutes??durationMinutes[node.duration_bucket??'']??0;
      if(node.state==='dropped'||(node.remaining_effort_minutes===null&&(!node.duration_bucket||node.duration_bucket==='2h+')))incompleteEstimates.push(node.title);
    }
    const workDays=effortMinutes===0?0:capacity>0?Math.ceil(effortMinutes/capacity):null;
    // Beyond the four-digit calendar, retain the warning without emitting
    // a negative (or invalid) ISO date. A null workDays still means zero capacity.
    const start=workDays===null?null:due-(workDays+leadDays+bufferDays)*86_400_000;
    const startBy=start===null||start<Date.UTC(1000,0,1)?null:new Date(start).toISOString().slice(0,10);
    if(startBy!==null&&startBy>date)continue;
    forecasts.push({taskId:task.id,title:task.title,dueAt:task.due_at!,startBy,effortMinutes,workDays,leadDays,bufferDays,incompleteEstimates,prerequisites:[...included.values()].filter(node=>node.id!==task.id).map(({id,title})=>({id,title}))});
  }
  return forecasts.sort((a,b)=>(a.startBy??'').localeCompare(b.startBy??'')||a.dueAt.localeCompare(b.dueAt)||a.taskId-b.taskId);
}
