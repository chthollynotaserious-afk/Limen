import {awareness} from './release.mjs';
import {modelRouter} from './inference.mjs';
import fs from 'node:fs';
import {DATA_ROOT,STATE_DIR,dataPath} from '../paths.mjs';
import {openStore} from '../store.mjs';
import {openPlugins} from '../services.mjs';
import {localModel} from '../model.mjs';
import {createTurnQueue} from './queue.mjs';

// The composition root owns startup/teardown. Business modules receive only
// their ports. They do not import channel clients or construct a plugin host.
export async function openSession({config,identity,send:transport,log,options}) {
  const {owner,self,key,room,allowed}=identity;
  if (config.model && (config.managedModel || config.routing)) throw Error('MODEL_SOURCE_AMBIGUOUS');
  let chat=options.chat,managed,router;
  const migrated=fs.existsSync(dataPath('continuity')) || fs.existsSync(dataPath('prepared'));
  const evolving=config.evolution===true;
  if (migrated!==(config.continuity===true) || (migrated && ((!config.onebot && !config.ownerBinding) || (config.background && !evolving) || config.persona))) {
    throw new Error('PROFILE_CONFIG_MISMATCH');
  }
  if (config.routines && !evolving) throw new Error('ROUTINES_REQUIRE_EVOLUTION');
  const queue=createTurnQueue();
  const state={};
  const activity=new Map();
  let revision=0;
  function setActivity(paused) {
    if (closing||queue.closed()) throw Error('CANCELLED');
    const value=store.social.set(paused);
    if (paused) {
      activity.clear();
      state.routines?.inbound();
    }
    return value;
  }
  function inbound(key) {
    if (store.social.signal().aborted) return;
    if (!allowed.has(key)) return;
    const version=++revision;
    // Invalidate any pending draft immediately. Eligibility requires a
    // completed ordinary guest turn, not a command, duplicate or relay.
    activity.set(key,{revision:version});
    return ()=>{
      if (activity.get(key)?.revision===version) activity.set(key,{revision:version,at:Date.now()});
    };
  }
  let timer,host,life,profile,store,closing;

  async function send(destination,body,meta={},transfer) {
    const {origin,signal}=meta;
    signal?.throwIfAborted();
    const track=['chat','outbox','room-outreach'].includes(origin);
    const finish=track?store.delivery.reserve(room,identity.scope(destination),body,
      {...meta,keep:origin==='outbox'&&config.plugins?.outbox?.retainText===true}):null;
    let result;
    try {
      result=await (transfer?transfer():transport(destination,body));
      if (result===false||result?.ok===false||result?.accepted===false) throw Error('DELIVERY_UNCONFIRMED');
    } catch (err) {
      if (!closing&&track) log('DELIVERY_UNKNOWN');
      throw err;
    }
    if (!closing&&!signal?.aborted) finish?.(result);
    return result;
  }
  function drain() {
    const {evolution}=state;
    if (evolution) store.drain(room,r=>evolution.append(key,r.event,r.question,r.reply,r.at));
  }
  async function forget() {
    activity.clear();
    clearInterval(timer);
    await state.routines?.close(true);
    state.routines=undefined;
    const reset=host.captureSession('forgotten');
    store.forget(room);
    router?.shares.remove();
    await reset({});
    state.evolution?.close();
    state.evolution=undefined;
  }
  function close() {
    if (!closing) closing=(async()=>{
      clearInterval(timer);
      const pending=queue.stop();
      const errors=[];
      const stopPlugins=async()=>{
        const stopped=await host?.stop();
        if (stopped && Object.values(stopped).some(r=>!r.ok)) throw new Error('PLUGIN_CLEANUP_FAILED');
      };
      for (const cleanup of [()=>pending,()=>state.routines?.close(),stopPlugins,
        ()=>life?.close(),()=>state.evolution?.close(),()=>profile?.close(),()=>managed?.close(),()=>store?.close()]) {
        try { await cleanup(); } catch(error) {errors.push(error);}
      }
      if (errors.length) throw new AggregateError(errors,'SESSION_CLEANUP_FAILED');
    })();
    return closing;
  }
  try {
    if (migrated) {
      const {openContinuity}=await import('../continuity.mjs');
      profile=openContinuity(DATA_ROOT,owner,self);
    }
    fs.mkdirSync(STATE_DIR,{recursive:true,mode:0o700});
    store=openStore(room,options.isolatedRole);
    store.bindOwner(room,evolving || migrated || !!options.isolatedRole);
    if (options.newWorkspace===true) store.threads.rotate([room,...[...allowed].map(key=>identity.scope(key))]);
    if (!options.chat && config.model) {
      router=modelRouter({providers:[{...config.model,id:'local'}],routes:{owner:['local']},cooldownMs:0},store.usage,{preferences:store.choices,log});
      chat=router.chat;
    } else if (!options.chat && (config.managedModel || config.routing)) {
      if (config.managedModel) {
        const {openManaged}=await import('./managed.mjs');
        managed=await openManaged(config.managedModel,options.signal);
      }
      router=modelRouter(config.routing??{providers:[],routes:{owner:['managed']}},store.usage,{managed,preferences:store.choices,log,
        permitsGuest:target=>allowed.has(target)&&identity.permits(target),
        managedIdentity:config.managedModel&&[config.managedModel.executable,config.managedModel.modelFile]});
      chat=router.chat;
    }
    if (!router) store.choices.shares.remove();
    if (evolving && store.recallEnabled(room)) {
      const {openEvolution}=await import('../evolution.mjs');
      state.evolution=openEvolution({stateDir:STATE_DIR,owner,self:self||"denia",imported:migrated});
    }
    drain();
    if (migrated || config.life===true || (evolving && config.life!==false)) {
      const {openLife}=await import('../life.mjs');
      life=await openLife({frozen:migrated && !evolving,evolve:evolving,initialize:evolving && !migrated,walks:options.walks??null,
        publicOutdoors:evolving && config.publicOutdoors===true,
        effects:evolving?effect=>state.evolution?.effect(effect):null});
    }
    const sendMedia=options.sendMedia;
    const adapters={...options.adapters};
    if (managed && config.plugins?.['train-pipeline']?.localSwitch && !adapters['train-pipeline']) {
      adapters['train-pipeline']=({currentSignal})=>({
        deployModel:data=>managed.deployModel(data,currentSignal()),rollback:()=>managed.rollback(currentSignal()),
        selection:managed.status,
      });
    }
    if (life && config.plugins?.selfie?.generation?.useLife && !adapters.selfie) adapters.selfie={scene:life.snapshot};
    if (life?.features) adapters.world={position:life.features.position,run:life.features.run};
    if (config.onebot && options.channel) {
      const call=(action,...args)=>{
        const channel=options.channel();
        if (!channel) throw Error('ONEBOT_OFFLINE');
        return channel[action](...args);
      };
      if (config.onebot.qzone===true) adapters.qzone={scope:room,qzone:(payload,signal)=>call('qzone',payload,signal)};
      if (config.onebot.stickers===true) adapters.stickers=({currentSignal})=>({
        stickerScope:room,stickerAccount:(payload,signal)=>call('stickers',payload,
          AbortSignal.any([currentSignal(),signal].filter(Boolean))),
      });
      adapters.qq=({currentSignal})=>({
        members:key=>call('members',key),inspect:(key,id,mode)=>call('inspect',key,id,mode,currentSignal()),
        status:()=>call('status'),contacts:kind=>call('contacts',kind),requests:()=>call('requests'),
        decide:(code,approve)=>call('decide',code,approve),mute:(key,on)=>call('mute',key,on),
        async sync(key,count) {
          if (!identity.permits(key) || !store.recallEnabled(identity.scope(key))) throw Error('ARCHIVE_DENIED');
          const signal=currentSignal();
          const rows=await call('history',key,count);
          signal.throwIfAborted();
          return store.archive.import(identity.scope(key),rows);
        },
        clear(key) {
          if (!identity.permits(key)) throw Error('ARCHIVE_DENIED');
          store.archive.clear(identity.scope(key));
        },
      });
    }
    options.signal?.throwIfAborted();
    const current=new Map();
    host=await openPlugins({onActivate:(id,cfg,dispose)=>{
      current.set(id,cfg);
      dispose(()=>current.delete(id));
    },config,owner,allowed,send,sendMedia,channel:options.channel,toolContext:options.toolContext,chat,respond:options.respond,audio:options.audio,log,busy:queue.busy,
      routines:()=>state.routines,activity:key=>activity.get(key)?.at?activity.get(key):null,namespace:room,epoch:()=>store.epoch(room),
      socialSignal:store.social.signal,
      completedLife:()=>store.recallEnabled(room)&&life?.features&&state.evolution ?
        state.evolution.visibleAll(key,life.features.completed()).map(r=>r.fact):[],
      recordSource:(id,kind,title)=>store.feed.append(room,id,kind,title),
      workspaceStart:key=>store.threads.started(identity.scope(key)),
      forgetRoom:key=>{router?.shares.remove(key);store.forget(identity.scope(key));activity.delete(key);},
      visible:text=>!!state.evolution?.visible(key,text),
      book:{
        records:()=>store.recallEnabled(room)?profile?.ownerCards()??[]:[],
        filter:items=>state.evolution?.visibleAll(key,items)??profile?.visibleAll(items)??items,
        mood:()=>state.evolution?.emotion()??profile?.emotion(),
        vetoed:()=>!!state.evolution?.vetoed(),activity:()=>life?.snapshot()?.activity,
        inspect:mode=>state.evolution?.inspectMood(key,mode),
        record:(...args)=>state.evolution?.updateMood(key,...args),
      },
      addonsDir:options.addonsDir,
      asleep:()=>life?.snapshot().activity==='sleep',adapters,pluginsDir:options.pluginsDir});
    if (config.routines && state.evolution) {
      if (['diary','dream'].some(k=>config.routines[k]===true && !host.getJob(k))) throw new Error('ROUTINE_PROFILE_REQUIRED');
      const {openRoutines}=await import('../routines.mjs');
      state.routines=openRoutines({
        getPurpose:config.plugins?.purpose?.enabled && config.plugins.purpose.guide?
          ()=>host.getPluginInstance('purpose'):undefined,
        socialPaused:()=>store.social.signal().aborted,
        owner,getJob:host.getJob,flags:config.routines,deliver:send,generate:chat,
        judge:options.judge??router?.shadow??localModel(config.shadowModel),judgeName:router?.shadow?'shadow':config.shadowModel?.name,
        judgeTimeoutMs:config.shadowModel?.timeoutMs,
        history:at=>store.recent(room,owner,at),snapshot:()=>life?.snapshot()??{},vetoed:state.evolution.vetoed,
        blocked:()=>queue.closed() || queue.busy() || host.isConversationSilenced(key),
      });
      timer=setInterval(()=>state.routines?.tick()?.catch(()=>log('ROUTINE_FAILED')),60000);
      timer.unref();
    }
    const persona=profile?.persona.text || config.persona?.trim() || '你是 Denia。只根据提供的对话和记忆回答，不编造经历。';
    options.signal?.throwIfAborted();
    store.releases.observe();
    const updates=params=>awareness({config,journal:store.releases,cfg:id=>current.get(id)??{},
      enabled:id=>host.getPluginStatus(id)?.state==='active'},params);
    return {config,identity,room,setActivity,chat,router,updates,log,send,sendMedia,store,profile,evolving,life,host,state,queue,
      persona,forget,drain,close,inbound};
  } catch(error) {
    try { await close(); } catch {log('SESSION_CLEANUP_FAILED');}
    throw error;
  }
}
