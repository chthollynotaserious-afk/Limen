import {avatarBytes,localAvatar} from '../channels/avatar.mjs';
import {randomUUID} from 'node:crypto';
import {safeText} from '../sensitive.js';
import {copyMedia} from '../channels/media.mjs';
import {ownerCommand} from './commands.mjs';
import {DIARY_DIR} from '../paths.mjs';

const mapped=new Map([
  ...'help activity weight review status models updates plugins life profile memory routines recall why now remember forget session role mode preset model prefer consolidate emotion-rollback plugin'.split(' ').map(name=>[name,'core']),
  ...'persona card promise slang'.split(' ').map(name=>[name,'personality']),
  ...'world home travel'.split(' ').map(name=>[name,'world']),
  ['entry','diary-dream'],['dream','diary-dream'],['selfie','selfie'],['sticker','stickers'],['train','train-pipeline'],
  ['tts','voice'],['wake','wake-call'],['task','tasks'],['remind','tasks'],
  ['qzone','qzone'],['room','room-outreach'],['purpose','purpose'],['feedback','affect'],['mood','affect'],['book','memory-book'],['pc','desktop'],['qq','qq'],['outbox','outbox'],['files','workspace'],['worker','worker'],['agent','agent'],['social','social'],['alt','social'],['create','selfie'],['balance','billing-watch'],['mail','gmail'],['web','web-explore'],['twitter','twitter'],['bili','bili'],
]);
const aliases=new Map(Object.entries({帮助:'help',小号:'alt',主人小号:'alt',授权小号:'alt',取消小号:'alt',模型权重:'weight',权重:'weight',比例:'weight',fastpath:'weight',状态:'status',会话:'session',角色:'role',模式:'mode',家:'home',旅行:'travel',
  自拍:'selfie',余额:'balance',邮件:'mail',叫醒:'wake',记忆:'memory',记忆书:'book',电脑:'pc',提醒:'remind',任务:'task'}));
const read=/^\/(?:alt(?: list)?|create(?: status)?|activity(?: status)?|updates(?: .*)?|room auto(?: status)?|room morning(?: status)?|sticker (?:stats|recent|receipts)|agent (?:tools|status|log)|worker (?:status|result \S+)|(?:web|twitter) (?:status|topics|notes|pages|show \d+)|dream brief|entry (?:drafts|preview \S+|capability|schedule)|review(?: list| show \S+)?|qzone (?:list \S+|status)|purpose (?:status|preview|drafts)|feedback list|mood (?:status|events|archive|usage)|book (?:why|chapters|pending|list(?: \S+)?|(?:search|tech|show) .+)|pc (?:status|applications|ls(?: \S+)?|read \S+(?: \d+)?|word_read(?: \d+)?)|outbox (?:list|status|verify \S+)|qq (?:status|requests|(?:members|contacts|detail|forward) .+)|files (?:list|tickets|history|(?:csv|archive|read|sections|search) .+)|social (?:list|unread|(?:state|members|history|limits|summary) \S+)|(?:help|weight|status|plugins|models|life|profile|routines|memory|balance|mode)|(?:role|session|sticker|dream|task|remind|selfie)(?: list)?|role limit|preset(?: (?:show|list)(?: \S+)?)?|role show(?: \S+)?|(?:recall|why|now) .+|world (?:where|cities|activities|events|facts|habits|ledger|moments|pet)|home (?:view|wallet|savings|shop(?: \S+)?|wardrobe(?: \S+){0,2})|(?:persona show|slang list|promise list|card list|mail (?:status|drafts|receipts|labels)|train status|tts (?:status|list)|wake status))$/u;
const restricted=/^\/(?:mail (?:send|发送|auth|授权|续期|续授权)|bili (?:confirm|publish|share)|tts (?:send|say)|wake (?:test|call))\b/i;

