import path from 'node:path';
import {abortable} from '../abortable.mjs';
import {listenPrivate} from '../channels/local-http.mjs';
import {readLocalMedia} from '../channels/media.mjs';

export function communicationPorts({ctx,ownerKey,allowed,guardedSend,sendMedia,live,config,background,respond,audio,chat,listeners,host}) {
  return {
    notify:()=>({sendOwner:text=>guardedSend(ownerKey,text)}),
    relay:()=>({
      relayEnabled:config.pluginCommands===true,
      permitsPeer:key=>key.startsWith('private:') && allowed.has(key),
      sendToQQ:(key,text)=>{
        if (!key.startsWith('private:')) throw new Error('RELAY_DENIED');
        return guardedSend(key,text);
      },
      relayMedia:sendMedia && ((key,media)=>{
        live();
        if (!key.startsWith('private:') || (key!==ownerKey && !allowed.has(key))) throw new Error('RELAY_DENIED');
        return sendMedia(key,media);
      }),
    }),
    visual:()=>{
      const spec=ctx.config.generation;
      if (spec?.protocol!=='worker') return {};
      return {async listenVisual(handler) {
        live();
        const endpoint=await listenPrivate({port:spec.workerPort,kind:'VISUAL',token:process.env.DENIA_VISUAL_TOKEN},handler);
        try {
          live();
          ctx.onDispose(()=>{listeners.delete(ctx.pluginId);return endpoint.close();});
          listeners.set(ctx.pluginId,endpoint.port);
        } catch(error) {await endpoint.close();throw error;}
      }};
    },
    calls:()=>{
      if (ctx.config.callPort===undefined) return {};
      if (!ctx.capabilities.has('calls:owner') || !respond || !chat) throw new Error('CALLS_UNAVAILABLE');
      return {
        async listenCalls(handler) {
          live();
          const endpoint=await listenPrivate({port:ctx.config.callPort,kind:'CALL',auth:ctx.config.callAuth,
            token:process.env.DENIA_CALL_TOKEN,
            exclude:[process.env.DENIA_CONSOLE_TOKEN,process.env.DENIA_ONEBOT_TOKEN]},handler);
          try {
            live();
            ctx.onDispose(()=>{listeners.delete(ctx.pluginId);return endpoint.close();});
            listeners.set(ctx.pluginId,endpoint.port);
            return endpoint;
          } catch(error) {await endpoint.close();throw error;}
        },
        audio:ctx.config.audioCalls?audio:undefined,
        respond:(text,{requestId,signal})=>respond(text,{requestId,signal:AbortSignal.any([signal,ctx.signal])}),
      };
    },
    recording:()=>({
      recordLimit:config.onebot?(config.onebot.media?.maxBytes??2097152):8388608,
      sendRecording:ctx.config.voiceDelivery===true && sendMedia &&
        (!config.onebot || config.onebot.media?.record===true) ? async buffer=>{
          live();
          return sendMedia(ownerKey,{kind:'record',buffer});
        } : undefined,
    }),
    voice:()=>({
      renderWake:ctx.config.generation?.protocol==='voice'?async(text,signal)=>{
        const provider=host()?.getPluginInstance('voice');
        const current=AbortSignal.any([live(),signal]);
        current.throwIfAborted();
        if (!provider?.render) throw Error('WAKE_SPEECH_UNAVAILABLE');
        const bytes=await provider.render(text,current);
        current.throwIfAborted();
        if (host()?.getPluginInstance('voice')!==provider) throw Error('WAKE_SPEECH_CHANGED');
        return bytes;
      }:undefined,
      async listenWake(handler) {
        live();
        const endpoint=await listenPrivate({port:ctx.config.wakePort,kind:'WAKE',token:process.env.DENIA_WAKE_TOKEN,
          exclude:[process.env.DENIA_CONSOLE_TOKEN,process.env.DENIA_ONEBOT_TOKEN,process.env.DENIA_CALL_TOKEN,
            process.env.DENIA_ADMIN_TOKEN,process.env.DENIA_TOOLS_TOKEN]},handler);
        try {
          live();
          ctx.onDispose(()=>{listeners.delete(ctx.pluginId);return endpoint.close();});
          listeners.set(ctx.pluginId,endpoint.port);
        } catch(error) {await endpoint.close();throw error;}
      },
      sendOwnerVoice:async file=>{
      live();
      if (!sendMedia) throw new Error('MEDIA_UNAVAILABLE');
      const root=ctx.state.resolvePath('clips');
      if (path.dirname(file)!==root) throw new Error('VOICE_PATH_DENIED');
      return sendMedia(ownerKey,readLocalMedia(root,path.basename(file),'record'));
    }}),
    groups:()=>({
      getAllowGroups:()=>[...allowed].filter(k=>k.startsWith('group:')).map(k=>k.slice(6)),
      sendToQQ:(key,text)=>{
        if (!background || !key.startsWith('group:')) throw new Error('OUTBOUND_DENIED');
        return guardedSend(key,text);
      },
    }),
  };
}

