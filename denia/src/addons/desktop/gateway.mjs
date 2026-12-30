import {endpoint} from '../../io/local-client.mjs';
import {safeText} from '../../sensitive.js';
import {validateMedia} from '../../channels/media.mjs';

const reject=()=>{throw Error('DESKTOP_GATEWAY_DENIED');};
const validId=s=>typeof s==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(s);
export const remote=new Map([
  ['power','power'],
  ...'open_app close_app open_url open_doc watch_app watch_status arknights_daily'.split(' ').map(name=>[name,'apps']),
  ...'ui_snapshot ui_click ui_type key mouse screenshot'.split(' ').map(name=>[name,'gui']),
]);

// A configured companion owns application-specific allowlists and opaque
// control ids. There is no shell, executable path or universal key sequence.
export function guiPort(ctx) {
  const {gateway,applications,sites}=ctx.config;
  const call=gateway?endpoint(gateway):ctx.service.execute;
  const daily=Boolean(call && ctx.config.daily && applications.includes('maa') && applications.includes('arknights'));
  let preview;
  function spec(type,args) {
    const [app,value,...rest]=args;
    if (type==='power') {
      if (!gateway || !ctx.config.features.includes('power') || args.length!==1 || !['shutdown','restart'].includes(app)) reject();
      return {action:app};
    }
    if (!call || !remote.has(type) || !applications.includes(app) || !validId(app)) reject();
    if (type==='arknights_daily' && (!daily || app!=='arknights')) reject();
    const params={app};
    if (type==='open_url') {
      if (rest.length) reject();
      const url=new URL(value);
      if (url.protocol!=='https:' || url.username || url.password || url.port ||
          url.hash || url.search || !sites.includes(url.hostname)) reject();
      params.url=url.href;
    } else if (type==='mouse') {
      if (rest.length!==1||![value,rest[0]].every(n=>/^\d{1,4}$/.test(n) && Number(n)<=4095)) reject();
      params.x=Number(value);params.y=Number(rest[0]);
    } else if (type==='key') {
      if (rest.length || !['Enter','Tab','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Backspace'].includes(value)) reject();
      params.key=value;
    } else if (['open_doc','ui_type','ui_click'].includes(type)) {
      if (!validId(value)) reject();
      params.control=value;
      if (type==='ui_type') {
        const text=rest.join(' ');
        if (!text||text.length>500||safeText(text)!==text||/[\p{C}]/u.test(text)) reject();
        params.text=text;
      } else if (rest.length) reject();
    } else if (value!==undefined) reject();
    return params;
  }
  async function send(type,args,{task,id,expiresAt,signal,observe}) {
    const params=spec(type,args);
    const result=await call({task,id,type,params,expiresAt},{signal,limit:600000});
    signal.throwIfAborted();
    if (result?.id!==id || result.task!==task || result.ok!==true || ctx.now()>=expiresAt) throw Error('NO_DESKTOP_RECEIPT');
    if (type==='power') {
      if (typeof result.approved!=='boolean') reject();
      return {approved:result.approved};
    }
    if (observe && ['watch_status','arknights_daily','watch_app'].includes(type)) {
      const status=result.state;
      if (!['running','busy','idle','closed'].includes(status)) throw Error('INVALID_WATCH_STATE');
      observe(type==='arknights_daily'?'maa':params.app,status);
    }
    if (type==='screenshot') {
      const buffer=Buffer.from(result.bytes??'','base64');
      if (buffer.toString('base64')!==result.bytes) reject();
      validateMedia({kind:'image',buffer},400000);
      preview={id,bytes:result.bytes,app:params.app,at:ctx.now()};
      return '预览已更新 '+id;
    }
    return safeText(String(result.message||'操作已受理。').slice(0,3000));
  }
  return {spec,send,daily,clear:()=>{preview=undefined;},image:()=>preview&&ctx.now()-preview.at<120000?{...preview}:null};
}
