const messages={
  mention:'只回应点名',normal:'普通',adaptive:'根据语境',silent:'静默',
  replaced:'已替换',scheduled:'已排期',reserved:'回执待核对',declined:'权限已变更',cancelled:'已取消',expired:'已错过',
  unknown:'回执不明，不会重发',accepted:'通道已受理',blocked:'超过限额',owner:'主人',
  text:'文字',burst:'分条',reply:'引用回复',poke:'戳一戳',voice:'合成语音',selfie:'相册照片',sticker:'表情',
  image:'图片文件',record:'录音文件',video:'视频文件',file:'文件',forward:'转发媒体',twitter:'已审推文媒体',
};
const caption=s=>Object.hasOwn(messages,s)?messages[s]:s;
const help={
  text:'输入一条消息',burst:'用 || 隔开 2 至 5 条消息',reply:'消息号 正文',poke:'群内填写成员号，私聊留空',
  voice:'输入需要朗读的内容',selfie:'相册编号',sticker:'表情编号',forward:'来源会话 消息号 附件序号',
  twitter:'推文号 附件序号 取用理由',
};
export async function messagesPage(ui,data,signal) {
  const {h,stack,row,grid,muted,chip,card,title,details,list,item,field,fmt,notice,button,small,input,select,
    confirmChange,view,show,commandBox,active,cmd,unavailable}=ui;
  const [rooms,box]=await Promise.all([view('rooms'),view('dispatch')]);
  const refresh=async(text,question)=>{
    if (!await confirmChange(question)) return;
    signal.throwIfAborted();
    const result=await cmd(text,true);
    await show();notice(result.reply);
  };
  const roster=stack(),feed=h('div','chat'),mode=stack();
  let current;
  async function selectRoom(room) {
    const {key}=room;
    current=key;
    const [rows,digest,background]=await Promise.all([
      view('room-history',{key}),view('room-summary',{key}),view('room-background',{key})]);
    if (key!==current) return;
    const value=select(['mention','normal','adaptive','silent'].map(k=>[k,caption(k)]),room.mode,'回应方式');
    const members=stack();
    const actions=row(small('标为已读',()=>refresh('/social read '+key+' '+(rows.at(-1)?.seq??room.seq),'将「'+key+'」已显示的消息标为已读？')),
      small('查看成员',async()=>members.replaceChildren(h('pre','text-view',(await cmd('/social members '+key)).reply))),
      small('结束话题',()=>refresh('/social close '+key,'结束当前话题并保留历史？')),
      small('清除记录',()=>refresh('/social forget '+key,'清除「'+key+'」的消息和关系记录？此操作不可撤销。')));
    const policy=stack();
    if (room.limits) {
      const {tier,large,used,limit,probability,guide,exceeded}=room.limits;
      const size=select([['auto','自动分层'],['small','小群'],['large','大群']],tier,'群分层');
      const quota=input('每日发言上限',limit),rate=input('采样百分比',probability);
      for (const [el,max] of [[quota,5000],[rate,100]]) {
        el.type='number';el.min=0;el.max=max;
      }
      const note=input('本群的回应风格',guide,true);note.maxLength=500;
      const adjust=(field,el,label)=>{
        if (!el.reportValidity()||el.value==='') return;
        return refresh('/social '+field+' '+key+' '+el.value,'将「'+key+'」的'+label+'设为 '+el.value+'？');
      };
      policy.append(row(chip(large?'大群':'小群'),chip('今日已发 '+used+' / '+(limit||'不限'))),
        muted('按伦敦日期计数。大群或达到上限后只回应真实 @。采样仅收紧已有触发条件。'),
        row(size,small('应用分层',()=>adjust('tier',size,'群分层'))),
        field('每日发言上限，0 表示不限',row(quota,small('设置上限',()=>adjust('quota',quota,'每日发言上限')))),
        field('非点名消息采样百分比',row(rate,small('设置比例',()=>adjust('rate',rate,'采样百分比')))),
        field('本群发言指引',note),row(small('保存指引',()=>{
          const body=note.value.trim().replace(/\s+/g,' ')||'clear';
          return refresh('/social guide '+key+' '+body,body==='clear'?'清除本群指引？':'将下列指引加入本群的模型输入？\n'+body);
        }),small('重置计数',()=>refresh('/social quota '+key+' reset','仅重置本群今日发言计数？'))));
    }
    const initial=input('开场背景，仅限可公开内容',background.text,true);
    initial.maxLength=background.maxChars;
    const note=input('下一次手动起草时提醒模型', '',true);
    note.maxLength=500;
    const reason=input('起草要求，可留空');reason.maxLength=240;
    const draft=stack();
    const noteStatus=chip(background.noteUntil>Date.now()?'有待用提醒':'无待用提醒');
    const line=el=>el.value.trim().replace(/\s+/g,' ');
    const backgroundPanel=h('details','',h('summary','','开场背景与手动起草'),
      stack(muted('公开背景会在本会话每个新话题首次唤醒时提供给模型。请勿填写私人信息。'),
        field('公开背景',initial),row(small('保存背景',()=>{
          const text=line(initial);
          if (text) return refresh('/social initial '+key+' set '+text,'将下列内容设为「'+key+'」的公开背景？\n'+text);
        }),small('删除背景',()=>refresh('/social initial '+key+' clear','删除「'+key+'」的公开背景？'))),
        muted('后台提醒只影响一次手动起草，五分钟后失效。草稿仅在这里展示，需要发送时请在发件箱另行确认。'),
        field('一次性提醒',note),row(small('记录提醒',()=>{
          const text=line(note);
          if (text) return refresh('/social notify '+key+' '+text,'只在「'+key+'」下一次手动起草时使用这条提醒？');
        }),noteStatus),
        field('手动起草',reason),small('生成审核草稿',async()=>{
          if (!await confirmChange('为「'+key+'」起草回复并计入唤醒次数？不会发送。')) return;
          signal.throwIfAborted();
          const result=await cmd(('/social nudge '+key+' '+line(reason)).trim(),true);
          if (current!==key||signal.aborted) return;
          draft.replaceChildren(h('pre','text-view',result.reply));
          const state=await view('room-background',{key});
          noteStatus.textContent=state.noteUntil>Date.now()?'有待用提醒':'无待用提醒';
        }),draft));
    const wake=room.wake;
    const wakeMode=select([['active','活跃'],['diving','潜水']],wake.mode,'唤醒模式');
    const seconds=input('消息合并秒数',wake.batchWindowMs/1000);
    seconds.type='number';seconds.min=0;seconds.max=30;
    const keywords=input('关键词，用逗号分隔',(wake.triggers.keywords??[]).join('，'));
    const opt=(label,enabled)=>select([['on',label+'开启'],['off',label+'关闭']],enabled?'on':'off',label);
    const at=opt('真实 @ 与引用',wake.triggers.atMention!==false);
    const alias=opt('昵称',wake.triggers.nameMention),question=opt('问句',wake.triggers.question);
    const poke=opt('戳一戳',wake.triggers.poke);
    const wakeSettings=h('details','',h('summary','','唤醒与消息合并 · '+(wake.mode==='active'?'活跃':'潜水')),
      stack(muted('潜水时仅按触发条件回应。群限制、通道权限与静默模式优先。'),
        row(wakeMode,at,alias,question,poke),field('唤醒关键词',keywords),field('合并同一成员连续消息的秒数，0 表示关闭',seconds),
        small('保存唤醒设置',()=>{
          if (!seconds.reportValidity()||!seconds.value) return;
          const config={mode:wakeMode.value,batchWindowMs:1000*Number(seconds.value),
            triggers:{atMention:at.value==='on',nameMention:alias.value==='on',question:question.value==='on',poke:poke.value==='on',
              anyMessage:wakeMode.value==='active',keywords:keywords.value.split(/[,，]/u).map(k=>k.trim()).filter(Boolean)}};
          return refresh('/social wake '+key+' '+JSON.stringify(config),'更新「'+key+'」的唤醒条件并取消等待合并的消息？');
        }),details('完整触发条件',wake)));
    const cap=room.wakeLimits;
    const perMinute=input('每分钟唤醒次数',cap.minute),perHour=input('每小时唤醒次数',cap.hour);
    const ttl=input('生效分钟数',60);
    for (const [el,min,max] of [[perMinute,0,60],[perHour,0,3600],[ttl,1,10080]]) {
      el.type='number';el.min=min;el.max=max;el.required=true;
    }
    const adjustWake=kind=>{
      const selected=kind==='temporary'?[perMinute,perHour,ttl]:kind==='exempt'?[ttl]:[];
      if (selected.some(el=>!el.reportValidity())) return;
      const args=[kind,...selected.map(el=>el.value)].join(' ');
      return refresh('/social limits '+key+' '+args,kind==='inherit'?'恢复该会话的默认唤醒限额？':
        '将「'+key+'」的唤醒限额'+(kind==='exempt'?'临时解除':'改为每分钟 '+perMinute.value+' 次、每小时 '+perHour.value+' 次')+
        '，持续 '+ttl.value+' 分钟？不会重置已有计数。');
    };
    const ratePanel=h('details','',h('summary','','唤醒限额 · '+(cap.blocked?'已达上限':({temporary:'临时设置',exempt:'已豁免',inherit:'使用默认值'})[cap.mode])),
      stack(row(chip('过去一分钟 '+cap.minuteUsed+' / '+(cap.minute||'不限')),chip('过去一小时 '+cap.hourUsed+' / '+(cap.hour||'不限'))),
        muted('0 表示不限。限制模型唤醒次数，独立于群内发言上限。'+(cap.until?' 临时设置到 '+fmt(cap.until)+'。':'')+
          (cap.blocked?' 下次检查 '+fmt(cap.recheckAt)+'。':'')),
        row(field('每分钟次数',perMinute),field('每小时次数',perHour),field('持续分钟数',ttl)),
        row(small('临时调整',()=>adjustWake('temporary')),small('临时解除',()=>adjustWake('exempt')),small('恢复默认限额',()=>adjustWake('inherit')))));
    mode.replaceChildren(title(key,chip(room.members+' 位成员')),row(value,small('更改回应方式',()=>
      refresh('/social mode '+key+' '+value.value,'将「'+key+'」的回应方式设为「'+caption(value.value)+'」？'))),
      actions,members,backgroundPanel,wakeSettings,ratePanel,policy,
      row(small('整理未回复消息',()=>refresh('/social flush '+key,'将本会话的未回复消息整理为参考摘录？不会发送消息。')),
        muted(digest.pending+' 条待整理')),
      digest.count?details('已整理 '+digest.count+' 条 · '+digest.members+' 位成员',
        digest.excerpts.map(e=>e.speaker+'（'+e.count+'） '+e.excerpt).join('\n')):muted('暂无会话摘录'),
      details('最近的响应判断',room.last??'暂无记录'));
    feed.replaceChildren(...rows.map(r=>h('div','bubble'+(r.isSelf?' mine':''),
      h('small','',(r.isSelf?'Denia':r.sender)+' · '+fmt(r.timestamp)+(r.messageId?' · #'+r.messageId:'')),h('p','',r.text))));
    if (!rows.length) feed.append(muted('本机没有保留此会话的消息。'));
    feed.scrollTop=feed.scrollHeight;
  }
  if (rooms.length) {
    const order=rooms.slice().sort((a,b)=>b.unread-a.unread);
    roster.append(...order.map(r=>button(r.key+' · '+(r.unread?r.unread+' 未读':caption(r.mode)),()=>selectRoom(r))));
    await selectRoom(order[0]);
  }
  const cards=[];
  if (rooms.length || box || active(data,'room-outreach') || data.models?.onebotConfigured || data.activity?.paused) {
    const paused=data.activity.paused;
    const caption=paused?'恢复社交回复':'暂停社交回复';
    cards.push(card(title('社交回复与主动问候',chip(paused?'已暂停':'运行中',!paused)),
      muted('暂停会停止自动回复、唤醒和主动问候。主人私聊、手动投递和已确认的发件箱排期保留。'),
      row(button(caption,async()=>{
        if (!await confirmChange(caption+'？'+(paused?'暂停期间的消息不会补发。':'已经提交给通道的消息无法撤回。'))) return;
        signal.throwIfAborted();
        await ui.call('/api/socialV2/activity',{confirm:true,paused:!paused},signal);
        await show();notice(paused?'已恢复社交回复。':'已暂停社交回复。');
      }))));
  }
  if (rooms.length) cards.push(h('div','split',card(title('会话',chip(rooms.length)),roster),card(mode,feed)));
  else if (active(data,'social')) cards.push(card(title('会话'),muted('未配置可观察的私聊或群组。')));
  if (box) {
    const target=select(box.targets.map(k=>[k,caption(k)]),box.targets[0],'投递目标');
    const kind=select(box.kinds.map(k=>[k,caption(k)]),box.kinds[0],'消息类型');
    const value=input('消息内容或素材编号');
    const due=input('投递时间');due.type='datetime-local';
    const repeats=select([['once','单次'],['daily','每天'],['weekly','每周']],'once','投递频率');
    const weekday=select(Array.from('一二三四五六日',(s,i)=>[String(i+1),'周'+s]),'1','星期');
    const time=input('重复投递时刻','09:00');time.type='time';
    const once=field('单次投递时间，留空表示确认后立即投递',due);
    const cycle=field('重复投递时间 · '+box.timeZone,row(weekday,time));
    const drawSchedule=()=>{
      const selected=repeats.value;
      once.hidden=selected!=='once';cycle.hidden=selected==='once';weekday.hidden=selected!=='weekly';
    };
    repeats.onchange=drawSchedule;drawSchedule();
    const timing=()=>{
      if (!box.scheduled) return '';
      if (repeats.value==='once') return due.value?'at '+new Date(due.value).toISOString()+' ':'';
      if (!time.value) return null;
      return repeats.value+' '+(repeats.value==='weekly'?weekday.value+' ':'')+time.value+' ';
    };
    const result=h('pre','');
    const hint=muted('');
    const choose=()=>{hint.textContent=help[kind.value]??'填写工作区的 outbox/文件名';};
    kind.onchange=choose;choose();
    const prepare=async()=>{
      if (!kind.value || !target.value) return notice('本机未授权这类投递。',true);
      const when=timing();
      if (when===null || (repeats.value!=='once'&&kind.value!=='text')) return notice('重复投递需要选择文字和具体时刻。',true);
      const text='/outbox '+when+kind.value+' '+target.value+' '+value.value.trim();
      if (!await confirmChange('准备以下内容？可能需要读取素材或合成语音。本步不会发送。\n'+text)) return;
      signal.throwIfAborted();
      const reply=(await cmd(text,true)).reply;
      result.textContent=reply;
      if (box.delivery && /\n五分钟内确认 \/outbox confirm [a-f0-9]{12}$/.test(reply)) {
        await show();notice('草稿已就绪，请核对内容。');
      }
    };
    cards.push(grid(card(title('准备投递',chip(box.delivery?'逐次确认':'仅预览',box.delivery)),row(target,kind),hint,value,
      box.scheduled?stack(field('投递频率',repeats),once,cycle):null,row(button('预览消息',prepare,'primary')),result),
      card(title('等待确认',chip(box.pending.length)),
        list(box.pending.map(r=>stack(h('pre','text-view',r.preview),muted(fmt(r.expires)+' 失效'),
          row(button(r.due?'确认排期':'确认投递',()=>refresh('/outbox confirm '+r.id,
            '请最后核对目标和内容。确认后将'+(r.due?'按计划发送':'立即发送')+'。\n'+r.preview),'primary'),
          small('撤销草稿',()=>refresh('/outbox cancel '+r.id,'撤销这份未投递的草稿？'))))),'当前没有待确认的草稿。'))));
    const info=stack();
    const edit=async r=>{
      const when=timing();
      if (!when) return notice('请先在准备投递中选择新的时间。填写消息内容还可以替换原正文。',true);
      const text='/outbox edit '+r.id+' '+when+value.value.trim();
      if (!await confirmChange('准备替换排期 '+r.id+'？目标保持为 '+r.key+'，正文留空会沿用原文。新草稿需要再次确认。')) return;
      const reply=(await cmd(text.trim(),true)).reply;
      if (reply.includes('/outbox confirm ')) {await show();notice('请再次核对替换草稿。');}
      else info.replaceChildren(h('pre','text-view',reply));
    };
    const records=box.records.map(r=>item(caption(r.key)+' · '+caption(r.kind),fmt(r.due??r.at)+' · '+r.id+
      (r.repeat?' · '+(r.repeat.type==='daily'?'每天':'每周'+'一二三四五六日'[r.repeat.weekday-1])+' '+r.repeat.time+' '+r.repeat.timeZone:''),
      chip(caption(r.state),r.state==='accepted'||(['unknown','reserved'].includes(r.state)?'warn':false)),
      small('核对回执',async()=>info.replaceChildren(h('pre','text-view',(await cmd('/outbox verify '+r.id)).reply))),
      r.state==='scheduled'&&r.kind==='text'?small('按上方时间修改',()=>edit(r)):null,
      r.state==='scheduled'?small('取消排期',()=>refresh('/outbox cancel '+r.id,'取消「'+r.id+'」的定时发送？')):null));
    cards.push(card(title('排期与回执'),muted('通道受理后仍需接收方确认是否收到。回执不明时请人工核对。'),info,
      list(records,'没有投递记录。')));
  }
  if (rooms.length||box) {
    const keys=[...new Set(['owner',...rooms.map(r=>r.key),...(box?.targets??[])])];
    const recipient=select(keys.map(k=>[k,caption(k)]),'owner','核验收件人');
    const body=input('需要核对的原话'),match=select([['exact','原文匹配'],['contains','包含片段']],'exact','核对方式');
    const result=stack();
    const labels={sent:'通道已受理',unknown:'投递结果未确认',queued:'仍在排期',not_found:'没有匹配记录',out_of_coverage:'现有记录不足以判断'};
    cards.push(card(title('发送核验'),muted('仅核对该会话。默认按原文匹配，忽略空白和大小写。没有保留正文的回执无法按片段检索。'),
      row(recipient,match),body,row(small('核对原话',async()=>{
        if (!body.value.trim()) return;
        const response=await view('verify-sent',{target:recipient.value,text:body.value,exact:match.value==='exact',delivery:true});
        const {status,receipts,scheduled,warning}=response;
        result.replaceChildren(row(chip(labels[status],status==='sent'||'warn')),muted(warning),
          ...receipts.map(r=>item(caption(r.state),[fmt(r.at),r.origin,r.external].filter(Boolean).join(' · '))),
          ...scheduled.map(r=>item(r.id,fmt(r.due))));
      })),result));
  }
  const outreach=await view('autonomous');
  if (outreach?.morning) {
    const m=outreach.morning;
    const prepare=async action=>{
      const {reply}=await cmd('/room morning '+action,true);
      const code=reply.match(/\n两分钟内确认 \/room morning approve ([a-f0-9]{16})$/);
      if (!code) return notice(reply);
      const question=action==='test'?'试发以下问候？':'批准每日自动生成并发送问候？';
      await refresh('/room morning approve '+code[1],question+'\n'+reply.slice(0,code.index));
    };
    const state=r=>r.day+' · '+(r.outcome==='confirmed'?'已受理':'回执未确认');
    cards.push(card(title('每日早安',chip(m.scheduled?'已授权':'未启用',m.scheduled)),
      h('strong','',[m.name,m.target].filter(Boolean).join(' · ')),
      muted(m.time+' · '+m.timeZone+' · 最多延后 '+m.catchUpMinutes+' 分钟，最迟于中午停止。'),
      muted('每次核对好友关系。名单、时间和称呼在本机文件中设置。'),
      m.last?muted('每日问候 '+state(m.last)):null,m.test?muted('上次试发 '+state(m.test)):null,
      row(button('试发预览',()=>prepare('test')),m.scheduled?
        button('关闭每日早安',()=>refresh('/room morning off','撤销每日早安授权？')):
        m.permitted?button('启用每日早安',()=>prepare('on')):null)));
  }
  if (outreach) {
    const {enabled,paused,permitted,allowed,targets,effectiveTargets,timeZone,startHour,endHour,idleMinutes,dailyLimit}=outreach;
    const toggle=(op,label)=>small(label,()=>refresh('/room auto '+op,label+'？本次运行有效。'));
    cards.push(card(title('自主问候',chip(!permitted?'未授权':!enabled?'已关闭':paused?'已暂停':'已启用',enabled&&!paused)),
      muted(timeZone+' · '+startHour+' 时至 '+endHour+' 时 · 空闲至少 '+idleMinutes+' 分钟 · 每天最多 '+dailyLimit+' 个会话'),
      muted('只向有近期互动且通过当前权限检查的目标问候。重启或遗忘后清空授权选择。'),
      permitted?row(enabled?toggle('disable','关闭自主问候'):toggle('enable','开启自主问候'),
        paused?toggle('resume','恢复问候'):toggle('pause','暂停问候'),toggle('setTargets none','移除全部目标')):null,
      list(allowed.map(key=>item(key,effectiveTargets.includes(key)?'可参与问候':targets.includes(key)?'已选，等待条件满足':'未选择',
        permitted&&(targets.includes(key)?toggle(key+' off','移除 '+key):toggle(key+' on','允许 '+key)))),
        '没有预先授权的会话。')));
  }
  if (!cards.length) cards.push(unavailable('消息与投递','social、room-outreach 或 outbox'));
  if (active(data,'qq')) cards.push(commandBox('/qq status','联系人与群组管理'));
  if (active(data,'qzone')) cards.push(commandBox('/qzone status','空间动态'));
  return cards;
}

