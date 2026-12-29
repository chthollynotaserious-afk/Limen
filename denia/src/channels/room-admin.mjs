import {safeText} from '../sensitive.js';

const initial='/api/socialV2/initial-prompt',notify='/api/console/notify-ai',wake='/api/socialV2/wake';
const bad=()=>{throw Error('BAD_REQUEST');};
function value(s,max) {
  if (typeof s!=='string' || !s.trim() || s.length>max || /[\x00-\x1f\x7f]/u.test(s) || s!==safeText(s)) bad();
  return s.trim().replace(/\s+/g,' ');
}
export async function roomAdmin(owner,route,method,body,signal) {
  if (![initial,notify,wake].includes(route.split('?')[0])) return;
  const rooms=owner.view('rooms');
  const check=key=>{if (!rooms.some(r=>r.key===key)) bad();};
  const background=key=>owner.view('room-background',{key});
  if (method==='GET'&&route.split('?')[0]===initial) {
    const query=new URL(route,'http://127.0.0.1').searchParams;
    if (!query.size) {
      const entries=rooms.map(r=>background(r.key)).filter(x=>x.exists)
        .map(({key,text,createdAt,updatedAt})=>({key,createdAt,updatedAt,chars:text.length,preview:text.slice(0,80)}))
        .sort((a,b)=>b.updatedAt-a.updatedAt);
      return {entries,writable:rooms.length>0};
    }
    if (query.size!==1) bad();
    const key=query.get('key');
    check(key);
    return background(key);
  }
  if (method!=='POST'||route.includes('?')) return;
  const {key,confirm,...args}=body;
  check(key);
  const only=name=>Object.keys(args).length===1&&Object.hasOwn(args,name);
  let command;
  if (route===initial) {
    const clear=only('delete')&&args.delete===true || only('text')&&args.text==='';
    if (!clear&&!only('text')) bad();
    command='initial '+key+(clear?' clear':' set '+value(args.text,1200));
  } else if (route===notify) {
    if (!only('message')) bad();
    command='notify '+key+' '+value(args.message,500);
  } else {
    if (Object.keys(args).length&&!only('reason')) bad();
    command='nudge '+key+(only('reason')?' '+value(args.reason,240):'');
  }
  const {reply}=await owner.command('/social '+command,{confirm,signal,source:'web'});
  if (route===initial) {
    const {exists,text,updatedAt}=background(key);
    return {key,reply,exists,deleted:!exists,chars:text.length,updatedAt};
  }
  return {key,reply,sent:false};
}
