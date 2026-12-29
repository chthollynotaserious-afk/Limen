import {throughSeq,roomWake} from '../../io/room-wake.mjs';
import {setTimeout as delay} from 'node:timers/promises';

export function contextTools(t) {
  const {add,owner,reads,command,proposal,text,word,key,room,number,choice,has,allows,group,id}=t;
  if (allows('activity')||allows('messages')) add('qq_get_update_awareness','查询独立版本、本机启用的能力、最近变更和回退。',{
    query:text(80),status:choice('all','verified','testing'),limit:number(1,60),includeSummary:{type:'boolean'},
  },[],a=>owner.view('updates',a));
  if (!allows('messages')) return;
  const history=(target='owner')=>target==='owner'?owner.view('timeline',{limit:128}).flatMap(r=>[
    {seq:r.seq*2,isSelf:false,sender:'主人',surface:r.surface,text:r.question},
    {seq:r.seq*2+1,isSelf:true,sender:'Denia',surface:r.surface,text:r.answer},
  ]):owner.view('room-history',{key:target});
  const read=({key='owner',limit=12,offset=0,afterSeq=0})=>{
    const all=history(key).filter(r=>!afterSeq||r.seq>afterSeq);
    const end=Math.max(0,all.length-offset);
    return all.slice(Math.max(0,end-limit),end);
  };
  const paging={key,limit:number(1,50),offset:number(0,250),afterSeq:number(0,2147483647)};
  if (has('qq')) add('onebot_status','查看 QQ 适配器与连接状态。',{},[],(_,s)=>command('/qq status',s));
  add('qq_status','读取当前独立客户端状态，不返回凭据。',{},[],()=>owner.view('health'));
  add('qq_owner_version','查看独立版版本。',{},[],reads['/api/socialV2/owner/version']);
  add('qq_owner_sessions','读取主人会话列表。',{},[],()=>owner.view('sessions'));
  add('qq_get_recent_messages','查看指定会话的近期文本。',paging,[],read);
  add('qq_get_my_recent_messages','查看 Denia 已确认的近期回复。',{key,limit:paging.limit},[],
    a=>history(a.key).filter(r=>r.isSelf).slice(-(a.limit??12)));
  add('qq_get_context_snapshot','读取单个会话快照，群聊只返回群内记录。',paging,[],a=>({
    room:a.key&&a.key!=='owner'?owner.view('rooms').find(r=>r.key===a.key):owner.view('sessions').active,recent:read(a),
  }));
  const parts=['role','wake','memory','stickers','slang','closure','voices'];
  add('qq_get_prompt','按授权分段查看角色和唤醒配置。访客会话只提供公开角色和对应会话内容。',{
    key,mode:choice('tone','full'),sections:{type:'array',minItems:1,maxItems:parts.length,items:choice(...parts)},
  },[],async({key='owner',mode=key.startsWith('group:')?'tone':'full',sections=parts.slice(0,3)},signal)=>{
    const home=key==='owner';
    const current=home?null:owner.view('rooms').find(r=>r.key===key);
    if (!home&&!current) return {available:false};
    const selected=new Set(sections),snapshot={key,mode,sections:{},unavailable:[]};
    const out=snapshot.sections;
    if (selected.has('role')) {
      if (home) {
        const {active,mode:replyMode,prompt}=owner.view('role');
        out.role={active,replyMode,...(allows('memory')&&mode==='full'?{prompt}:{})};
      } else {
        const {prompt}=owner.view('public-role');
        out.role={prompt:mode==='tone'?prompt.slice(0,600):prompt,replyMode:current.mode,guide:current.limits?.guide,
          initial:owner.view('room-background',{key}).text||undefined};
      }
    }
    if (selected.has('wake')) out.wake=home?{mode:'active'}:current.wake;
    if (selected.has('memory')) {
      if (!home) out.memory={roomOnly:true,recent:read({key,limit:6}).map(r=>({sender:r.sender,text:r.text.slice(0,200)}))};
      else if (allows('memory')) {
        const {notes,recall,cards}=owner.view('memory');
        out.memory={recall,cards,notes:mode==='full'?notes.slice(-12):notes.length};
      }
    }
    if (selected.has('closure')) out.closure=home?{session:owner.view('sessions').active}:
      {unread:current.unread,readThrough:current.readThrough,throughSeq:current.seq,decision:current.last};
    if (home&&selected.has('slang')&&allows('memory')&&has('personality'))
      out.slang=owner.view('slang').entries.filter(r=>['active','approved'].includes(r.status)).slice(0,20)
        .map(({word,meaning})=>({word,meaning}));
    if (home&&selected.has('stickers')&&allows('media')&&has('stickers'))
      out.stickers=owner.view('stickers').filter(r=>!r.hidden&&!r.disabled).slice(0,24);
    if (home&&selected.has('voices')&&allows('media')&&has('voice')) out.voices=await command('/tts list',signal);
    snapshot.unavailable=[...selected].filter(k=>!Object.hasOwn(out,k));
    return snapshot;
  });
  add('qq_wait_for_messages','短时等候指定会话有新消息，可取消。',{key,timeoutMs:number(1,30000),minNewMessages:number(1,20)},[],
    async({key,timeoutMs=4000,minNewMessages=1},signal)=>{
      const latest=history(key).at(-1)?.seq??0,end=Date.now()+timeoutMs;
      while (Date.now()<end) {
        await delay(Math.min(250,end-Date.now()),undefined,{signal});
        const rows=read({key,afterSeq:latest,limit:30}).filter(r=>!r.isSelf);
        if (rows.length>=minNewMessages) return rows;
      }
      return [];
    });
  const search=(a,verify=false)=>{
    const term=a.text??a.keyword;
    return history(a.key??a.target).filter(r=>(!a.direction||(a.direction==='sent')===r.isSelf)&&
      (a.exact?r.text===term:r.text.includes(term))).slice(-(a.limit??10)).map(r=>verify?{seq:r.seq,isSelf:r.isSelf}:r);
  };
  for (const prefix of ['qq_history_search','qq_owner_history_search']) {
    const target=prefix.startsWith('qq_owner')?{target:key}:{key};
    add(prefix,'搜索会话窗口中的精确文本。',{...target,keyword:text(120),direction:choice('sent','received'),limit:paging.limit},['keyword'],search);
  }
  add('qq_history_verify','按原文核对会话窗口中是否有记录。',{key,text:text(500),exact:{type:'boolean'}},['text'],a=>search(a,true));
  add('qq_owner_verify_sent','按会话、时间和原文核对真实通道回执。查不到时不推断对方未收到。',{
    target:{...text(76),pattern:'^(?:owner|[1-9][0-9]{4,15}|(?:group|private):[a-zA-Z0-9_-]{1,64})$'},
    kind:choice('private','group'),text:text(2000),exact:{type:'boolean'},since:text(35),until:text(35),
  },['text'],a=>owner.view('verify-sent',{...a,delivery:allows('delivery')}));
  if (has('social')) {
    add('qq_social_state','查看已授权的会话和未读数量。',{key:room},[],a=>owner.view('rooms').filter(r=>!a.key||r.key===a.key));
    add('qq_get_unread_messages','读取尚未标为已读的来信。',{key:room,limit:paging.limit,afterSeq:paging.afterSeq},['key'],a=>{
      const unseen=owner.view('rooms').find(r=>r.key===a.key)?.unread??0;
      if (!unseen) return [];
      return history(a.key).filter(r=>!r.isSelf).slice(-unseen).filter(r=>r.seq>(a.afterSeq??0)).slice(-(a.limit??10));
    });
    add('qq_get_active_members','按会话读取近期活跃成员代号。',{key:room,limit:paging.limit},['key'],
      a=>[...new Set(history(a.key).filter(r=>!r.isSelf).reverse().map(r=>r.sender))].slice(0,a.limit??20));
    add('qq_get_group_history','读取已授权的群内会话记录。',{groupId:group,limit:paging.limit},['groupId'],a=>read({key:'group:'+a.groupId,limit:a.limit}));
    add('qq_owner_group_view','查看群设置和最近记录。',{groupId:group},['groupId'],a=>({
      group:owner.view('rooms').find(r=>r.key==='group:'+a.groupId),messages:read({key:'group:'+a.groupId}),
    }));
    proposal('qq_mark_read','按已查看的会话序号确认已读。',{key:room,throughSeq},['key'],
      a=>'/social read '+a.key+(a.throughSeq===undefined?'':' '+a.throughSeq));
    proposal('qq_set_wake_config','调整某个授权会话的潜水、唤醒触发条件和消息合并时间。',{
      key:room,config:roomWake,throughSeq,
    },['key','config'],a=>'/social wake '+a.key+' '+JSON.stringify({config:a.config,throughSeq:a.throughSeq}));
    proposal('qq_close_conversation','结束当前话题并清除未读计数。',{key:room},['key'],a=>'/social close '+a.key);
    proposal('qq_owner_set_group_speech_policy','设置发言模式、群指引、分层、每日额度或采样百分比，每次一项。',{
      target:room,mode:choice('silent','normal','mention','mention_only','adaptive','guided','quota','rate','tier'),
      instruction:text(500),dailyLimit:number(0,5000),probabilityPct:number(0,100),tier:choice('auto','large','small'),
    },['target','mode'],a=>{
      const extra=({guided:'instruction',quota:'dailyLimit',rate:'probabilityPct',tier:'tier'})[a.mode];
      if (Object.keys(a).some(k=>!['target','mode',extra].includes(k))||
          (extra && (!a.target.startsWith('group:')||a[extra]===undefined))) throw Error('INVALID_GROUP_SETTING');
      if (extra) return '/social '+(a.mode==='guided'?'guide':a.mode)+' '+a.target+' '+a[extra];
      return '/social mode '+a.target+' '+(a.mode==='mention_only'?'mention':a.mode);
    });
  }
  if (has('qq')) {
    add('qq_list_groups','查询当前账号可见的群。',{},[],(_,s)=>command('/qq contacts group',s));
    add('qq_get_group_members','仅列出群成员规则允许的成员。',{groupId:group},['groupId'],(a,s)=>command('/qq members group:'+a.groupId,s));
    for (const [name,op] of [['qq_get_forward_msg','forward'],['qq_get_message_detail','detail']])
      add(name,'读取已校验归属的消息。',{key:room,messageId:id},['key','messageId'],(a,s)=>command('/qq '+op+' '+a.key+' '+a.messageId,s));
    if (allows('media')) add('qq_get_message_images','读取已授权会话内的消息图片。',{key:room,messageId:id},['key','messageId'],
      async(a,s)=>t.images(await owner.messageImages(a.key,a.messageId,s)));
  }
}
