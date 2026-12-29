import {guestDraft} from './ports/guest-draft.mjs';
import {endpoint} from './io/local-client.mjs';
import {outboxPort} from './ports/outbox.mjs';
import {createHash} from 'node:crypto';
import {bindAdapter} from './ports/adapters.mjs';
import {communicationPorts,attachOutreach} from './ports/communication.mjs';
import { fileURLToPath } from 'node:url';
import { dataPath, STATE_DIR } from './paths.mjs';
import { createPluginHost } from './plugin-host/host.mjs';
import { currentSignal } from './plugin-host/isolation.mjs';
import { grants, addonGrants, sensitive, sessionGuards } from './plugin-policy.mjs';
import {createOwnStatePort, createLocalInferencePort} from './ports/state.mjs';
import { loopback } from './model.mjs';

const installed = fileURLToPath(new URL('./plugins/',import.meta.url));

export async function openPlugins({
  config, owner='local', allowed=new Set(), chat, respond, audio, send, sendMedia, channel, toolContext, routines, busy, log=()=>{},
  asleep=()=>false, adapters={}, pluginsDir=installed,activity=()=>null,namespace,epoch=()=>0,onActivate,recordSource,workspaceStart,forgetRoom,book,completedLife,socialSignal,visible=()=>false,
  addonsDir=pluginsDir===installed ? fileURLToPath(new URL('./addons/',import.meta.url)) : undefined,
}) {
  const {plugins={}}=config;
  if (!plugins || typeof plugins!=='object' || Array.isArray(plugins)) throw new Error('INVALID_PLUGINS');
  for (const [id,raw] of Object.entries(plugins)) {
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id) || !raw || typeof raw!=='object' || Array.isArray(raw) ||
        ('enabled' in raw && typeof raw.enabled!=='boolean')) throw new Error('INVALID_PLUGIN_CONFIG');
  }
  for (const [id,guard] of Object.entries(sessionGuards)) {
    if (plugins[id]?.enabled===true) continue;
    let state;
    try {
      state=createOwnStatePort({stateDir:STATE_DIR,pluginId:id,stateSubdir:id}).readJson(guard.file);
    } catch {throw new Error('PLUGIN_SESSION_UNREADABLE: '+id);}
    if (state!==undefined && !guard.released(state)) throw new Error('PLUGIN_SESSION_ACTIVE: '+id);
  }
  const background = config.background === true && process.env.DENIA_DISABLE_BG_WATCH !== '1';
  const ownerKey = 'private:'+owner;
  const publishers = new Map(), jobs=new Map(),listeners=new Map();
  let budget,host;

  async function bindService({id,ctx,createService,signal}) {
    const live = () => {
      const signal = currentSignal(ctx.signal);
      signal.throwIfAborted();
      return signal;
    };
    const guardedSend = async (key,text,transfer) => {
      const signal=live();
      if ((key!==ownerKey && !allowed.has(key)) || typeof text!=='string' || !text.trim()) {
        throw new Error('OUTBOUND_DENIED');
      }
      return send(key,text,{origin:id,signal},id==='outbox'?transfer:undefined);
    };
    // Re-evaluate consent on each activation, including a settings restart.
    if (ctx.localInference && !background) {
      ctx.localInference=createLocalInferencePort();
    }
    const service = {};
    const limits={personality:['MEMORY_CARDS_80','MEMORY_CARDS_95','MEMORY_CARDS_FULL'],
      social:['ROOM_WAKE_LIMIT'],outbox:['OUTBOX_LIMIT']};
    if (Object.hasOwn(limits,id)) service.limit=code=>{
      live();
      if (!limits[id].includes(code)) throw Error('INVALID_LIMIT_NOTICE');
      log(code);
    };
    if (ctx.capabilities.has('session:owner') || ctx.capabilities.has('session:rooms')) {
      service.memoryScope=()=>{
        live();
        return createHash('sha256').update(JSON.stringify([namespace??ownerKey,epoch()])).digest('hex');
      };
    }
    if (ctx.capabilities.has('session:rooms')) {
      if (!Array.isArray(ctx.config.targets) || ctx.config.targets.some(key=>!allowed.has(key))) throw Error('ROOM_TARGET_DENIED');
      service.workspaceStart=key=>{
        live();
        if (!ctx.config.targets.includes(key) || !allowed.has(key)) throw Error('ROOM_TARGET_DENIED');
        return workspaceStart?.(key)??0;
      };
      service.forgetRoom=key=>{
        live();
        if (!ctx.config.targets.includes(key) || !allowed.has(key) || !forgetRoom) throw Error('ROOM_TARGET_DENIED');
        forgetRoom(key);
      };
    }
    if (ctx.capabilities.has('model:text') && chat) {
      service.generate=async (instruction,input,{tokens=256,json=false,schema,signal:external}={})=>{
        const signal=external?AbortSignal.any([external,live()]):live();
        if (typeof instruction!=='string' || instruction.length>4000 || typeof input!=='string' ||
          input.length>12000 || !Number.isInteger(tokens) || tokens<1 || tokens>2048) throw Error('INVALID_PLUGIN_PROMPT');
        const reply=await chat([{role:'system',content:instruction},{role:'user',content:input}],
          {signal,maxTokens:tokens,json,...(id==='agent'&&schema?{schema}:{}),purpose:id==='nlr'?'polish':['worker','agent'].includes(id)?id:'background'});
        signal.throwIfAborted();
        return reply;
      };
    }
    if (ctx.manifest.ports.includes('explore') && !budget) {
      const {createExplorationBudget}=await import('./exploration-budget.js');
      budget=createExplorationBudget({stateDir:STATE_DIR});
    }
    const agent=ctx.manifest.ports.includes('tools')?(await import('./ports/toolset.mjs')).toolset:null;
    const available = {
      guestDraft:()=>({roomDraft:guestDraft({ctx,allowed,live,chat,publicPersona:config.publicPersona,
        silenced:key=>host?.isConversationSilenced(key),socialSignal})}),
      tools:()=>agent({live,ctx,toolContext}),
      reflection:()=>({
        filter:rows=>{live();return book?.filter(rows)??[];},
        activity:()=>{live();return book?.activity();},
        vetoed:()=>{live();return book?.vetoed();},
      }),
      feelings:()=>({
        filter:rows=>{live();return book?.filter(rows)??[];},
        inspect:op=>{live();return op==='usage'?routines?.()?.shadowSummary():book?.inspect(op);},
        record:(...args)=>{live();return ctx.config.reports && book?.record(...args);},
      }),
      book:()=>({
        archive:()=>{live();return ctx.config.includeArchive?book?.records()??[]:[];},
        visible:items=>{live();return book?.filter(items)??[];},
        mood:()=>{live();return book?.mood();},
      }),
      jobDocument:()=>({
        jobProfile:createHash('sha256').update(JSON.stringify(['jobs',namespace??ownerKey])).digest('hex'),
        jobDocument:(taskId,sha)=>{
          live();
          if (!config.pluginCommands || !/^cmd-\d{8}-[1-9]\d{0,6}$/.test(taskId) || !/^[a-f0-9]{64}$/.test(sha))
            throw Error('JOB_DOCUMENT_DENIED');
          const input=host?.getPluginInstance('workspace')?.download({path:'outbox/'+taskId+'.md',sha});
          if (!input || input.bytes.length>16000) throw Error('JOB_DOCUMENT_DENIED');
          return Buffer.from(input.bytes,'base64').toString('utf8');
        },
      }),
      documents:()=>{
        const workspace=()=>{
          live();
          const instance=host?.getPluginInstance('workspace');
          if (!config.pluginCommands || !instance) throw Error('WORKSPACE_OFFLINE');
          return instance;
        };
        return {
          heartbeat:!!(background && config.pluginCommands && ctx.config.watch),
          windowNotice:state=>{
            live();
            if (!['IDLE','CLOSED','UNKNOWN'].includes(state)) throw Error('INVALID_WINDOW_STATUS');
            log('DESKTOP_WINDOW_'+state);
          },
          openDocument:path=>Buffer.from(workspace().download({path}).bytes,'base64'),
          saveDocument:(name,buffer)=>workspace().change({action:'capture',name,bytes:buffer.toString('base64')}),
        };
      },
      outbox:()=>outboxPort({ctx,live,config,allowed,ownerKey,guardedSend,sendMedia,channel,host:()=>host,background}),
      pickup:()=>{
        const peers=new Set(ctx.config.peers);
        if ([...peers].some(k=>!allowed.has(k)||!k.startsWith('private:'))) throw Error('INVALID_PICKUP_PEERS');
        const canPickup=key=>config.pluginCommands===true && ctx.config.pickup && !!sendMedia &&
          peers.has(key) && !host?.isConversationSilenced(key) && !host?.isConversationSilenced(ownerKey);
        return {canPickup,pickupFile:(key,item)=>{
          live();
          if (!canPickup(key)||item.kind!=='file') throw Error('PICKUP_DENIED');
          return sendMedia(key,item);
        }};
      },
      reminders:()=>{
        const deliveryAvailable=()=>background && config.pluginCommands===true && ctx.config.delivery===true &&
          !ctx.signal.aborted && !host?.isConversationSilenced(ownerKey);
        return {deliveryAvailable,remind:text=>{
          live();
          if (!deliveryAvailable() || busy()) throw Error('REMINDER_UNAVAILABLE');
          return guardedSend(ownerKey,text);
        }};
      },
      identity:()=>({getOwnerQQ:()=>owner,getAccountScope:()=>namespace}),
      background:()=>({isBgWatchDisabled:()=>!background || ctx.signal.aborted}),
      privateRoot:()=>({rootDir:dataPath('private')}),
      ...communicationPorts({ctx,ownerKey,allowed,guardedSend,sendMedia,live,config,background,respond,audio,chat,listeners,host:()=>host}),
      source:()=>({beginSourceEvent:()=>{
        live();
        const version=epoch();
        let closed=false;
        return (kind,title)=>{
          if (closed || ctx.signal.aborted || version!==epoch()) return;
          closed=true;
          try {live();recordSource?.(id,kind,title);} catch {log('SOURCE_EVENT_FAILED');}
        };
      }}),
      publish:()=>({publishBrief:read=>{
        publishers.set(id,read);
        ctx.onDispose(()=>publishers.delete(id));
      }}),
      briefs:()=>({getMaterials:()=>[...publishers].flatMap(([key,read])=>
        host?.getPluginStatus(key)?.state==='active' ? [read()] : []).filter(Boolean).join('\n\n')}),
      night:()=>({
        memoryVisible:text=>{live();return visible(text);},
        nightStatus:kind=>routines?.()?.jobStatus(kind)??{
          registered:jobs.has(kind),enabled:false,running:false,
        },
        triggerNight:(kind,signal)=>{
          live();
          return routines?.()?.trigger(kind,signal)??{ok:false,code:'ROUTINE_DISABLED'};
        },
        registerNightTasks(tasks) {
          for (const [kind,job] of tasks) {
            if (!['diary','dream'].includes(kind) || jobs.has(kind)) throw new Error('INVALID_JOB');
            jobs.set(kind,{id,job});
            ctx.onDispose(()=>jobs.delete(kind));
          }
        },
      }),
      explore:()=>({
        stateDir:STATE_DIR,budgetDir:STATE_DIR,configPath:dataPath(id+'.json'),
        notesDir:dataPath('workspace/notes/research'),isAsleepFn:asleep,isBusy:busy,
        getExplorationBudget:()=>budget,
      }),
      localFetch:()=>({
        ...(ctx.config.ranker && {rankFetch:async (_url,options)=>{
          if (!background) throw Error('PLUGIN_MODEL_OFF');
          const call=endpoint(ctx.config.ranker);
          const data=await call(JSON.parse(options.body),{
            signal:AbortSignal.any([live(),options.signal]),limit:65536,
          });
          return {ok:true,json:async()=>data};
        }}),
        fetchImpl:(url,options={})=>{
        if (!background || !ctx.config.api?.baseUrl) throw new Error('PLUGIN_MODEL_OFF');
        const local = loopback(url,'http:');
        if (new URL(local).origin !== new URL(loopback(ctx.config.api.baseUrl,'http:')).origin) {
          throw new Error('PLUGIN_MODEL_DENIED');
        }
        const signal=live();
        return fetch(local,{...options,redirect:'error',signal:options.signal?AbortSignal.any([signal,options.signal]):signal});
      }}),
    };
    for (const port of ctx.manifest.ports) Object.assign(service,available[port]());
    attachOutreach(service,{ctx,config,allowed,channel,ownerKey,namespace,activity,asleep,socialSignal,
      silenced:key=>socialSignal?.().aborted||host?.isConversationSilenced(key)||!host?.roomSpeech(key,'check'),chat,guardedSend,live});
    if (Object.hasOwn(adapters,id)) {
      await bindAdapter(service,adapters[id],ctx,signal,live);
    }
    onActivate?.(id,ctx.config,ctx.onDispose);
    const ports=Object.freeze(service);
    return createService ? createService(ports,ctx) : ports;
  }
  host=await createPluginHost({
    cfg:{plugins},pluginsDir,addonsDir,bindService,allowSensitiveCapabilities:sensitive,stateDir:STATE_DIR,
    allowServicePorts:{...grants,...addonGrants},
    materials:async()=> (await import('./ports/materials.mjs')).createDefaultSelfMaterials({completedLife}),isBusy:busy,log,
  });
  try {
    const requested=Object.keys(plugins).filter(id=>plugins[id]?.enabled===true);
    const missing=requested.filter(id=>!host.getPluginStatus(id));
    if (missing.length) throw new Error('UNKNOWN_PLUGIN: '+missing.join(', '));
    await host.start();
    const failed=requested.filter(id=>host.getPluginStatus(id)?.state!=='active');
    if (failed.length && (config.pluginFailure!=='isolate' || failed.some(id=>Object.hasOwn(sessionGuards,id)))) throw new Error('Plugin startup failed: '+failed.join(', '));
    return Object.freeze({...host,listeners:()=>Object.fromEntries(listeners),getJob(kind) {
      const entry=jobs.get(kind);
      return entry && host.getPluginStatus(entry.id)?.state==='active' ? entry.job : null;
    }});
  } catch (error) { await host.stop(); throw error; }
}
