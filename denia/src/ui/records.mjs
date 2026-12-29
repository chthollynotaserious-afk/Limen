export async function accounting(ui) {
  const {h,row,grid,muted,chip,card,title,list,item,field,fmt,notice,small,input,
    confirmChange,view,change,show,display}=ui;
  const [months,recent]=await Promise.all([view('usage',{kind:'series',limit:30}),view('usage',{kind:'recent',limit:80})]);
  const peak=Math.max(1,...months.map(d=>d.tokens));
  const detail=h('div','scroll');
  const day=input('选择 UTC 日期');day.type='date';
  const outcome={success:'成功',failure:'失败',pending:'进行中',interrupted:'中断'};
  function rows(entries) {
    detail.replaceChildren(list(entries.map(r=>item(display(r.purpose)+' · '+r.provider,fmt(r.at)+' · '+r.elapsed+' ms',
      chip((r.estimated?'约 ':'')+r.tokens.toLocaleString()+' Token',false),
      chip(outcome[r.status]??r.status,r.status==='success'))),'无请求记录。'));
  }
  const load=async()=>{
    if (!day.value) return rows(recent);
    rows(await view('usage',{kind:'turns',day:day.value,limit:500}));
  };
  rows(recent);
  return grid(card(title('用量趋势',chip('UTC · Token')),
    muted('显示最近 30 个有请求的日期，包含模型未回传用量时的估算。'),
    h('div','scroll',list(months.slice().reverse().map(d=>{
      const progress=h('progress','wide');
      progress.max=peak;progress.value=d.tokens;
      progress.setAttribute('aria-label',d.day+' 用量 '+d.tokens);
      return h('div','stack tight item',h('div','between',small(d.day,()=>{day.value=d.day;return load();}),
        h('strong','',d.tokens.toLocaleString())),progress,
        muted([d.requests+' 次',d.failures+' 次失败',d.estimated+' 次估算'].join(' · ')));
    }),'暂无模型用量。'))),
    card(title('单次请求'),row(field('按日期筛选',day),small('查询',load),small('最近',()=>{day.value='';return load();})),
      detail,muted('清除展示记录不会返还预算。按日期查询最多显示 500 条。'),row(small('清除展示记录',async()=>{
        if (!await confirmChange('清除所有已结束的请求明细？每日限额和已记用量保持不变。')) return;
        await change('reset-usage',{});await show();notice('已清除请求明细。');
      }))));
}

