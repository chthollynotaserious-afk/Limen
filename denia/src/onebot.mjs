import {accountStickers} from './channels/qq-stickers.mjs';
import {qqActions} from './channels/qq-actions.mjs';
import {zonePort} from './channels/qzone.mjs';
import { randomUUID } from 'node:crypto';
import {createQQPolicy,resolveParts} from "./channels/qq-events.mjs";
import {mediaPolicy,validateMedia} from './channels/media.mjs';
import WebSocket from 'ws';
import { loopback } from './model.mjs';

import { account, allowedRooms } from './channels/identity.mjs';
export { allowedRooms };
export async function connectOneBot(config,onMessage,onDisconnect=()=>{},options={}) {
  const {endpoint,self,owner,peers,groups,media,heartbeatMs=30000}=config;
  if (!Number.isInteger(heartbeatMs) || heartbeatMs<1000 || heartbeatMs>300000) throw Error('ONEBOT_HEARTBEAT');
  const rules=options.rules??createQQPolicy(config);
  options.signal?.throwIfAborted();
  if (!account(self) || !account(owner) || String(self) === String(owner)) throw new Error('Invalid OneBot accounts');
  const allowed = allowedRooms({ owner, self, peers, groups });
  const policy=mediaPolicy(media);
  const token = process.env.DENIA_ONEBOT_TOKEN;
  if (!token) throw new Error('Missing DENIA_ONEBOT_TOKEN');
  const socket = new WebSocket(loopback(endpoint, 'ws:'), {
    headers: { authorization: 'Bearer ' + token }, handshakeTimeout: 5000,
    maxPayload: Math.max(1024*1024,Math.ceil(4*policy.maxBytes/3)+65536), followRedirects: false,
  });
  const abort=()=>socket.terminate();
  options.signal?.addEventListener('abort',abort,{once:true});
  let verified=false,heartbeat,alive=true,waiting=0,sequence=Promise.resolve();
  socket.on('pong',()=>{alive=true;});
  const pending = new Map();
  function request(action, params) {
    return new Promise((resolve, reject) => {
      if (pending.size>=64) return reject(Error('ONEBOT_BUSY'));
      if (socket.readyState !== WebSocket.OPEN) return reject(new Error('ONEBOT_CLOSED'));
      const echo = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(echo);
        reject(new Error('ONEBOT_RESULT_UNKNOWN'));
      }, 8000);
      pending.set(echo, { resolve, reject, timer });
      socket.send(JSON.stringify({ action, params, echo }));
    });
  }
  socket.on('message', bytes => {
    let event;
    try { event = JSON.parse(bytes.toString()); } catch { return; }
    if (!event || typeof event !== 'object') return;
    const waiter = pending.get(event.echo);
    if (waiter && !event.post_type) {
      clearTimeout(waiter.timer);
      pending.delete(event.echo);
      if (event.status === 'ok' && event.retcode === 0) waiter.resolve(event.data);
      else waiter.reject(new Error('ONEBOT_ACTION_FAILED'));
      return;
    }
    if (!verified) return;
    if (event.post_type==='request') return rules.collect(event);
    if (waiting>=16) return;
    const parsed=rules.accept(event);
    if (!parsed) return;
    const {id,text,key,media,metadata}=parsed;
    ++waiting;
    sequence=sequence.then(async()=>{
      if (!verified || !rules.canSend(key)) return;
      const attachments=await resolveParts(media,policy,config.resolveMedia,request);
      if (verified && !rules.muted(key) && rules.member(key.startsWith('group:')?key.slice(6):'',metadata.userId)) {
        Promise.resolve(onMessage(id,text,key,attachments,metadata)).catch(()=>options.log?.('ONEBOT_TURN_FAILED'));
      }
    }).catch(()=>options.log?.('ONEBOT_MEDIA_REJECTED')).finally(()=>waiting--);
  });
  socket.on('error', () => socket.terminate());
  socket.on('close', () => {
    clearInterval(heartbeat);
    options.signal?.removeEventListener('abort',abort);
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('ONEBOT_RESULT_UNKNOWN')); }
    pending.clear();
    if (verified) onDisconnect();
    verified = false;
  });
  try {
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('close', () => reject(new Error('ONEBOT_OPEN_FAILED')));
    });
    const identity = await request('get_login_info', {});
    if (String(identity?.user_id) !== String(self)) throw new Error('ONEBOT_ACCOUNT_MISMATCH');
    options.signal?.throwIfAborted();
    if (socket.readyState!==WebSocket.OPEN) throw Error('ONEBOT_CLOSED');
    verified = true;
    heartbeat=setInterval(()=>{
      if (!alive) return socket.terminate();
      alive=false;
      if (socket.readyState===WebSocket.OPEN) socket.ping();
    },heartbeatMs);
    heartbeat.unref();
  } catch (error) { socket.terminate(); throw error; }
  function target(key) {
    if (!verified || !rules.canSend(key) || (key!=='private:'+owner && !allowed.has(key))) throw new Error('OUTBOUND_DENIED');
    const group=key.startsWith('group:');
    return {type:group?'group':'private',params:{[group?'group_id':'user_id']:Number(key.split(':')[1])}};
  }
  async function message(key,segments) {
    const {type,params}=target(key);
    const result=await request('send_'+type+'_msg',{...params,message:segments});
    if (!Number.isSafeInteger(result?.message_id)) throw new Error('ONEBOT_RESULT_UNKNOWN');
    return {messageId:result.message_id};
  }
  return {
    send(key,text) {
      if (typeof text!=='string' || !text.trim()) return Promise.reject(new Error('EMPTY_MESSAGE'));
      return message(key,[{type:'text',data:{text}}]);
    },
    async sendMedia(key,item) {
      const {type,params}=target(key);
      if (!policy.enabled(item?.kind)) throw new Error('MEDIA_DENIED');
      const {kind,buffer,name}=validateMedia(item,policy.maxBytes);
      const file='base64://'+buffer.toString('base64');
      if (kind==='file') {
        // Requires a OneBot adapter supporting inline uploads. No local paths.
        const data=await request('upload_'+type+'_file',{...params,file,name});
        return {accepted:true,fileId:data?.file_id};
      }
      return message(key,[{type:kind,data:{file}}]);
    },
    ...qqActions({config,rules,request,target,message,policy}),
    stickers:accountStickers({config,verified:()=>verified,request}),
    qzone:zonePort({config,request,rules,verified:()=>verified}),
    status:()=>({verified,waiting,pending:pending.size,requests:rules.requests().length}),
    requests:rules.requests,
    mute:rules.mute,restrict:rules.restrict,
    async decide(code,approve) {
      if (!verified || config.friendRequests!==true || typeof approve!=='boolean') throw Error('ONEBOT_APPROVAL_DENIED');
      const flag=rules.take(code);
      await request('set_friend_add_request',{flag,approve});
      return {approved:approve};
    },
    async contacts(kind) {
      if (!verified || config.contacts!==true || !['group','private'].includes(kind)) throw Error('ONEBOT_CONTACTS_DENIED');
      const group=kind==='group';
      const list=await request(group?'get_group_list':'get_friend_list',{});
      if (!Array.isArray(list)) throw Error('ONEBOT_CONTACTS_FAILED');
      return list.flatMap(item=>{
        const id=item?.[group?'group_id':'user_id'];
        if (!account(id) || !rules.permits(kind+':'+id)) return [];
        if (group) rules.groupSize(id,item.member_count);
        const name=String(group?item.group_name:item.remark||item.nickname||'').replace(/[\r\n]/g,' ').slice(0,64);
        return [{id:String(id),name}];
      }).slice(0,200);
    },
    async history(key,count=30) {
      if (config.history!==true || !Number.isInteger(count) || count<1 || count>100) throw Error('ONEBOT_HISTORY_DENIED');
      const {type,params}=target(key);
      const data=await request('get_'+(type==='group'?'group':'friend')+'_msg_history',{...params,count});
      return rules.history(key,data?.messages,count);
    },
    close() {verified=false;clearInterval(heartbeat);socket.terminate();},
  };
}