export function classify(value) {
  if (typeof value!=='string' || value.length>8192 || !value.startsWith('/') ||
      /[\x00-\x1f\x7f]/u.test(value) || safeText(value)!==value) return null;
  const [word,...args]=value.trim().slice(1).split(/\s+/);
  if (word==='授权小号'||word==='取消小号') args.unshift(word==='授权小号'?'add':'remove');
  const cmd=aliases.get(word)??word.toLowerCase();
  const plugin=mapped.get(cmd);
  const text='/'+[cmd,...args].join(' ');
  if (!plugin || restricted.test(text) || cmd==='mail' && !/^(?:search|read|labels|drafts|draft|preview|status|receipts|mark|reply|discard)$/.test(args[0]??'') ||
      cmd==='bili' && !['status','comments','videos','articles'].includes(args[0]) ||
      cmd==='tts' && !['status','on','off','list','use'].includes(args[0]) ||
      cmd==='wake' && !/^\/wake (?:status|clear|cancel(?: (?:daily|once|每天|一次))?|tz (?:UTC|[A-Za-z_]+(?:\/[A-Za-z_+0-9-]+)+)|\d\d?:\d\d(?: (?:daily|once|每天|一次))?)$/u.test(text)) return null;
  return {cmd,plugin,text,tier:read.test(text)?'direct':'confirm'};
}

export const commandLabel=text=>classify(text)?.cmd;