export function attachOutreach(service,{ctx,config,allowed,channel,ownerKey,namespace,activity,asleep,socialSignal,silenced,chat,guardedSend,live}) {
  if (ctx.capabilities.has('rooms:outreach')) {
    const outreachSignal=()=>socialSignal?AbortSignal.any([live(),socialSignal()]):live();
    const rooms=new Set(ctx.config.targets);
    const morning=ctx.config.morning;
    if ((!rooms.size && morning?.target!=='owner') || ![...rooms].every(k=>allowed.has(k))) throw new Error('INVALID_OUTREACH_TARGET');
    const inspect=key=>{
      live();
      if (!rooms.has(key) || !allowed.has(key)) throw new Error('OUTREACH_DENIED');
      const seen=activity(key);
      if (!seen || silenced(key) || silenced(ownerKey) ||
          asleep() || Date.now()-seen.at>86400000) return null;
      return {...seen};
    };
    service.automation=config.background===true && process.env.DENIA_DISABLE_BG_WATCH!=='1' && config.pluginCommands===true;
    if (morning) {
      const key=morning.target==='owner'?ownerKey:morning.target;
      if (!key?.startsWith('private:') || (morning.target!=='owner'&&!rooms.has(key))) throw Error('MORNING_TARGET');
      const permitted=()=>!silenced(ownerKey)&&!silenced(key)&&!asleep()&&(key===ownerKey||allowed.has(key));
      const check=async()=>{
        const signal=outreachSignal(),session=channel?.();
        if (!permitted() || !session?.contacts || (config.onebot && config.onebot.contacts!==true)) return false;
        const friends=await abortable(signal,()=>session.contacts('private'));
        signal.throwIfAborted();
        return session===channel() && permitted() && friends.some(f=>'private:'+f.id===key);
      };
      service.morning={
        check,
        async compose(instruction) {
          const signal=outreachSignal();
          if (!chat || typeof instruction!=='string' || instruction.length>300) throw Error('MORNING_UNAVAILABLE');
          const reply=await abortable(signal,()=>chat([{role:'system',content:instruction}],{signal,maxTokens:100,purpose:'background'}));
          signal.throwIfAborted();
          return reply;
        },
        async deliver(text,reserve) {
          if (!config.pluginCommands||ctx.config.delivery!==true||!await check()) throw Error('MORNING_UNAVAILABLE');
          live();
          if (!reserve()) throw Error('MORNING_STALE');
          return guardedSend(key,text);
        },
      };
    }
    service.roomScope=namespace;
    service.roomActivity=inspect;
    service.generatePublic=async (key,instruction)=>{
      const seen=inspect(key);
      if (!seen || !chat) throw new Error('OUTREACH_UNAVAILABLE');
      const signal=outreachSignal();
      const body=await abortable(signal,()=>chat([{role:'system',content:instruction}],{signal,maxTokens:120,purpose:'background'}));
      signal.throwIfAborted();
      if (inspect(key)?.revision!==seen.revision) throw new Error('OUTREACH_STALE');
      return body;
    };
    service.sendApproved=(key,text,revision)=>{
      if (ctx.config.delivery!==true || !config.pluginCommands || !revision ||
          inspect(key)?.revision!==revision) throw new Error('OUTREACH_DENIED');
      return guardedSend(key,text);
    };
  }
}