export async function memories(ui,data,signal) {
  const {h,stack,row,grid,muted,chip,card,title,details,list,item,fmt,notice,button,small,
    input,select,confirmChange,view,show,active,cmd,execute}=ui;
  const cards=[];
  if (!data.health.plugins) return cards;
  const update=async text=>{
    if (!await confirmChange('确认执行以下操作？\n'+text)) return;
    signal.throwIfAborted();
    const result=await cmd(text,true);
    await show();notice(result.reply);
  };
  const platforms=[['web-explore','网页'],['twitter','X'],['bili','哔哩哔哩'],['qzone','QQ 空间']]
    .filter(([id])=>active(data,id));
  if (platforms.length) {
    const sources=new Map(platforms);
    const query=input('搜已保存的阅读标题或活动');
    const source=select([['all','所有平台'],...platforms],'all','平台');
    const events=stack();
    const reload=async()=>{
      const rows=await view('cross-events',{query:query.value,source:source.value==='all'?undefined:source.value});
      events.replaceChildren(list(rows.map(r=>item(r.summary,fmt(r.at),chip(sources.get(r.source)))),'暂无符合条件的记录。'));
    };
    await reload();
    cards.push(card(title('跨平台记录'),muted('仅展示已保存的阅读标题或已受理的操作。不会自动写入聊天提示词。'),
      row(source,query,small('查找记录',reload)),events));
  }
  if (active(data,'bili')) {
    const output=h('pre','text-view'),phrase=input('用关键词预览 B 站记忆');
    const status=await ui.call('/api/bili/status');
    const buttons=row(small('查看记忆片段',async()=>{
      const info=await ui.call('/api/bili/prompt-preview?text='+encodeURIComponent(phrase.value));
      output.textContent=info.recall||'没有匹配的记忆。';
    }));
    const actions=[['memory/refresh','刷新公开资料',status.canRefresh,'将查询已配置的公开来源。'],
      ['dynamics/poll','立即同步动态',status.dynamics.groups?.length,'首次仅建基线，之后的新动态会发到群 '+status.dynamics.groups?.join('、')],
      ['share-now','立即分享视频',status.share.enabled,'将把视频标题和链接发到群 '+status.share.groups?.join('、')]];
    for (const [path,label,enabled,warning] of actions) if (enabled) buttons.append(small(label,async()=>{
      if (!await confirmChange(label+'？'+warning)) return;
      signal.throwIfAborted();
      const value=await ui.call('/api/bili/'+path,{confirm:true});
      output.textContent=JSON.stringify(value.stats??value.result,null,2);
      if (value.result?.unknown) notice('部分回执未确认，请先核对群消息。');
    }));
    cards.push(card(title('哔哩哔哩'),details('资料与分享状态',status),phrase,buttons,output));
  }
  if (active(data,'memory-book')) {
    const book=await view('book');
    const types=[['fact','事实'],['tech','技术'],['person','人物'],['decision','决定'],['episode','经历']];
    const kind=select(types,'fact','记忆类别');
    const body=input('准备记住的内容');body.maxLength=500;
    const search=input('检索记忆书');
    const output=h('pre','text-view');
    const selected=stack();
    const inspect=async id=>{
      const value=await cmd('/book show '+id);
      let record;
      try {record=JSON.parse(value.reply);} catch {return notice(value.reply);}
      if (record.source==='archive') {
        selected.replaceChildren(muted('迁移档案为只读。'),details('原始记录',record));return;
      }
      const edit=input('修订记忆',record.text),tags=input('标签，用空格分隔',(record.tags??[]).join(' '));
      const modify=verb=>update('/book '+verb+' '+id);
      selected.replaceChildren(details('查看来源与证据',record),edit,
        row(small('保存修订',()=>update('/book edit '+id+' '+edit.value)),
          small(record.pinned?'取消置顶':'置顶',()=>modify(record.pinned?'unpin':'pin')),
          small('删除记忆',()=>modify('remove'))),
        row(tags,small('保存标签',()=>update('/book tags '+id+' '+tags.value))));
    };
    const pending=book.pending.map(r=>item(r.text,fmt(r.createdAt),
      small('确认记忆',()=>update('/book approve '+r.id)),small('驳回',()=>update('/book remove '+r.id))));
    cards.push(grid(card(title('记忆书',chip(book.total+' 条')),
      row(kind,body,button('新增记忆',()=>update('/book add '+kind.value+' '+body.value),'primary')),
      row(search,small('检索',()=>execute('/book search '+search.value,output)),
        small('技术记录',()=>execute('/book tech '+search.value,output))),
      output,details('上一次召回依据',book.last??'尚无记录。'),details('章节',book.chapters)),
      card(title('记忆候选',chip(pending.length)),list(pending,'没有待确认的记忆。'),
        h('div','scroll',list(book.entries.slice().reverse().map(r=>item(r.title,r.kind+' · '+fmt(r.createdAt),
          small('详情',()=>inspect(r.id)))),'暂无条目。')),selected)));
  }
  if (active(data,'personality')) {
    const {entries,revision,learning,research}=await view('slang');
    const word=input('词语'),meaning=input('简短释义');
    const chosen=new Set(),roster=h('div','scroll');
    const filter=select([['all','全部'],['candidate','待审核'],['confirmed','已确认'],['rejected','已驳回']],'all','词条状态');
    const names={candidate:'待审核',confirmed:'已确认',rejected:'已驳回'};
    function draw() {
      chosen.clear();
      const rows=entries.filter(r=>filter.value==='all'||r.status===filter.value).map(r=>{
        const pick=h('input','');pick.type='checkbox';pick.setAttribute('aria-label','选择 '+r.word);
        pick.onchange=()=>pick.checked?chosen.add(r.word):chosen.delete(r.word);
        return h('div','item between',h('div','meta',h('label','toggle',pick,r.word+' · '+names[r.status]),
          h('p','',r.meaning),r.evidence?h('small','','用例 · '+r.evidence):null),
          row(small('编辑',()=>{word.value=r.word;meaning.value=r.meaning;meaning.focus();}),
            r.status==='candidate'?small('确认词义',()=>update('/slang approve '+r.word)):null));
      });
      roster.replaceChildren(list(rows,'该类别下还没有词条。'));
    }
    filter.onchange=draw;draw();
    const bulk=async action=>{
      if (!chosen.size || chosen.size>50) return notice('请勾选 1 至 50 个词条。',true);
      if (action!=='delete' && entries.some(r=>chosen.has(r.word) && r.status!=='candidate'))
        return notice('批量审核只适用于待审核的词条。',true);
      await update('/slang batch-'+action+' '+[...chosen].join(' '));
    };
    cards.push(grid(card(title('词汇学习',chip(entries.length+' 条')),row(word,meaning),
      row(button('保存词义',async()=>{
        if (!word.value.trim() || !meaning.value.trim()) return;
        await update('/slang add '+word.value.trim()+' '+meaning.value.trim());
      }),learning&&research?small('研究这个词',()=>update('/slang research '+word.value.trim())):null,
      learning&&research?small('提取候选',()=>update('/slang extract')):null),
      muted('模型提取的词语保留主人用例，确认后才用于对话。')),
      card(title('审核词条',filter),roster,row(small('批量确认',()=>bulk('approve')),
        small('批量驳回',()=>bulk('reject')),small('删除选中',()=>bulk('delete')),
        entries.length?small('清空词汇和用例',()=>update('/slang clear '+revision)):null))));
  }
  const addonCards=[];
  for (const [id,name] of [['purpose','主动计划'],['affect','情绪与反馈']]) {
    if (!active(data,id)) continue;
    const state=await view(id);
    const output=h('pre','');
    const actions=id==='purpose'?[['查看计划','/purpose status'],['预览','/purpose preview'],['生成','/purpose run']]:
      [['状态','/mood status'],['最近事件','/mood events'],['历史归档','/mood archive']];
    const extra=stack();
    if (id==='affect') {
      if (state.capture) {
        const sample=input('模拟来信，仅在本次实验中保留');
        const batch=await view('capture');
        const run=async reset=>{
          if (!await confirmChange(reset?'清空这次实验？':batch.replies?'将模拟对话交给已配置的后台模型并计入用量？':'生成当前模拟对话的提示词？')) return;
          signal.throwIfAborted();
          await ui.change('capture',reset?{reset:true}:{text:sample.value,round:(batch.round??0)+1});
          await show();
        };
        extra.append(title('模拟对话'),muted('不读取主人资料，不发送消息。最多保留最近五轮上下文，停用后清空。'),
          sample,row(small(batch.replies?'模拟回复':'预览提示词',()=>run(false)),small('清空实验',()=>run(true))));
        if (batch.text) extra.append(muted('第 '+batch.round+' 轮 · '+batch.chars+' 字符'),
          h('pre','',batch.text),h('pre','',batch.reply),details('实验详情',batch));
      }
      const comment=input('简短反馈或心绪原因');
      extra.append(comment,row(small('值得保留',()=>update('/feedback good '+comment.value)),
        small('需要改进',()=>update('/feedback improve '+comment.value))));
      if (state.feelings.length) {
        const feeling=select(state.feelings,null,'心绪');
        extra.append(row(feeling,small('记录心绪',()=>update('/mood report '+feeling.value+' '+comment.value)),
          small('回滚心绪',()=>update('/mood rollback'))));
      }
      extra.append(list(state.feedback.slice(-20).reverse().map(r=>item(r.text,fmt(r.at),
        r.approved?chip('已确认'):small('确认反馈',()=>update('/feedback approve '+r.id)),
        small('删除反馈',()=>update('/feedback remove '+r.id)))),'暂无反馈。'));
    }
    addonCards.push(card(title(name),details('当前状态',state),extra,row(...actions.map(([name,command])=>
      small(name,()=>execute(command,output)))),output));
  }
  if (addonCards.length) cards.push(grid(...addonCards));
  return cards;
}
