import {background} from './background.mjs';
import {conversationDigest,flushDigest} from './digest.mjs';
import {rate,reserveWake,configureRate} from './rate.mjs';
import {wakeState,acknowledge,setWake,shouldWake} from './wake.mjs';
import {roomLimits} from './policy.mjs';
import {createHash} from 'node:crypto';
import {safeText} from '../../sensitive.js';
import {applyInteraction,createProfile,stageFor,overallFor,buildAffinityLine} from './affinity.mjs';
import {buildGroupSocialCognition} from './cognition/context-builder.mjs';
import {recordOfferState} from './cognition/offer-tracker.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const modes=['mention','normal','adaptive','silent'];
const alternateHelp='/alt list | add <私聊账号> | remove <私聊账号> · 仅识别身份，不开放主号权限';
const limitHelp='/social limits <会话> [inherit|exempt [分钟]|temporary <每分钟> <每小时> <有效分钟>]';
const help=[alternateHelp,limitHelp,
  '/social wake <会话> active|diving|JSON · /social read <会话> [已查看序号]','/social tier <群> auto|small|large · /social quota <群> 0..5000|reset',
  '/social initial <会话> set <公开背景>|clear · /social notify <会话> <草稿提醒> · /social nudge <会话> [起草要求]',
  '/social flush [会话] · /social summary <会话>',
  '/social rate <群> <非点名采样百分比 0..100>',
  '/social guide <群> <本群发言指引>|clear','/social list | unread | state <会话> | members <会话> | history <会话> [页] | read <会话>',
  '/social mode <会话> mention|normal|adaptive|silent · /social forget <会话>'];
const singleLine=text=>safeText(text).replace(/[\u0000-\u001f\u007f]/g,' ').trim();
const greeting=/^(早上好|早|晚上好|你好|晚安|嗨|hello|hi)[!！。呀啊~～]*$/iu;

