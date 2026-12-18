import { z } from 'zod';
import { validDate, shiftDate } from '$lib/calendar';

const date = z.string().refine(validDate, 'Choose a valid date.');
const numbers = (min:number,max:number) => z.array(z.number().int().min(min).max(max)).max(max-min+1).refine(values=>new Set(values).size===values.length,'Selections must be unique.');
export const choreTitle = z.string().trim().min(1,'Enter a chore name.').max(300,'Chore names must be at most 300 characters.')
  .refine(title => !title.includes('\0'), 'Remove null characters from the chore name.');
export const choreRuleSchema = z.object({
  startDate: date,
  frequency: z.enum(['daily','weekly','monthly','yearly']),
  interval: z.number().int().min(1).max(1000),
  weekdays: numbers(0,6),
  monthDays: z.array(z.number().int().refine(n=>n===-1 || n>=1&&n<=31)).max(32).refine(v=>new Set(v).size===v.length),
  months: numbers(1,12)
}).strict();
export function choreRotation<T extends z.ZodType>(person: T) {
  return z.array(person).max(100).refine(ids => new Set(ids).size === ids.length, 'Choose each person once.');
}

export const choreInput = z.strictObject({
  title: choreTitle,
  notes: z.string().max(10_000).default(''),
  rule: choreRuleSchema,
  assigneeIds: choreRotation(z.number().int().positive()),
});

export function choreFlag(value: unknown) {
  if (value !== 'true' && value !== 'false') throw Error('Choose a valid chore state.');
  return value === 'true';
}

export type ChoreRule = z.infer<typeof choreRuleSchema>;
export type ChoreDefinition = {
  id:number; key?:string; title:string; notes:string; rule:ChoreRule; assigneeIds:number[];
  active:boolean; revision:number; nextDate:string|null;
};
export type ChoreOccurrence = {
  id:number; chore_id:number; title:string; notes:string; due_date:string;
  assignee_id:number|null; assignee_name:string|null; completed_at:string|null;
  completed_by:number|null; completed_by_name:string|null; revision:number; occurrence_count:number; last_due_date:string;
};
const utc = (date:string) => new Date(`${date}T12:00:00Z`);
const dayNumber = (date:string) => Math.floor(utc(date).getTime()/86_400_000);

