const fail=()=>{throw Error('INVALID_TIMING');};
export function timing({choice,text,number}) {
  return {
    dueAt:{...text(32),pattern:'^[0-9T:+.Z-]+$'},
    delaySec:number(1,31622400),afterMinutes:number(1,527040),
    repeat:choice('daily','weekly'),weekday:number(1,7),
    repeatTime:{...text(5),pattern:'^(?:[01][0-9]|2[0-3]):[0-5][0-9]$'},
  };
}
export function scheduleCommand(a) {
  const count=['dueAt','delaySec','afterMinutes','repeat'].filter(k=>a[k]!==undefined).length;
  if (count!==1) fail();
  if (a.repeat) {
    if (!a.repeatTime||((a.repeat==='weekly')!==(a.weekday!==undefined))) fail();
    return a.repeat+(a.weekday?' '+a.weekday:'')+' '+a.repeatTime;
  }
  if (a.repeatTime||a.weekday) fail();
  if (a.dueAt) {
    if (/^\d{13}$/.test(a.dueAt)) return 'at '+new Date(Number(a.dueAt)).toISOString();
    return 'at '+a.dueAt;
  }
  return 'in '+(a.delaySec??a.afterMinutes*60);
}
