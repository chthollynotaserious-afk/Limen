import {absoluteTime,taskClock} from '../../io/calendar.mjs';

export function schedule(args,now,timeZone) {
  const type=args[0];
  if (!['daily','weekly','at','in'].includes(type)) return {};
  args.shift();
  let due,repeat;
  if (type==='at') due=absoluteTime(args.shift());
  else if (type==='in') {
    const seconds=args.shift();
    if (/^[1-9]\d{0,7}$/.test(seconds)) due=now+Number(seconds)*1000;
  } else {
    const weekday=type==='weekly'?Number(args.shift()):undefined;
    const time=args.shift();
    due=taskClock(timeZone).next(now,time,'',weekday);
    repeat={type,time,timeZone,...(weekday?{weekday}:{})};
  }
  if (!(due>now&&due<=now+366*86400000)) throw Error('INVALID_SCHEDULE');
  return {due,repeat};
}
export function nextDue(row,now) {
  const {timeZone,time,weekday}=row.repeat;
  const clock=taskClock(timeZone);
  return clock.next(Math.max(now,row.due),time,clock.parts(row.due)[0],weekday);
}
export function frequency(repeat) {
  if (!repeat) return '';
  return (repeat.type==='daily'?'每天':'每周'+'一二三四五六日'[repeat.weekday-1])+' '+repeat.time+' '+repeat.timeZone;
}