// Re-authenticate after every loss. Discard pending writes. No user content
// is buffered or retried during the reconnect window.
export async function superviseOneBot(config,onMessage,onFatal,options={}) {
  const {reconnect=false,reconnectMinMs=1000,reconnectMaxMs=60000}=config;
  if (typeof reconnect!=='boolean' || !Number.isInteger(reconnectMinMs) || !Number.isInteger(reconnectMaxMs) ||
      reconnectMinMs<50 || reconnectMaxMs>600000 || reconnectMaxMs<reconnectMinMs) throw Error('ONEBOT_RECONNECT');
  const rules=createQQPolicy(config),lifetime=new AbortController();
  let current,timer,failures=0,connections=0,closed=false,connecting=false;
  function reconnectLater(error) {
    if (closed) return;
    current=undefined;
    if (!reconnect || error?.message==='ONEBOT_ACCOUNT_MISMATCH') {
      closed=true;
      lifetime.abort();
      return onFatal(error??Error('ONEBOT_CLOSED'));
    }
    const delay=Math.min(reconnectMaxMs,reconnectMinMs*2**Math.min(failures++,14));
    timer=setTimeout(()=>connect(false),delay);
  }
  async function connect(initial) {
    connecting=true;
    try {
      const next=await connectOneBot(config,onMessage,reconnectLater,{...options,rules,signal:lifetime.signal});
      if (closed) return next.close();
      current=next;
      failures=0;
      ++connections;
    } catch(error) {
      if (initial && (!reconnect || !['ONEBOT_OPEN_FAILED','ONEBOT_CLOSED','ONEBOT_RESULT_UNKNOWN'].includes(error.message))) throw error;
      reconnectLater(error);
    } finally {connecting=false;}
  }
  options.signal?.throwIfAborted();
  options.signal?.addEventListener('abort',()=>{
    closed=true;
    clearTimeout(timer);
    lifetime.abort();
  },{once:true});
  await connect(true);
  function call(key) {
    return async (...args)=>{
      if (!current) throw Error('ONEBOT_OFFLINE');
      return current[key](...args);
    };
  }
  return Object.freeze({
    ...Object.fromEntries(['send','sendMedia','contacts','decide','history','qzone','members','inspect','action','avatar','stickers'].map(k=>[k,call(k)])),
    mute:rules.mute,restrict:rules.restrict,requests:rules.requests,
    status:()=>({connected:!!current,connecting,connections,failures,...current?.status()}),
    close() {
      closed=true;
      clearTimeout(timer);
      current?.close();
      current=undefined;
      lifetime.abort();
    },
  });
}
