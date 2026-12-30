import {randomBytes} from 'node:crypto';
import {account,allowedRooms,accountAccess} from './identity.mjs';
import {inlineMedia} from './media.mjs';
import {safeText} from '../sensitive.js';

const ticket=()=>randomBytes(6).toString('hex');
const validId=n=>Number.isSafeInteger(n) || typeof n==='string' && /^-?\d{1,20}$/.test(n);
const label=s=>typeof s==='string'?safeText(s.slice(0,64)).replace(/[\p{C}]/gu,' ').trim():'';
const body=parts=>Array.isArray(parts)?parts.filter(p=>p?.type==='text' && typeof p.data?.text==='string')
  .map(p=>p.data.text).join(''):typeof parts==='string'?parts:'';

export function createQQPolicy(config,now=Date.now) {
  const {owner,self,groupPolicy={},ignore=[],allowGroupMedia=false,resolveMedia=false}=config;
  const allowed=allowedRooms(config);
  const home='private:'+owner;
  const {permits,restrict,ignored}=accountAccess(config);
  const sizes=new Map();
  const groupSize=(id,count)=>{
    if (allowed.has('group:'+id)&&Number.isInteger(count)&&count>=1&&count<=100000) sizes.set(String(id),count);
  };
  const disabled=new Set(),recent=new Map(),pending=new Map(),seenFlags=new Map();
  if (!Array.isArray(ignore) || !ignore.every(account) || ignore.map(String).includes(String(owner))
    || (config.pokes!==undefined && typeof config.pokes!=='boolean')
    || typeof allowGroupMedia!=='boolean' || typeof resolveMedia!=='boolean'
    || !groupPolicy || typeof groupPolicy!=='object' || Array.isArray(groupPolicy)) throw Error('ONEBOT_POLICY');
  for (const [id,policy] of Object.entries(groupPolicy)) {
    if (!allowed.has('group:'+id) || !policy || typeof policy!=='object'
      || Object.keys(policy).some(k=>!['mode','cooldownMs','aliases','members','observe'].includes(k))
      || (policy.observe!==undefined && typeof policy.observe!=='boolean')
      || !['mention','all','off'].includes(policy.mode??'mention')
      || !Number.isSafeInteger(policy.cooldownMs??0) || policy.cooldownMs<0 || policy.cooldownMs>3600000
      || (policy.members!==undefined && (!Array.isArray(policy.members) || !policy.members.every(account)))
      || (policy.aliases!==undefined && (!Array.isArray(policy.aliases) ||
         !policy.aliases.every(s=>typeof s==='string' && s.trim() && s.length<=32)))) throw Error('ONEBOT_GROUP_POLICY');
  }
  const member=(id,user)=>!ignored.has(String(user)) && (!groupPolicy[id]?.members ||
    groupPolicy[id].members.map(String).includes(String(user)));
  function accept(event) {
    if (config.pokes===true && event?.post_type==='notice' && event.notice_type==='notify' &&
        event.sub_type==='poke' && String(event.target_id)===String(self) && String(event.self_id)===String(self) &&
        account(event.user_id) && String(event.user_id)!==String(self) && Number.isSafeInteger(event.time)) {
      const group=event.group_id!==undefined;
      const parsed=accept({post_type:'message',message_type:group?'group':'private',message_id:event.time,
        group_id:event.group_id,user_id:event.user_id,self_id:event.self_id,message:[{type:'text',data:{text:'[拍了拍我]'}}]});
      if (!parsed||parsed.metadata.observe||parsed.key===home) return;
      return {...parsed,id:'poke:'+event.time+':'+event.user_id,metadata:{...parsed.metadata,poke:true}};
    }
    if (!event || event.post_type!=='message' || String(event.self_id)!==String(self)
        || !account(event.user_id) || String(event.user_id)===String(self)
        || ignored.has(String(event.user_id)) || !validId(event.message_id)) return;
    const group=event.message_type==='group';
    if (group?!account(event.group_id):event.message_type!=='private') return;
    const key=group?'group:'+event.group_id:'private:'+event.user_id;
    if (!permits(key) || disabled.has(key)) return;
    const parts=Array.isArray(event.message)?event.message:[];
    if (parts.length>256) return;
    let text=body(event.message);
    if (text.length>8192) return;
    let addressed=!group,mentioned=false,nameMention=false,observe=false;
    const quote=parts.find(p=>p?.type==='reply' && validId(p?.data?.id))?.data?.id;
    if (group) {
      const policy=groupPolicy[event.group_id]??{};
      if (policy.mode==='off' || !member(event.group_id,event.user_id)) return;
      const alias=policy.aliases?.find(s=>text.trimStart().startsWith(s));
      mentioned=parts.some(p=>p?.type==='at' && String(p.data?.qq)===String(self));
      nameMention=!!alias;
      addressed=nameMention || mentioned;
      if (policy.mode!=='all' && !addressed) {
        if (!policy.observe || !text.trim() || text.trimStart().startsWith('/')) return;
        observe=true;
      }
      if (alias) text=text.trimStart().slice(alias.length).trimStart();
      const at=recent.get(key);
      if (at!==undefined && now()-at<(policy.cooldownMs??0)) {
        if (!policy.observe || !text.trim() || text.trimStart().startsWith('/')) return;
        observe=true;
      }
    }
    const media=observe?[]:parts.filter(p=>['image','record','file','video'].includes(p?.type));
    if (media.length>4 || (media.length && ((group && !allowGroupMedia) || text.trimStart().startsWith('/')))) return;
    if (!text.trim() && !media.length) return;
    if (group && !observe) recent.set(key,now());
    return {id:String(event.message_id),text,key,media,metadata:{userId:String(event.user_id),addressed,observe,
      ...(group?{mentioned,nameMention,...(sizes.has(String(event.group_id))?{memberCount:sizes.get(String(event.group_id))}:{})}:{}),replyTo:quote===undefined?undefined:String(quote),
      sender:{nickname:label(event.sender?.nickname),card:label(event.sender?.card),remark:label(event.sender?.remark)}}};
  }
  function collect(event) {
    if (config.friendRequests!==true || event?.request_type!=='friend' || event.post_type!=='request' ||
        String(event.self_id)!==String(self) || !account(event.user_id) || [String(self),String(owner)].includes(String(event.user_id))
        || ignored.has(String(event.user_id)) || typeof event.flag!=='string' || !event.flag || event.flag.length>512) return;
    expire();
    if (seenFlags.has(event.flag) || pending.size>=64 || seenFlags.size>=1024) return;
    const code=ticket();
    seenFlags.set(event.flag,now());
    pending.set(code,{code,flag:event.flag,id:String(event.user_id),comment:label(event.comment),at:now()});
  }
  function expire() {
    for (const [key,item] of pending) if (now()-item.at>3600000||ignored.has(item.id)) pending.delete(key);
    for (const [key,ts] of seenFlags) if (now()-ts>86400000) seenFlags.delete(key);
  }
  function requests() {
    expire();
    return [...pending.values()].map(({code,id,comment,at})=>({code,id,comment,at}));
  }
  function take(code) {
    expire();
    const item=pending.get(code);
    if (!item) throw Error('ONEBOT_REQUEST_EXPIRED');
    pending.delete(code);
    return item.flag;
  }
  function mute(key,on) {
    if (!allowed.has(key) || typeof on!=='boolean') throw Error('ONEBOT_MUTE_DENIED');
    if (on) disabled.add(key);
    else disabled.delete(key);
    return {muted:disabled.has(key)};
  }
  function history(key,messages,count) {
    if (!permits(key) || !Array.isArray(messages) || disabled.has(key)) throw Error('ONEBOT_HISTORY_DENIED');
    const [kind,id]=key.split(':');
    const group=kind==='group';
    if (group && groupPolicy[id]?.mode==='off') throw Error('ONEBOT_HISTORY_DENIED');
    const items=[];
    for (const e of messages.slice(-count)) {
      if (!e || !validId(e.message_id) || !account(e.user_id) ||
        (e.self_id!==undefined && String(e.self_id)!==String(self)) || (e.message_type && e.message_type!==kind)
        || !Number.isSafeInteger(e.time) || e.time<1 || e.time*1000>now()+60000) continue;
      const mine=String(e.user_id)===String(self);
      if (group ? String(e.group_id)!==id || (!mine && !member(id,e.user_id)) :
        e.group_id || (!mine && String(e.user_id)!==id) || (mine && String(e.target_id??e.peer_id)!==id) || ignored.has(id)) continue;
      const text=safeText(body(e.message).trim().slice(0,2000));
      if (!text || text.startsWith('/')) continue;
      items.push({event:String(e.message_id),text,at:e.time*1000,mine,sender:String(e.user_id)});
    }
    return items.sort((a,b)=>a.at-b.at);
  }
  const canSend=key=>permits(key) && !disabled.has(key) && (key.startsWith('group:')?
    groupPolicy[key.slice(6)]?.mode!=='off':!ignored.has(key.slice(8)));
  return {accept,collect,requests,take,mute,history,restrict,permits,member,canSend,groupSize,
    muted:key=>disabled.has(key)||!permits(key)};
}

export async function resolveParts(parts,policy,resolve,request) {
  if (!resolve) return inlineMedia(parts,policy);
  const mapped=[];
  for (const part of parts) {
    const {type,data}=part;
    if (!policy.enabled(type)) throw Error('MEDIA_DENIED');
    if (data?.base64!==undefined || data?.file?.startsWith?.('base64://')) {mapped.push(part);continue;}
    // Only the authenticated gateway can dereference an opaque file ID.
    // Do not use URLs, paths or redirects returned by OneBot.
    const id=data?.file_id??data?.file;
    if (typeof id!=='string' || !/^[\p{L}\p{N}_+=.() -]{1,240}$/u.test(id) || id.includes('..')) throw Error('MEDIA_ID_DENIED');
    const action={image:'get_image',record:'get_record',video:'get_file',file:'get_file'}[type];
    const result=await request(action,type==='record'?{file:id,out_format:'wav'}:type==='image'?{file:id}:{file_id:id});
    mapped.push({type,data:{base64:result?.base64,name:data?.name??result?.file_name}});
  }
  return inlineMedia(mapped,policy);
}
