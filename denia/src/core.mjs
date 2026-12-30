import {roomBatches} from './runtime/batches.mjs';
import {audioConversation} from './runtime/audio.mjs';
import {reviewQueue} from './runtime/reviews.mjs';
import {operator,commandLabel} from './runtime/operator.mjs';
import {copyMedia,mediaPolicy} from './channels/media.mjs';
import {noticeCode} from './runtime/notices.mjs';
import {safeText} from './sensitive.js';
import {randomUUID} from 'node:crypto';
import {identityFor} from './channels/identity.mjs';
import {openSession} from './runtime/session.mjs';
import {createTurns} from './runtime/turns.mjs';
import {readViews} from './runtime/views.mjs';

export async function createDenia(config={},send,log=()=>{},options={}) {
  if (!config || typeof config!=='object' || Array.isArray(config) ||
      (config.pluginFailure!==undefined && !['strict','isolate'].includes(config.pluginFailure))) {
    throw new Error('INVALID_CONFIG');
  }
  if (typeof send!=='function') throw new Error('MISSING_TRANSPORT');
  for (const flag of ['background','pluginCommands','pluginControl','adminSettings','adminAccess','adminMaintenance','life','evolution','continuity','publicOutdoors']) {
    if (config[flag]!==undefined && typeof config[flag]!=='boolean') throw new Error('INVALID_FLAG');
  }
  if (config.adminPlugins!==undefined && (!Array.isArray(config.adminPlugins) ||
      !config.adminPlugins.every(id=>typeof id==='string' && Object.hasOwn(config.plugins??{},id)))) throw Error('INVALID_ADMIN_PLUGINS');
  const identity=identityFor(config,options.identity);
  const policy=config.onebot ? mediaPolicy(config.onebot.media) : null;
  let speech;
  const count=key=>{
    if (key.startsWith('group:')&&speech&&!speech(key,'reserve')) throw Error('ROOM_RESERVATION_FAILED');
  };
  const deliver=(key,text)=>{
    if (!identity.permits(key) || typeof text!=='string' || !text.trim()) throw new Error('OUTBOUND_DENIED');
    count(key);
    return send(key,safeText(text));
  };
  const sendMedia=options.sendMedia && (async (key,item)=>{
    if (!identity.permits(key)) throw new Error('OUTBOUND_DENIED');
    const media=copyMedia([item],policy)[0];
    count(key);
    return options.sendMedia(key,media);
  });
  const events=[];
  let notices;
  const emit=(...args)=>{
    const code=String(args[0]??'');
    if (/^[A-Z][A-Z_0-9]{1,60}$/.test(code)) {
      events.unshift({at:Date.now(),code});
      events.splice(40);
    }
    const incident=noticeCode(code);
    if (incident&&notices) {
      try {notices.raise(incident);} catch { /* reporting must not replace a transport failure */ }
    }
    log(...args);
  };
  let ready=false;
  function respond(input,{requestId=randomUUID(),signal,surface="voice",attachments=[]}={}) {
    if (!ready || !['voice','desktop','web','tools','phone'].includes(surface) || typeof requestId!=='string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId)) {
      return Promise.reject(new Error('INLINE_DENIED'));
    }
    return submit(input,surface+':'+requestId,identity.key,{inline:true,signal,surface,attachments});
  }
  let toolContext,conversation;
  const audio=(body,opts)=>conversation.run(body,opts);
  const app=await openSession({config,identity,send:deliver,log:emit,options:{...options,sendMedia,respond,audio,toolContext:()=>toolContext}});
  notices=app.store.notices;
  speech=app.host.roomSpeech;
  app.reviews=reviewQueue(app);
  app.events=()=>events.map(e=>({...e}));
  const reads=readViews(app);
  toolContext=Object.freeze({host:app.host,reads,owner:operator(app,options.channel,true)});
  const turn=createTurns(app);
  const enqueueRoom=roomBatches(app,turn);
  conversation=audioConversation(app,turn);
  ready=true;
  function submit(input,event,destination,{inline=false,signal,attachments=[],metadata,surface=config.onebot?"qq":"text"}={}) {
    if (!identity.permits(destination) || app.queue.closed() || typeof input!=='string' ||
        input.length>8192 || typeof event!=='string' || !event || event.length>256 || !Array.isArray(attachments)) {
      return Promise.reject(new Error('TURN_REJECTED'));
    }
    if (!input.trim() && !attachments.length) return Promise.resolve();
    if (attachments.length) {
      if ((!destination.startsWith('private:') && config.onebot?.allowGroupMedia!==true) || input.trimStart().startsWith('/')) {
        return Promise.reject(new Error('MEDIA_DENIED'));
      }
      try { attachments=copyMedia(attachments,inline?null:policy); } catch(error) {return Promise.reject(error);}
    }
    if (destination===identity.key) app.state.routines?.inbound();
    const confirmActivity=app.inbound(destination);
    const socialSignal=destination!==identity.key?app.store.social.signal():undefined;
    if (socialSignal&&!socialSignal.aborted && !inline && !attachments.length && !metadata?.observe && !metadata?.poke &&
        !input.trimStart().startsWith('/')) {
      try {
        const policy=app.host.roomWindow(destination);
        if (policy) return enqueueRoom(policy,{text:input.trim(),event,destination,inline,surface,attachments,
          metadata:structuredClone(metadata),socialSignal,confirmActivity});
      } catch {return Promise.reject(Error('ROOM_POLICY_FAILED'));}
    }
    return app.queue.enqueue(async live=>{
      const label=!inline&&destination===identity.key&&commandLabel(input.trim());
      const start=Date.now();
      let outcome='error';
      try {
        const result=await turn({text:input.trim(),event,destination,inline,surface,signal:live,attachments,metadata,socialSignal,confirmActivity});
        outcome='returned';
        return result;
      } finally {
        if (label && label!=='forget') app.store.audit.note(identity.room,surface,'command:'+label,live.aborted?'cancelled':outcome,Date.now()-start);
      }
    },signal);
  }
  return Object.freeze({
    host:app.host,reads,owner:operator(app,options.channel),close:app.close,
    receive(input,event=randomUUID(),destination=identity.key,attachments=[],metadata) {
      return submit(input,event,destination,{attachments,metadata});
    },
    respond,audio,
    ...(options.isolatedRole?{limen:app.store.limen}:{}),
  });
}
