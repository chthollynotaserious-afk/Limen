import {fixedHttps} from '../io/local-client.mjs';
import {validateMedia} from './media.mjs';
import {account} from './identity.mjs';
import {safeText} from '../sensitive.js';
import {resolveParts} from './qq-events.mjs';

const fail=()=>{throw Error('ONEBOT_ACTION_DENIED');};
const plain=msg=>safeText(typeof msg==='string'?msg:Array.isArray(msg)?
  msg.filter(p=>p?.type==='text'&&typeof p.data?.text==='string').map(p=>p.data.text).join(''):'').trim().slice(0,2000);
const name=s=>safeText(String(s||'')).replace(/[\p{C}]/gu,' ').slice(0,64);

// A message id or a forward id on its own grants no access. Re-resolve
// its conversation and sender against the current account and room policy.
export function qqActions({config,rules,request,target,message,policy}) {
  async function members(key) {
    const {type,params}=target(key);
    if (type!=='group'||config.contacts!==true) fail();
    const rows=await request('get_group_member_list',params);
    target(key);
    if (!Array.isArray(rows)) fail();
    return rows.flatMap(r=>r && account(r.user_id) && rules.member(params.group_id,r.user_id) &&
      (r.group_id===undefined||String(r.group_id)===String(params.group_id))?
      [{id:String(r.user_id),name:name(r.card||r.nickname),role:['admin','owner'].includes(r.role)?r.role:'member'}]:[]).slice(0,1000);
  }
  async function inspect(key,id,mode='detail',signal) {
    const {type}=target(key);
    if (config.history!==true || !/^-?\d{1,16}$/.test(id) || !Number.isSafeInteger(Number(id)) ||
        !['detail','forward','media'].includes(mode)) fail();
    const e=await request('get_msg',{message_id:Number(id)});
    target(key);signal?.throwIfAborted();
    if (!e || String(e.message_id)!==String(id) || e.message_type!==type) fail();
    const row=rules.history(key,[{...e,message:'checked'}],1)[0];
    const text=plain(e.message);
    if (!row || text.startsWith('/')) fail();
    const parts=Array.isArray(e.message)?e.message:[];
    if (parts.length>256) fail();
    const media=parts.filter(p=>['image','record','file','video'].includes(p?.type));
    const data={...row,text,media:media.map(p=>p.type)};
    if (mode==='detail') return data;
    if (mode==='forward') {
      const fid=parts.find(p=>p?.type==='forward')?.data?.id;
      if (typeof fid!=='string' || !/^[\w+=/.-]{1,250}$/.test(fid)) fail();
      const result=await request('get_forward_msg',{message_id:fid});
      signal?.throwIfAborted();target(key);
      if (!Array.isArray(result?.messages)) fail();
      return result.messages.slice(0,30).map(m=>plain(m.message??m.content)).filter(s=>s&&!s.startsWith('/'));
    }
    if (!media.length || media.length>4 || (type==='group' && !config.allowGroupMedia)) fail();
    const items=await resolveParts(media,policy,config.resolveMedia,request);
    signal?.throwIfAborted();target(key);
    return items;
  }
  async function action(key,input,signal) {
    const {type,params}=target(key);
    if (config.actions!==true) fail();
    signal?.throwIfAborted();
    if (input.kind==='reply') {
      if (typeof input.text!=='string'||!input.text.trim()||input.text.length>2000||safeText(input.text)!==input.text) fail();
      await inspect(key,input.id,'detail',signal);
      signal?.throwIfAborted();
      return message(key,[{type:'reply',data:{id:String(input.id)}},{type:'text',data:{text:input.text}}]);
    }
    if (input.kind==='poke') {
      if (type==='group') {
        if (!account(input.id) || String(input.id)===String(config.self) ||
            !(await members(key)).some(m=>m.id===String(input.id))) fail();
        params.user_id=Number(input.id);
      } else if (input.id && String(input.id)!==String(params.user_id)) fail();
      target(key);signal?.throwIfAborted();
      await request(type==='group'?'group_poke':'friend_poke',params);
      return {accepted:true};
    }
    fail();
  }
  async function avatar(signal) {
    const id=String(config.self);
    if (config.avatar!==true || !account(id)) fail();
    const check=async()=>{
      signal?.throwIfAborted();
      const login=await request('get_login_info',{});
      signal?.throwIfAborted();
      if (String(login?.user_id)!==id) fail();
    };
    await check();
    const get=fixedHttps({endpoint:'https://q1.qlogo.cn/g',timeoutMs:8000},
      url=>url.hostname==='q1.qlogo.cn'&&url.pathname==='/g');
    const limit=2097152;
    const buffer=await get(null,{method:'GET',signal,raw:true,limit,query:{b:'qq',nk:id,s:640}});
    validateMedia({buffer,kind:'image'},limit);
    await check();
    return buffer;
  }
  return {members,inspect,action,avatar};
}