export function operator(app,channel,inTurn=false) {
  const {room,identity:{key,owner},store,state,host,config,persona,queue}=app;
  const started=Date.now();
  // An owner-only solver already holds the serialized turn. Its command
  // facade admits read routes only. All proposed changes go through review.
  const dispatch=inTurn?async(work,signal)=>{signal.throwIfAborted();return work(signal);}:queue.enqueue;
  const enabled=id=>id==='core' || config.pluginCommands===true && host.getPluginStatus(id)?.state==='active';
  function catalog() {
    const commands=[];
    for (const [cmd,id] of mapped) if (enabled(id)) {
      const tier=classify('/'+cmd)?.tier??'confirm';
      commands.push({cmd,name:cmd,tier});
    }
    return commands;
  }
  async function command(input,{confirm=false,signal,source='web',requestId=randomUUID()}={}) {
    const label=classify(input)?.cmd;
    const at=Date.now(),before=store.epoch(room);
    let outcome='error';
    try {
      const value=await execute(input,{confirm,signal,source,requestId});
      outcome='returned';
      return value;
    } catch (error) {
      if (signal?.aborted) outcome='cancelled';
      else if (['UNKNOWN_COMMAND','CONFIRM_REQUIRED','DUPLICATE_EVENT'].includes(error.message)) outcome='denied';
      throw error;
    } finally {
      if (label&&label!=='forget'&&before===store.epoch(room)) store.audit.note(room,inTurn?'agent':source,'command:'+label,outcome,Date.now()-at);
    }
  }
  async function execute(input,{confirm,signal,source,requestId}) {
    let route=classify(input);
    if (!route || !enabled(route.plugin)) throw Error('UNKNOWN_COMMAND');
    if (route.tier==='confirm' && (inTurn||confirm!==true)) throw Error('CONFIRM_REQUIRED');
    if (typeof requestId!=='string' || !/^[\w.:-]{1,100}$/.test(requestId)) throw Error('BAD_REQUEST');
    const event='owner:'+source+':'+requestId;
    return dispatch(async live=>{
      if (store.seen(room,event)) throw Error('DUPLICATE_EVENT');
      const parts=[];
      const sendOwner=s=>{
        live.throwIfAborted();
        if (typeof s==='string' && s && parts.length<16) parts.push(safeText(s).slice(0,12000));
      };
      if (route.tier!=='direct') store.record(room,event,'','');
      if (route.cmd==='review') {
        if (source==='tools') throw Error('OUTBOUND_DENIED');
        const review=app.reviews.resolve(route.text);
        if (review.reply) return {ok:true,cmd:'review',tier:route.tier,reply:review.reply,messages:[{type:'text',text:review.reply}]};
        route=classify(review.text);
        if (!route || !enabled(route.plugin)) throw Error('UNKNOWN_COMMAND');
      }
      if (route.plugin==='core') {
        const recall=query=>{
          if (!store.recallEnabled(room)) return '';
          if (!state.evolution) return app.profile?.search(key,query)??'';
          const {memory,association}=state.evolution.lookup(key,query);
          return [memory,association].filter(Boolean).join('\n');
        };
        const reply=await ownerCommand(route.text,event,{...app,...state,key,room,recall});
        if (reply===undefined) throw Error('UNKNOWN_COMMAND');
        sendOwner(reply);
      } else {
        const result=await host.handleOwnerCommand({
          text:route.text,rawCmdText:route.text,plainContent:route.text,textContent:route.text,signal:live,surface:source,
          kind:'private',isOwner:true,key,id:owner,event:{message_id:event,user_id:owner},attachments:[],sendOwner,
          sendToQQ:(dest,s)=>{if(dest!==key) throw Error('OUTBOUND_DENIED');return sendOwner(s);},
        },route.plugin);
        if (!result.handled || !result.ok) throw Error('COMMAND_UNAVAILABLE');
        if (!parts.length) sendOwner(result.result?.text);
      }
      return {ok:true,cmd:route.cmd,tier:route.tier,reply:parts.join('\n'),messages:parts.map(text=>({type:'text',text}))};
    },signal);
  }
  function view(name,data={}) {
    const pictures=()=>host.getPluginInstance('selfie')?.pictures;
    switch (name) {
      case 'activity':return store.social.status();
      case 'health': return {uptime:Math.trunc((Date.now()-started)/1000),queue:queue.depth(),stopping:queue.closed(),
        channel:channel?.()?.status?.()??{connected:false},identity:config.ownerBinding?'local-profile':config.onebot?'qq':'local',
        controls:config.pluginControl===true,plugins:config.pluginCommands===true,background:config.background===true,
        lastErrors:app.events(),active:host.status().activeCount};
      case 'status':return host.status();
      case 'preset':return store.roles.preset(room,data.mode);
      case 'public-role':return {prompt:config.publicPersona?.trim()||'你是 Denia。请保护私人信息。'};
      case 'role':return store.roles.view(room,data.name,persona);
      case 'capture':{
        const capture=enabled('affect') && host.getPluginInstance('affect').capture;
        if (!capture) throw Error('UNKNOWN_VIEW');
        return capture.view();
      }
      case 'cross-events':return store.feed.list(room,enabled,data);
      case 'updates':return app.updates(data);
      case 'versions':return store.releases.list();
      case 'notices':return store.notices.list();
      case 'audit':return store.audit.list(room,data);
      case 'agent':return enabled('agent')?host.getPluginInstance('agent')?.log()??[]:[];
      case 'model-shares':return {
        targets:[...app.identity.allowed].filter(target=>app.identity.permits(target)).sort(),
        rules:app.router?.shares.list()??[],
      };
      case 'usage':return store.usage.report(data.kind??'summary',data);
      case 'sessions':return {active:store.threads.current(room),items:store.threads.all(room)};
      case 'timeline':return store.threads.timeline(room,data.name,data.limit??48);
      case 'desktop':case 'desktop-approval':case 'desktop-file':case 'desktop-screen':{
        if (!enabled('desktop')) throw Error('UNKNOWN_VIEW');
        const desk=host.getPluginInstance('desktop');
        try {return name==='desktop-approval'?desk.status(true):name==='desktop'?desk.status():name==='desktop-file'?desk.download(data.path):desk.image();}
        catch {throw Error('BAD_REQUEST');}
      }
      case 'purpose':case 'affect':
        if (!enabled(name)) throw Error('UNKNOWN_VIEW');
        return host.getPluginInstance(name).view();
      case 'slang':return enabled('personality')?host.getPluginInstance('personality').words(data):null;
      case 'worker':if (!enabled('worker')) throw Error('UNKNOWN_VIEW');
        return host.getPluginInstance('worker').status();
      case 'reviews':return app.reviews.list();
      case 'book':if (!enabled('memory-book')) throw Error('UNKNOWN_VIEW');
        return host.getPluginInstance('memory-book').overview();
      case 'rooms':return enabled('social')?host.getPluginInstance('social')?.list()??[]:[];
      case 'room-background':case 'room-summary':case 'room-history':{
        if (!enabled('social')) throw Error('UNKNOWN_VIEW');
        try {
          const social=host.getPluginInstance('social');
          if (name==='room-background') return social.background(data.key);
          return name==='room-summary'?social.digest(data.key):social.history(data.key);
        }
        catch {throw Error('BAD_REQUEST');}
      }
      case 'autonomous':return enabled('room-outreach')?host.getPluginInstance('room-outreach')?.status()??null:null;
      case 'dispatch':return enabled('outbox')?host.getPluginInstance('outbox')?.panel()??null:null;
      case 'verify-sent':{
        const {target='owner',kind}=data;
        const raw=target==='owner'?key:/^[1-9]\d{4,15}$/.test(target)&&kind?kind+':'+target:target;
        if (typeof raw!=='string'||!app.identity.permits(raw)||kind&&!raw.startsWith(kind+':')) throw Error('BAD_REQUEST');
        const delivery=data.delivery===true;
        const original=raw===key?'owner':raw;
        const scheduled=delivery&&enabled('outbox')?host.getPluginInstance('outbox').queued(original):[];
        return store.delivery.verify(room,app.identity.scope(raw),{...data,delivery},scheduled);
      }
      case 'outbox':return enabled('outbox')?host.getPluginInstance('outbox')?.list()??[]:[];
      case 'stickers':return enabled('stickers')?host.getPluginInstance('stickers')?.list()??[]:[];
      case 'sticker-recent':return enabled('stickers')?host.getPluginInstance('stickers').recent():[];
      case 'sticker-stats':return enabled('stickers')?host.getPluginInstance('stickers').stats():null;
      case 'sticker':return enabled('stickers')?host.getPluginInstance('stickers')?.image(data.id)??null:null;
      case 'files':case 'download':{
        if (!enabled('workspace')) throw Error('UNKNOWN_VIEW');
        const files=host.getPluginInstance('workspace');
        try {return name==='files'?files.inspect(data):files.download(data);}
        catch {throw Error('BAD_REQUEST');}
      }
      case 'tasks':return host.getPluginInstance('tasks')?.list()??[];
      case 'visual':return pictures()?.jobs?.status()??null;
      case 'album':return pictures()?.album()??[];
      case 'image':return pictures()?.image(data.id)??null;
      case 'memory':return {notes:store.notes(room),recall:store.limen?.recall()??store.recallEnabled(room),cards:app.profile?.cards??0,
        ...(store.limen?{records:store.limen.list()}:{})};
      case 'search':return typeof data.query==='string'?store.search(room,data.query):'';
      case 'help':return {commands:catalog(),sections:host.getHelpSections()};
      case 'metrics':return {hooks:host.getStatusHooks(),routes:host.listRoutes(),tools:host.listMcpTools()};
      default:throw Error('UNKNOWN_VIEW');
    }
  }
  async function diary({id,query}={}) {
    if (!enabled('diary-dream')) throw Error('DIARY_DISABLED');
    const {listEntries,readEntry,searchEntries}=await import('../diary-store.js');
    const clean=({id,date,time,topics,mood,trigger,preview,body,snippet})=>({id,date,time,topics,mood,trigger,preview:preview??snippet,body});
    if (typeof id==='string' && id) {
      const entry=readEntry(DIARY_DIR,{id}).entry;
      return entry?clean(entry):null;
    }
    const list=typeof query==='string' && query?searchEntries(DIARY_DIR,{query,limit:40}):listEntries(DIARY_DIR,{limit:40});
    return (list.entries??list.results??[]).map(clean);
  }
  const change=(name,data,signal)=>queue.enqueue(live=>{
    if (name==='capture') {
      const capture=enabled('affect') && host.getPluginInstance('affect').capture;
      if (!capture) throw Error('UNKNOWN_VIEW');
      return capture.run(data,live);
    }
    if (name==='notice') return store.notices.change(data);
    if (name==='clear-tools') return {cleared:store.audit.clear(room,true)};
    if (name==='reset-usage') return {cleared:store.usage.reset(),budgetPreserved:true};
    if (name==='stickers' && enabled('stickers')) {
      try {return host.getPluginInstance('stickers').upload(data);}
      catch {throw Error('UPDATE_REJECTED');}
    }
    if (name==='files' && enabled('workspace')) {
      try {return host.getPluginInstance('workspace').change(data);}
      catch {throw Error('UPDATE_REJECTED');}
    }
    if (name==='preset' && store.roles.editPreset(room,data)) return view('preset',{mode:data.mode});
    if (name==='role' && store.roles.change(room,data.action,data.name,data.body,data.revision))
      return view('role',{name:['delete','limit','mode'].includes(data.action)?undefined:data.action==='rename'?data.body:data.name});
    if (name==='remove-note') {
      if (store.limen) store.limen.remove(data);
      else if (!store.dropNote(room,data.note)) throw Error('UPDATE_REJECTED');
      return view('memory');
    }
    throw Error('UPDATE_REJECTED');
  },signal);
  function perceive(items,signal) {
    const attachments=copyMedia(items);
    return dispatch(live=>host.perceive({key,isOwner:true,attachments,signal:live}),signal);
  }
  const propose=(input,name,signal)=>dispatch(()=>{
    const route=classify(input);
    if (!route || !enabled(route.plugin)) throw Error('UNKNOWN_COMMAND');
    return app.reviews.propose(route,name);
  },signal);
  const stickerCatalogue=signal=>dispatch(async live=>{
    const instance=host.getPluginInstance('stickers');
    if (!enabled('stickers')||!instance?.catalogue) throw Error('STICKER_ACCOUNT_DENIED');
    const result=await instance.catalogue(live);
    if (host.getPluginInstance('stickers')!==instance) throw Error('STICKER_ACCOUNT_DENIED');
    return result;
  },signal);
  async function avatar(accountAccess,signal) {
    if (!config.onebot) return localAvatar();
    const current=channel?.();
    const qq=host.getPluginInstance('qq');
    if (!accountAccess||config.onebot.avatar!==true||!enabled('qq')||!qq||!current?.avatar) throw Error('AVATAR_UNAVAILABLE');
    const data=await current.avatar(signal);
    if (channel()!==current||host.getPluginInstance('qq')!==qq||!enabled('qq')) throw Error('AVATAR_UNAVAILABLE');
    return avatarBytes(data,'current-qq-avatar');
  }
  async function messageImages(dest,id,signal) {
    if (!enabled('qq')||!app.identity.allowed.has(dest)) throw Error('BAD_REQUEST');
    const list=await channel?.()?.inspect(dest,id,'media',signal);
    if (!enabled('qq')||!list) throw Error('BAD_REQUEST');
    return list.filter(m=>m.kind==='image').map(m=>m.buffer);
  }
  let analyzing=false;
  async function video(params,signal) {
    if (analyzing || !enabled('workspace') || !enabled('perception')) throw Error('MEDIA_UNAVAILABLE');
    const workspace=host.getPluginInstance('workspace'),vision=host.getPluginInstance('perception');
    const epoch=store.epoch(room);
    if (!vision?.analyze) throw Error('MEDIA_UNAVAILABLE');
    if (params.mode==='manual') return vision.analyze(null,params,signal);
    if (!/^inbox\/.+\.(?:mp4|webm|gif|webp|m4a|wav|ogg|mp3)$/i.test(params.path)) throw Error('BAD_MEDIA');
    analyzing=true;
    try {
      const input=workspace.download(params);
      const data=await vision.analyze(Buffer.from(input.bytes,'base64'),params,signal);
      if (store.epoch(room)!==epoch || host.getPluginInstance('workspace')!==workspace ||
          workspace.inspect({action:'stat',path:params.path}).sha!==input.sha) throw Error('REVISION_CHANGED');
      return {...data,sha:input.sha};
    } catch {throw Error('MEDIA_UNAVAILABLE');}
    finally {analyzing=false;}
  }
  function noteTool(name,outcome,elapsed,before) {
    if (before===store.epoch(room)) store.audit.note(room,inTurn?'agent':'mcp',name,outcome,elapsed);
  }
  function restrict(settings) {
    if (!config.adminAccess||!config.onebot||!app.identity.restrict) throw Error('SETTINGS_DENIED');
    const current=channel?.();
    if (channel&&!current?.restrict) throw Error('SETTINGS_CONFLICT');
    app.identity.restrict(settings);
    app.router?.shares.prune();
    current?.restrict(settings);
  }
  function setActivity(paused,signal) {
    if (inTurn) throw Error('OUTBOUND_DENIED');
    signal?.throwIfAborted();
    const state=app.setActivity(paused);
    store.audit.note(room,'web','command:activity','returned',0);
    return state;
  }
  return Object.freeze({setActivity,restrict,noteTool,video,epoch:()=>store.epoch(room),view,command,change,perceive,diary,catalog,propose,stickerCatalogue,avatar,messageImages});
}
