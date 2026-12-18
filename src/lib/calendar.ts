/** Date-only arithmetic avoids DST and browser timezone shifts. */
export function validDate(value:string):boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)&&Number(value.slice(0,4))>=1000&&Number.isFinite(Date.parse(`${value}T12:00:00Z`))&&new Date(`${value}T12:00:00Z`).toISOString().slice(0,10)===value;
}
export function shiftDate(date:string,days:number):string {
  const value=new Date(`${date}T12:00:00Z`);value.setUTCDate(value.getUTCDate()+days);return value.toISOString().slice(0,10);
}
export function calendarDate(timeZone='local',instant=new Date()):string {
  if(timeZone==='local')return `${instant.getFullYear()}-${String(instant.getMonth()+1).padStart(2,'0')}-${String(instant.getDate()).padStart(2,'0')}`;
  const parts=new Intl.DateTimeFormat('en-US',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(instant);
  const part=(name:string)=>parts.find(part=>part.type===name)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}
// A saved URL can outlive a Profile. Keep the date and use the active
// Profile, so the selected option and the scheduled Tasks always agree.
export function calendarProfile(requested: string | null | undefined, active: number, exists: (id: number) => boolean) {
  if (requested === 'all') return requested;
  const id = Number(requested);
  return String(Number.isSafeInteger(id) && id > 0 && exists(id) ? id : active);
}

export function calendarRange(anchor:string,view:'week'|'month') {
  const min = '1000-01-01', max = '9999-12-31';
  const value = new Date(anchor + 'T12:00:00Z');
  const monthDay = (offset: number, day: number) =>
    new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + offset, day, 12)).toISOString().slice(0, 10);
  const weekday = (date: string) => (new Date(date + 'T12:00:00Z').getUTCDay() + 6) % 7;
  const first = view === 'month' ? monthDay(0, 1) : anchor;
  const last = view === 'month' ? monthDay(1, 0) : anchor;

  // Cut only the unsupported cells from the two partial weeks. Do not
  // feed an expanded year back into shiftDate or compare it as YYYY-MM-DD.
  const start = shiftDate(first, -weekday(first));
  const end = shiftDate(last, 6 - weekday(last));
  const rangeStart = validDate(start) ? start : min;
  const rangeEnd = validDate(end) ? end : max;
  const days = [rangeStart];
  while (days[days.length - 1] < rangeEnd) days.push(shiftDate(days[days.length - 1], 1));

  // The corresponding weekday can be out of range even though the
  // adjacent week still has schedulable days.
  const before = view === 'month' ? monthDay(-1, 1) : shiftDate(anchor, -7);
  const after = view === 'month' ? monthDay(1, 1) : shiftDate(anchor, 7);
  const previous = rangeStart === min ? null : validDate(before) ? before : min;
  const next = rangeEnd === max ? null : validDate(after) ? after : max;
  return { rangeStart, rangeEnd, days, leadingDays: weekday(rangeStart), previous, next };
}

// History supports the entire four-digit range, including years before
// the earliest schedulable date. Never link to year zero or an expanded year.
export function historyDates(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < '0001-01-01' ||
      !Number.isFinite(Date.parse(date + 'T12:00:00Z')) || shiftDate(date, 0) !== date) return null;
  return {
    date,
    previousDate: date === '0001-01-01' ? null : shiftDate(date, -1),
    nextDate: date === '9999-12-31' ? null : shiftDate(date, 1),
  };
}