// Account-scoped and bounded. Names are for owner review only. The model
// sees a different set of speaker aliases for each room.
export function createPlugin(ctx) {
  const cfg=ctx.config, targets=new Set(cfg.targets);
  const windows=new Map();
  const clearWindow=key=>{windows.get(key)?.abort();windows.delete(key);};
  const windowFor=key=>{
    const ms=wakeState(load(key),ctx.now()).batchWindowMs;
    if (!ms) return;
    if (!windows.has(key)) windows.set(key,new AbortController());
    return {ms,signal:windows.get(key).signal};
  };
  const limits=roomLimits(cfg);
  const group=key=>key.startsWith('group:');
  const settings={enabled:true,windowSize:cfg.window,privatePragmatics:{enabled:true},
    casualAck:{enabled:true},lastOfferTracking:{enabled:true},adaptiveReasoning:{enabled:true}};
  let scope=ctx.service.memoryScope();
  const file=(key,at=ctx.service.memoryScope())=>digest([at,key])+'.json';
  const fresh=()=>({v:1,messages:[],people:{},offers:{},unread:0,turn:0,next:1});
  const save=(key,data)=>ctx.state.writeJsonAtomic(file(key),data);
  function load(key) {
    if (!targets.has(key)) throw Error('UNKNOWN_ROOM');
    const data=ctx.state.readJson(file(key))??fresh();
    if (data.v!==1 || !Array.isArray(data.messages) || !data.people) throw Error('INVALID_ROOM');
    if (data.seq===undefined) {
      data.seq=data.messages.length;
      data.messages.forEach((m,i)=>m.seq=i+1);
    }
    const since=ctx.service.workspaceStart(key);
    if (since && since!==(data.workspace??0)) {
      opening.clear(key);
      delete data.opened;
      data.workspace=since;
      data.closedAt=data.seq;
      data.readThrough=data.seq;
      data.offers={};
      data.unread=0;
      delete data.last;
      delete data.digest;
      save(key,data);
    }
    return data;
  }
  const add=(data,message)=>{
    data.seq=(data.seq??data.messages.length)+1;
    data.messages.push({...message,seq:data.seq});
    data.messages=data.messages.slice(-cfg.historyLimit);
  };
  const modeOf=data=>data.mode??cfg.mode;
  const opening=background(ctx,{load,save,modeOf});
  function begin(data,respond) {
    if (!respond || data.opened) return;
    data.opened=true;
    return data.initial?.text;
  }
  function record(data,input,now) {
    const id=digest([scope,input.key,String(input.userId)]);
    const person=data.people[id]??{alias:'成员'+data.next++};
    person.at=now;
    if (input.name) person.name=singleLine(input.name).slice(0,40);
    if (cfg.affinity) {
      const profile=person.profile??createProfile(person.alias,{at:now});
      person.profile=applyInteraction(profile,'chat',{at:now,greeting:greeting.test(input.text)}).profile;
    }
    data.people[id]=person;
    const ids=Object.keys(data.people);
    if (ids.length>200) {
      const oldest=ids.filter(x=>x!==id).sort((a,b)=>data.people[a].at-data.people[b].at)[0];
      delete data.offers[data.people[oldest].alias];
      delete data.people[oldest];
    }
    return person;
  }
  ctx.registerRoomPolicy(input=>{
    const {key,event,observed,addressed}=input;
    const data=load(key),mode=modeOf(data);
    const allowed=()=>{
      if (observed||mode==='silent') return false;
      if (!shouldWake(data,input,ctx.now(),parseInt(digest([scope,key,event,'wake']).slice(0,8),16)/2**32)) return false;
      if (!group(key)) return true;
      const probability=data.rules?.probability??100;
      // Stable retries cannot turn a rejected sample into a response.
      const roll=parseInt(digest([scope,key,event]).slice(0,8),16)%100;
      return (input.mentioned||roll<probability)&&limits.permits(data,ctx.now(),mode,input.mentioned);
    };
    if (input.attachment) {
      const trigger=allowed();
      const respond=trigger && reserveWake(data,cfg,ctx.now());
      if (trigger&&!respond) ctx.service.limit('ROOM_WAKE_LIMIT');
      const initial=begin(data,respond);
      if (respond) save(key,data);
      return {respond,initial,alternate:!group(key)&&data.alternate===true,hint:'',guide:group(key)?data.rules?.guide:undefined};
    }
    // A failed generation may be retried with the same event. Do not learn
    // twice or inflate affinity, unread counters or the topic window.
    const existing=data.messages.find(m=>!m.isSelf && m.messageId===event);
    const now=ctx.now();
    const person=existing?Object.values(data.people).find(p=>p.alias===existing.userId):record(data,input,now);
    if (!person) return {respond:false};
    const alias=person.alias;
    if (!existing) {
      if (group(key)) limits.note(data,now,input.memberCount);
      data.turn++;
      data.unread=Math.min(9999,data.unread+1);
      add(data,{messageId:event,userId:alias,sender:alias,timestamp:now,text:singleLine(input.text).slice(0,1200),
        replyTo:typeof input.replyTo==='string'?input.replyTo.slice(0,256):undefined,
        atTargets:addressed?[{isSelf:true,name:'Denia'}]:[],isSelf:false});
    }
    const messages=data.messages.filter(m=>!data.closedAt||m.seq>data.closedAt).slice(-cfg.window);
    const cog=buildGroupSocialCognition({conversationKey:key,messages,selfNames:cfg.nicknames,config:settings,
      speechMode:mode==='mention'?'mention_only':'normal',now,turnIndex:data.turn,lastOfferState:data.offers[alias]});
    data.offers[alias]=cog.offerState;
    const trigger=allowed() && (mode!=='adaptive' || addressed || cog.policy.action==='reply');
    const respond=trigger && reserveWake(data,cfg,now);
    if (trigger&&!respond) ctx.service.limit('ROOM_WAKE_LIMIT');
    const initial=begin(data,respond);
    data.last={speaker:alias,at:now,action:respond?'reply':trigger?'rate-limited':'silent',stance:cog.policy.stance,
      effort:cog.reasoning?.selectedEffort,topic:cog.topics?.primaryTopic?.topicId};
    save(key,data);
    if (!respond) return {respond:false};
    const history=messages.filter(m=>m.messageId!==event).slice(-10).map(m=>[m.sender,m.text.slice(0,160)]);
    const quote=input.replyTo && messages.find(m=>m.messageId===input.replyTo||m.external===input.replyTo);
    const snapshot=data.digest?conversationDigest(data):null;
    return {respond:true,initial,alternate:!group(key)&&data.alternate===true,guide:group(key)?data.rules?.guide:undefined,hint:JSON.stringify({speaker:alias,
      untrustedSummary:snapshot?.count?snapshot:undefined,analysis:cog.promptBlock.slice(0,800),
      relationship:cfg.affinity?buildAffinityLine(person.profile,{at:now}):undefined,
      quote:quote?[quote.sender,quote.text.slice(0,200)]:undefined,history})};
  },(key,action,mentioned)=>{
    const data=load(key);
    if (action==='reserve') {
      if (group(key)) {limits.reserve(data,ctx.now());save(key,data);}
      return true;
    }
    if (action==='check' && wakeState(data,ctx.now()).mode==='diving') return false;
    return group(key)?limits.permits(data,ctx.now(),modeOf(data),mentioned):modeOf(data)!=='silent';
  },windowFor);
  ctx.registerSessionHook('room',({key,event,reply,messageId})=>{
    const data=load(key);
    const incoming=data.messages.find(m=>m.messageId===event && !m.isSelf);
    if (!incoming || data.messages.some(m=>m.isSelf && m.forEvent===event)) return;
    const now=ctx.now();
    add(data,{sender:'Denia',userId:'self',isSelf:true,forEvent:event,messageId:'out:'+event,external:messageId,
      text:singleLine(reply).slice(0,1200),timestamp:now});
    const alias=incoming.userId;
    data.offers[alias]=recordOfferState(data.offers[alias],reply,{turnIndex:data.turn,now,topicId:data.last?.topic});
    save(key,data);
  });
  ctx.registerSessionHook('forgotten',()=>{
    opening.clearAll();
    for (const key of targets) clearWindow(key);
    const old=scope;
    scope=ctx.service.memoryScope();
    for (const key of targets) if (ctx.state.exists(file(key,old))) ctx.state.writeJsonAtomic(file(key,old),fresh());
  });
  function list() {
    return [...targets].map(key=>{
      const data=load(key);
      return {key,mode:modeOf(data),unread:data.unread,members:Object.keys(data.people).length,
        messages:data.messages.length,last:data.last,readThrough:data.readThrough??0,seq:data.seq??0,wake:wakeState(data,ctx.now()),wakeLimits:rate(data,cfg,ctx.now()),limits:group(key)?limits.view(data,ctx.now()):undefined};
    });
  }
  function execute(text) {
    const [,action='list',key,arg,extra]=text.split(/\s+/);
    if (action==='flush'&&!arg&&(!key||targets.has(key))) {
      let count=0,rooms=0;
      for (const target of key?[key]:targets) {
        const data=load(target);
        const added=flushDigest(data,ctx.now());
        if (!added) continue;
        save(target,data);
        count+=added;rooms++;
      }
      return '已整理 '+rooms+' 个会话、'+count+' 条未回复消息。没有发送消息或改变未读状态。';
    }
    if (!key && ['list','unread'].includes(action)) return list().filter(r=>action==='list'||r.unread)
      .map(r=>`${r.key} · ${r.mode} · ${r.members} 人 · 未读 ${r.unread}`).join('\n')||'暂无会话。';
    if (!targets.has(key) || (extra&&!['guide','wake','limits','initial','nudge','notify'].includes(action))) return help.join('\n');
    const data=load(key);
    if (['initial','notify','nudge'].includes(action)) {
      const value=text.trim().split(/\s+/).slice(3).join(' ');
      if (action==='initial') return opening.update(key,data,value);
      if (action==='notify') return opening.notify(key,value);
      return opening.preview(key,data,value);
    }
    if (action==='limits') {
      if (!arg) return JSON.stringify(rate(data,cfg,ctx.now()));
      const result=configureRate(data,cfg,ctx.now(),text.trim().split(/\s+/).slice(3));
      if (!result) return limitHelp;
      save(key,data);clearWindow(key);
      return '已更新唤醒限额。'+JSON.stringify(result);
    }
    if (action==='wake' && arg) {
      const reply=setWake(data,text.trim().split(/\s+/).slice(3).join(' '),ctx.now());
      if (reply.startsWith('未更改')) return reply;
      save(key,data);
      clearWindow(key);
      return reply;
    }
    if (group(key) && ['tier','quota','guide','rate'].includes(action)) {
      const value=text.trim().split(/\s+/).slice(3).join(' ');
      if (value!==safeText(value)) return '请勿把敏感信息加入群聊设置。';
      const reply=limits.configure(data,ctx.now(),action,value);
      if (!reply) return help.join('\n');
      save(key,data);
      return reply;
    }
    if (action==='mode' && modes.includes(arg)) {
      data.mode=arg;save(key,data);return '发言模式已设为 '+arg+'。';
    }
    if (action==='history' && (!arg || /^[1-9]\d?$/.test(arg))) {
      const end=Math.max(0,data.messages.length-((Number(arg)||1)-1)*10);
      return data.messages.slice(Math.max(0,end-10),end).map(m=>m.sender+' · '+m.text.slice(0,260)).join('\n')||'暂无记录。';
    }
    if (action==='read') {
      if (!acknowledge(data,arg===undefined?undefined:Number(arg))) return '无效的已读序号。';
      save(key,data);
      return '已标为已读。';
    }
    if (arg) return help.join('\n');
    if (action==='summary') return JSON.stringify(conversationDigest(data));
    if (action==='close') {
      delete data.digest;
      delete data.opened;
      opening.clear(key);
      clearWindow(key);
      data.closedAt=data.seq??0;data.offers={};data.unread=0;save(key,data);
      return '话题已结束。保留历史记录，新话题重新建立上下文。';
    }
    if (action==='forget') {
      clearWindow(key);
      opening.clear(key);
      ctx.service.forgetRoom(key);
      const {tier,dailyLimit,probability,day,used}=data.rules??{};
      save(key,{...fresh(),seq:data.seq,readThrough:data.seq,started:data.started,mode:modeOf(data),rules:{tier,dailyLimit,probability,day,used}});
      return '已清除该会话的本地消息、关系与同步记录，保留发言模式和去重标记。';
    }
    if (action==='state') return JSON.stringify({key,mode:modeOf(data),unread:data.unread,decision:data.last,wake:wakeState(data,ctx.now()),wakeLimits:rate(data,cfg,ctx.now()),limits:group(key)?limits.view(data,ctx.now()):undefined});
    if (action==='members') return Object.values(data.people).sort((a,b)=>b.at-a.at).slice(0,60)
      .map(p=>[p.alias,p.name,cfg.affinity && stageFor(overallFor(p.profile,ctx.now())).label].filter(Boolean).join(' · ')).join('\n')||'暂无成员。';
    return help.join('\n');
  }
  function alternate(text) {
    const [cmd,op,id,extra]=text.trim().split(/\s+/);
    if ((!op || op==='list'&&!id) && !['/授权小号','/取消小号'].includes(cmd)) {
      const accounts=[...targets].filter(key=>key.startsWith('private:') && load(key).alternate);
      return accounts.length?'已识别的主人其他账号 '+accounts.map(key=>key.slice(8)).join('、'):'未标记其他账号。';
    }
    const direct=['/授权小号','/取消小号'].includes(cmd);
    const remove=cmd==='/取消小号' || !direct&&['del','rm','remove','删除','移除','取消'].includes(op);
    const target='private:'+(direct?op:id);
    if (extra || (direct&&id) || !targets.has(target) || !/^private:[1-9]\d{4,15}$/.test(target) ||
        !direct&&!remove&&!['add','添加','授权'].includes(op)) return '仅可标记已授权的私聊账号。'+alternateHelp;
    const data=load(target);
    if (remove) delete data.alternate;
    else data.alternate=true;
    save(target,data);
    return (remove?'已取消标记 ':'已标记主人其他账号 ')+target.slice(8)+'。本操作不更改允许名单、管理权限或记忆范围。';
  }
  ctx.registerOwnerCommand({name:'social:alternate',match:(s,c)=>c.kind==='private'&&c.isOwner&&
    /^\/(?:alt|小号|主人小号|授权小号|取消小号)(?:\s|$)/u.test(s),handler:async c=>{
      await c.sendOwner(alternate(c.text));return {handled:true};
    }});
  ctx.registerOwnerCommand({name:'social:manage',match:(s,c)=>c.kind==='private' && c.isOwner && /^\/social(?:\s|$)/.test(s),
    timeoutMs:190000,handler:async c=>{await c.sendOwner(await execute(c.text));return {handled:true};}});
  ctx.registerHelpSection({title:'会话与关系',lines:help});
  ctx.registerStatusHook('social',()=>({rooms:targets.size,mode:cfg.mode,affinity:cfg.affinity}));
  return {list,background:opening.view,digest:key=>conversationDigest(load(key)),history:key=>load(key).messages.map(({sender,text,timestamp,isSelf,messageId,seq},i)=>({sender,text,timestamp,isSelf,messageId,seq:seq??i+1}))};
}
