const clock=/^(?:[01]\d|2[0-3]):[0-5]\d$/;
const iso=/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/;
const dayOfWeek=d=>new Date(d+'T00:00:00Z').getUTCDay()||7;

export function absoluteTime(raw) {
  if (typeof raw!=='string'||!iso.test(raw)) return;
  const date=raw.slice(0,10);
  const utc=Date.parse(date+'T00:00:00Z');
  if (!Number.isFinite(utc)||new Date(utc).toISOString().slice(0,10)!==date) return;
  const due=Date.parse(raw);
  if (Number.isFinite(due)) return due;
}

export function taskClock(timeZone) {
  const fmt=new Intl.DateTimeFormat('sv-SE',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const parts=at=>fmt.format(at).split(' ');
  // Only actual local minutes qualify. Missing spring minutes are skipped,
  // and a completed civil day is excluded across a repeated autumn hour.
  function next(at,time,skip='',weekday) {
    if (!clock.test(time)||!Number.isFinite(at)||
        (weekday!==undefined&&(!Number.isInteger(weekday)||weekday<1||weekday>7))) return;
    const start=at-at%60000;
    const end=weekday?15*24*60:51*60;
    for (let i=1;i<=end;i++) {
      const candidate=start+i*60000;
      const [day,hour]=parts(candidate);
      if (hour===time && day!==skip && (!weekday||dayOfWeek(day)===weekday)) return candidate;
    }
  }
  return {parts,next};
}