/** Date-only recurrence: weeks start Monday; nonexistent month dates are skipped. */
export function occursOn(rule:ChoreRule,date:string):boolean {
  if(date<rule.startDate || !validDate(date))return false;
  const d=utc(date),start=utc(rule.startDate),month=d.getUTCMonth()+1,weekday=d.getUTCDay();
  if(rule.months.length&&!rule.months.includes(month))return false;
  if(rule.weekdays.length&&!rule.weekdays.includes(weekday))return false;
  const day=d.getUTCDate(),last=new Date(Date.UTC(d.getUTCFullYear(),month,0)).getUTCDate();
  if(rule.monthDays.length&&!rule.monthDays.includes(day)&&!(rule.monthDays.includes(-1)&&day===last))return false;
  switch(rule.frequency){
    case 'daily': return (dayNumber(date)-dayNumber(rule.startDate))%rule.interval===0;
    case 'weekly': {
      const week=(dayNumber(date)-(weekday+6)%7)-(dayNumber(rule.startDate)-(start.getUTCDay()+6)%7);
      return week%(rule.interval*7)===0 && (rule.weekdays.length>0||weekday===start.getUTCDay());
    }
    case 'monthly': return ((d.getUTCFullYear()-start.getUTCFullYear())*12+d.getUTCMonth()-start.getUTCMonth())%rule.interval===0 && (rule.monthDays.length>0||day===start.getUTCDate());
    case 'yearly': return (d.getUTCFullYear()-start.getUTCFullYear())%rule.interval===0 && (rule.months.length>0||month===start.getUTCMonth()+1) && (rule.monthDays.length>0||day===start.getUTCDate());
  }
}
export function* occurrenceDates(rule:ChoreRule,from:string,through:string):Generator<string> {
  from=from>rule.startDate?from:rule.startDate;
  if(from>through)return;
  const start=utc(rule.startDate),first=utc(from),end=utc(through);
  const iso=(d:Date)=>d.toISOString().slice(0,10);
  if(rule.frequency==='daily'){
    const offset=Math.max(0,Math.ceil((dayNumber(from)-dayNumber(rule.startDate))/rule.interval))*rule.interval;
    for(let n=dayNumber(rule.startDate)+offset;n<=dayNumber(through);n+=rule.interval){
      const date=iso(new Date(n*86_400_000));if(occursOn(rule,date))yield date;
    }
  }else if(rule.frequency==='weekly'){
    const anchor=dayNumber(rule.startDate)-(start.getUTCDay()+6)%7;
    const week=Math.max(0,Math.floor((dayNumber(from)-anchor)/(7*rule.interval)))*7*rule.interval;
    const weekdays=(rule.weekdays.length?rule.weekdays:[start.getUTCDay()]).map(n=>(n+6)%7).sort((a,b)=>a-b);
    for(let n=anchor+week;n<=dayNumber(through);n+=7*rule.interval)for(const weekday of weekdays){
      const date=iso(new Date((n+weekday)*86_400_000));if(date>=from&&date<=through&&occursOn(rule,date))yield date;
    }
  }else{
    const startMonth=start.getUTCFullYear()*12+start.getUTCMonth(),firstMonth=first.getUTCFullYear()*12+first.getUTCMonth(),lastMonth=end.getUTCFullYear()*12+end.getUTCMonth();
    const monthDays=rule.monthDays.length?rule.monthDays:[start.getUTCDate()];
    for(let month=firstMonth;month<=lastMonth;month++){
      const year=Math.floor(month/12),m=month%12;
      if(rule.frequency==='monthly'&&(month-startMonth)%rule.interval!==0)continue;
      if(rule.frequency==='yearly'&&((year-start.getUTCFullYear())%rule.interval!==0||!(rule.months.length?rule.months:[start.getUTCMonth()+1]).includes(m+1)))continue;
      const last=new Date(Date.UTC(year,m+1,0)).getUTCDate();
      const days=[...new Set(monthDays.map(n=>n===-1?last:n))].filter(n=>n<=last).sort((a,b)=>a-b);
      for(const day of days){const date=iso(new Date(Date.UTC(year,m,day,12)));if(date>=from&&date<=through&&occursOn(rule,date))yield date;}
    }
  }
}
export function nextChoreDate(rule:ChoreRule,after:string):string|null {
  if(after>='9999-12-31')return null;
  // Gregorian weekdays repeat every 400 years; the interval can lengthen that cycle.
  const finalYear=Math.min(9999,Math.max(Number(after.slice(0,4)),Number(rule.startDate.slice(0,4)))+400*rule.interval);
  for(const date of occurrenceDates(rule,shiftDate(after,1),`${finalYear}-12-31`))return date;
  return null;
}
export function describeChoreRule(rule:ChoreRule):string {
  const unit={daily:'day',weekly:'week',monthly:'month',yearly:'year'}[rule.frequency];
  const parts=[`Every ${rule.interval===1?'':`${rule.interval} `}${unit}${rule.interval===1?'':'s'}`];
  if(rule.weekdays.length)parts.push(rule.weekdays.map(n=>['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][n]).join(', '));
  if(rule.monthDays.length)parts.push(`on ${rule.monthDays.map(n=>n===-1?'the last day':String(n)).join(', ')}`);
  if(rule.months.length)parts.push(rule.months.map(n=>['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][n-1]).join(', '));
  return parts.join(' · ');
}

// Pausing keeps the current occurrence. Resuming can count today only if it
// hasn't already been processed, even if today's occurrence was completed.
export function choreThrough(previous:string|null,day:string,resuming=false) {
  const through=resuming?shiftDate(day,-1):day;
  return previous && previous>through ? previous : through;
}

/** Advance the recurrence once. A null result means no write is needed.
 * Even when no dates match, remember that we've checked through this day. */
export function accrueChore(active:number,through:string|null,encodedRule:string,day:string) {
  if(!active || (through && through>=day))return null;
  const rule=choreRuleSchema.parse(JSON.parse(encodedRule));
  const from=through?shiftDate(through,1):rule.startDate;
  let count=0,first='',last='';
  for(const date of occurrenceDates(rule,from,day)){
    if(!count)first=date;
    last=date;
    count++;
  }
  return {through:day,count,first,last};
}

// Participant removal can rebase a rotation to zero even after a check-off.
// Its predecessor then lives at the end of the remaining rotation.
function rotationIndex(turn:number,size:number) {
  return size ? (turn + size) % size : 0;
}

export function choreOwner(people:number[],turn:number) {
  return people.length?people[rotationIndex(turn,people.length)]:null;
}

// If the open occurrence loses its owner it stays shared. Its eventual
// completion must still advance to the next surviving participant.
export function removeChoreParticipant(people:number[],turn:number,removed:number,open:boolean) {
  const remaining=people.filter(id=>id!==removed);
  if(!remaining.length)return 0;
  const offset=Number(open);
  let next=choreOwner(people,turn+offset);
  if(next===removed)next=choreOwner(people,turn+offset+1);
  return rotationIndex(remaining.indexOf(next!)-offset,remaining.length);
}

type Dates = Pick<ChoreOccurrence,'due_date'|'last_due_date'|'occurrence_count'>;
export function choreBoundary(day:string,open:Dates|undefined) {
  return {day,first:open?.due_date,last:open?.last_due_date,count:open?.occurrence_count};
}

// The action day, not the last due date, is the cutoff. A turn retained
// through an edit or pause can end on a date the new rule would never produce.
export function checkedChoreDates(
  chore:{active:number;rule:string;boundary?:string|null},first:string,day:string,on:boolean | 'assign',
  before:Record<string,unknown>,current:Record<string,unknown>
) {
  const {through,count}=before;
  const changed=()=>Error('Review the changed chore dates.');
  if(typeof through!=='string'||!validDate(through)||through>day||through<first||
    typeof count!=='number'||!Number.isSafeInteger(count)||count<1||(count===1)!==(first===through))throw changed();
  if(on==='assign' && (before.completed || current.completed))
    throw Error('Reopen the chore before assigning it.');
  if(current.completed===on){
    if(on && (current.through!==through || current.count!==count))throw Error('A different range of dates was completed.');
    return;
  }
  if(current.rule!==before.rule||current.person!==before.person||current.turn!==before.turn||current.completed!==before.completed)
    throw Error('The chore or its turn changed. Review before continuing.');
  if(current.through===through && current.count===count)return {split:false} as const;
  if(!on||!chore.active||typeof current.through!=='string'||current.through<=day)throw changed();
  const suffix=accrueChore(1,day,chore.rule,current.through);
  if(!suffix?.count||suffix.last!==current.through||count+suffix.count!==current.count)throw changed();
  const boundary=chore.boundary && JSON.parse(chore.boundary);
  if(boundary && through<=boundary.day){
    if(first!==boundary.first||through!==boundary.last||count!==boundary.count)throw changed();
  }else if(through!==first&&!occursOn(choreRuleSchema.parse(JSON.parse(chore.rule)),through))throw changed();
  // Reassignment moves the whole outstanding turn, including later dates.
  if(on==='assign')return {split:false} as const;
  return {split:true,through,count} as const;
}

export function choreTurnBlock(completed:boolean,hasNewer:boolean) {
  if(!completed && hasNewer)return 'A newer occurrence already exists. Update that chore instead.';
}
export function choreTurn(turn:number,completed:boolean,hasNewer:boolean,participants:number) {
  const blocked=choreTurnBlock(completed,hasNewer);
  if(blocked)throw Error(blocked);
  if(completed)return turn+1;
  return turn>0?turn-1:rotationIndex(-1,participants);
}

// A peer may have read ahead using the old rule. Only undo a provable
// suffix of the still-open turn. A real check-off, undo or reassignment
// must never be erased by a delayed definition change.
type Coverage = {first:string;last:string;count:number;person:string|null};
export function priorChoreCoverage(
  chore:{active:number;rule:string;generated_through:string|null;turnVersion?:number},
  open:Pick<ChoreOccurrence,'due_date'|'last_due_date'|'occurrence_count'|'assignee_id'>|undefined,
  day:string, before:{turn?:number;outstanding?:Coverage|null}, owner:number|null
) {
  const through=chore.generated_through;
  if(!chore.active || !through || through<=day)return;
  const prior=before.outstanding;
  const changed=()=>new Error('The chore dates or turn changed. Review the current occurrence.');
  if(before.turn!==(chore.turnVersion??0)||prior===undefined)throw changed();
  const extra=accrueChore(1,day,chore.rule,through)!;
  if(!extra.count)return {trim:false};
  if(!open || open.last_due_date!==extra.last ||
    open.occurrence_count!==extra.count+(prior?.count??0))throw changed();
  if(!prior){
    if(open.due_date!==extra.first||open.assignee_id!==owner)throw changed();
  } else if(!Number.isSafeInteger(prior.count)||prior.count<1||open.due_date!==prior.first||
    !validDate(prior.last)||prior.last<prior.first||prior.last>day||
    (prior.count===1)!==(prior.first===prior.last))throw changed();
  return {trim:true,prior};
}