export async function reviewsPage(ui,data,signal) {
  const {h,stack,row,grid,muted,chip,card,title,details,list,item,fmt,notice,button,small,input,select,
    confirmChange,view,show,commandBox,active,cmd,link}=ui;
  const [reviews,audit,agent,metrics]=await Promise.all([view('reviews'),view('audit',{limit:200}),view('agent'),view('metrics')]);
  const pending=stack(),answer=h('pre','text-view');
  answer.hidden=true;
  const decide=async(r,action)=>{
    if (!await confirmChange((action==='approve'?'批准并执行这一步？':'拒绝这条提案？')+'\n'+r.name+'\n'+r.text)) return;
    signal.throwIfAborted();
    const result=await cmd('/review '+action+' '+r.id,true);
    answer.hidden=false;answer.textContent=result.reply;
    render(await view('reviews'));
  };
  function render(entries) {
    pending.replaceChildren(title('待审核操作',chip(entries.length)),muted('批准只执行所列的一步。涉及发送时，仍需在对应模块确认最终内容。'),
      list(entries.map(r=>h('div','stack tight item',title(r.name,chip(fmt(r.expires)+' 失效','warn')),
        h('pre','text-view',r.text),row(button('批准这一步',()=>decide(r,'approve'),'primary'),small('拒绝',()=>decide(r,'reject'))))),
      '当前没有待审核的提案。'),answer,row(link('消息与投递','messages')));
  }
  render(reviews);
  const cards=[card(pending)];
  if (active(data,'agent') && metrics.hooks.agent) {
    const {used,limit,tools}=metrics.hooks.agent;
    const wish=input('委托本地模型的任务');
    const result=h('pre','');
    const ask=async()=>{
      if (!wish.value.trim()) return;
      if (!await confirmChange('将请求交给本地模型？可能读取已授权的资料，变更需要单独审核。\n'+wish.value)) return;
      signal.throwIfAborted();
      result.textContent=(await cmd('/agent ask '+wish.value.trim(),true)).reply;
      render(await view('reviews'));
    };
    cards.push(grid(card(title('本地助手',chip('今日已用 '+used+' / '+limit)),wish,row(button('提交请求',ask)),result,
        details('已授权工具',tools.join('\n'))),
      card(title('助手最近调用'),list(agent.slice(-10).reverse().map(r=>item(r.tool,fmt(r.at),chip(r.outcome))),
        '还没有调用记录。'),small('清除助手记录',async()=>{
          if (!await confirmChange('清除助手调用记录？今日计数和审计日志将保留。')) return;
          const reply=await cmd('/agent clear',true);await show();notice(reply.reply);
        }))));
  }
  if (active(data,'worker')) {
    const {paused,jobs}=await view('worker');
    cards.push(card(title('工作授权',chip(paused?'已暂停':'允许申请',!paused)),
      muted('停止后撤销未用授权，正在运行的任务会收到取消请求。外部执行情况须另行核对。'),
      row(small(paused?'恢复任务申请':'停止全部工作任务',async()=>{
        if (!await confirmChange(paused?'允许重新申请？不会恢复已撤销的授权。':'停止全部工作任务并撤销未用授权？')) return;
        signal.throwIfAborted();
        const result=await cmd(paused?'/worker resume':'/worker stop',true);
        await show();notice(result.reply);
      })),list(jobs.slice(0,10).map(j=>item(j.taskId,j.executor,chip(j.state))),'暂无工作任务。')),
      commandBox('/worker status','本地工作任务'));
  }
  const journal=stack();
  const filter=select([['all','全部来源'],...Array.from(new Set(audit.map(r=>r.source)))],'all','筛选操作来源');
  const redraw=()=>journal.replaceChildren(list(audit.filter(r=>filter.value==='all'||r.source===filter.value).map(r=>
    item(r.operation,fmt(r.at)+' · '+r.source+' · '+r.elapsed+' ms',chip(r.outcome,r.outcome==='returned'||r.outcome==='proposal'))),
    '没有可显示的审计条目。'));
  filter.onchange=redraw;redraw();
  cards.push(card(title('操作记录',filter),muted('只保存来源、操作类型、结果和时长。返回结果不代表外部服务已完成操作。'),
    h('div','scroll',journal),row(small('清除工具调用记录',async()=>{
      if (!await confirmChange('移除 MCP 与助手的工具调用审计条目？其他命令的记录将保留。')) return;
      await ui.change('clear-tools',{});await show();notice('记录已更新。');
    }))));
  return cards;
}
