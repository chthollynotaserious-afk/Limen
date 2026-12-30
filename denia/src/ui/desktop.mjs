const labels={read:'读取',write:'文件编辑',word:'Word 文档',apps:'指定应用',gui:'界面交互',power:'电源请求（单独申请）',
  waiting:'等待授权',running:'进行中',paused:'已暂停',countdown:'倒计时中','waiting-local':'等待本机确认',declined:'本机已拒绝',unknown:'回执未知',accepted:'本机已受理',cancelled:'已取消',expired:'已过期',done:'已结束'};
const display=x=>Object.hasOwn(labels,x)?labels[x]:x;

export async function desktopPage(ui,data,signal) {
  const {h,stack,row,grid,muted,chip,card,title,details,list,item,field,fmt,notice,button,small,input,
    select,confirmChange,view,show,active,cmd,unavailable,commandBox}=ui;
  if (!active(data,'desktop')) return [unavailable('桌面任务','desktop')];
  if (!data.health.plugins) return [unavailable('桌面任务','pluginCommands')];
  const info=await view('desktop-approval'),{task,features,files,limit}=info;
  const open=['waiting','running','paused'].includes(task?.state);
  const granted=feature=>task?.state==='running'&&task.features.includes(feature);
  const perform=async(text,question)=>{
    if (!await confirmChange(question+'\n/pc '+text)) return;
    signal.throwIfAborted();
    // A completed command changes the task grant. Ignore stale controls
    // until the refreshed grant has replaced this whole page.
    const controls=[intro,current].filter(Boolean);
    controls.forEach(panel=>{panel.inert=true;});
    try {
      const result=await cmd('/pc '+text,true);
      signal.throwIfAborted();
      await show();notice(result.reply);
    } finally {controls.forEach(panel=>{panel.inert=false;});}
  };
  const name=input('本次任务名称');
  const selected=new Set();
  const permissions=features.map(f=>{
    const box=h('input','');box.type='checkbox';
    box.onchange=()=>box.checked?selected.add(f):selected.delete(f);
    return h('label','toggle',box,display(f));
  });
  const intro=card(title('申请任务'),name,row(...permissions),
    muted('只在本机文档目录内操作。访问外部应用需另行配置，并逐步确认。'),
    row(button('申请权限',async()=>{
      if (!selected.size || !name.value.trim()) return notice('请提供任务名称并选择必要的权限。',true);
      await perform('begin '+[...selected].join(',')+' '+name.value.trim(),'建立任务并等待授权？');
    },'primary')));
  const current=task?card(title(task.title,chip(display(task.state),task.state==='running')),
    muted(task.features.map(display).join(' · ')+'　'+task.steps.length+' / '+limit+' 步'),
    open?muted('有效至 '+fmt(task.expiresAt)):null,row(
      task.state==='waiting'?button('授权本次任务',()=>perform('grant '+task.id,'授权「'+task.title+'」使用 '+task.features.map(display).join('、')+'？'),'primary'):null,
      task.state==='paused'?button('恢复任务',()=>perform('resume '+task.id,'恢复本次任务？')):null,
      task.state==='running'?button('暂停任务',()=>perform('pause','暂停并撤销未确认的步骤？')):null,
      open?small('结束任务',()=>perform('finish','结束任务并收回授权？')):null,
      open?small('取消任务',()=>perform('cancel','取消任务并收回授权？')):null),
    details('步骤与备注',task)):null;
  async function download(f) {
    const file=await view('desktop-file',{path:f.path});
    signal.throwIfAborted();
    const bytes=Uint8Array.from(atob(file.bytes),c=>c.charCodeAt(0));
    const a=h('a',''),url=URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'}));
    a.href=url;a.download=file.name;a.click();setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  const cards=[grid(stack(...(!open?[intro]:[]),...(current?[current]:[])),
    card(title('文档目录',chip(files.length)),list(files.map(f=>item(f.path,f.size+' B',
      small('下载',()=>download(f)),
      granted('word') && /\.(?:md|txt|docx)$/i.test(f.path)?small('打开文档',()=>perform('word_open '+f.path,'打开纯文本工作副本？未保存的编辑会被替换。')):null)),
    '本机尚未保存文件。')))];
  if (granted('word')) {
    const preview=h('pre','text-view');
    const refresh=async()=>{preview.textContent=(await cmd('/pc word_read')).reply;};
    const paragraph=input('输入一个段落'),dest=input('另存文件名','文稿.docx');
    const index=input('段落位置','end');index.maxLength=4;
    const style=select([['heading1','一级标题'],['heading2','二级标题'],['title','文档标题'],['normal','正文'],['quote','引文'],['code','代码']],'heading1','段落样式');
    cards.push(card(title('编辑文档',small('新建空白文档',()=>perform('word_open new','新建空白文档？未保存的编辑会被替换。'))),
      muted('从文档目录打开工作副本或新建空白文档。导入时只保留正文，保存时请使用新文件名。'),
      row(paragraph,index,small('插入段落',async()=>{
        if (paragraph.value.trim()) await perform('word_insert '+index.value+' '+paragraph.value,'插入这段文字？');
      })),
      row(style,small('设置样式',async()=>{
        if (!/^[1-9]\d{0,2}$/.test(index.value)) return notice('请在段落位置填写要修改的段落序号。',true);
        await perform('word_style '+index.value+' '+style.value,'设置段落样式？');
      }),small('预览正文',refresh)),preview,row(dest,button('另存为 DOCX',()=>perform('word_save '+dest.value,'保存为新文档？'),'primary'))));
  }
  if (granted('write')) {
    const dest=input('文本文件名','任务.md'),body=input('正文，可用反斜线 n 换行','',true);
    const write=op=>{
      const content=body.value.trim().replace(/\r?\n/g,'\\n');
      if (content) return perform(op+' '+dest.value+' '+content,op==='write'?'创建这个文本文件？':'在文末追加这些内容？');
    };
    cards.push(card(title('文本文件'),dest,body,row(small('创建文本',()=>write('write')),small('追加正文',()=>write('append')))));
  }
  if (granted('apps')||granted('gui')) {
    const actions=[];
    if (granted('apps')) actions.push(['open_app','打开应用'],['watch_app','观察应用'],['unwatch_app','停止观察'],['watch_status','观察状态'],['close_app','关闭应用']);
    if (granted('gui')) actions.push(['ui_snapshot','界面元素'],['screenshot','窗口预览']);
    const target=select(info.applications??[],null,'已配置应用');
    const latest=await view('desktop-screen');
    const img=h('img','thumbnail');img.alt='最近一次授权的应用窗口预览';
    if (latest?.bytes) img.src='data:image/png;base64,'+latest.bytes;
    cards.push(card(title('应用操作'),muted('需要本机授权的配套程序。请核对应用与每一步操作。'),target,
      row(...actions.map(([op,name])=>small(name,()=>perform(op+' '+target.value,'生成这一步的待确认操作？')))),
      info.daily && granted('apps')?small('申请启动方舟和 MAA',()=>perform('arknights_daily arknights',
        '申请启动明日方舟和 MAA，执行已选的日常任务？请先核对 MAA 预设。')):null,
      info.watch?muted('在已授权的任务中，每分钟核对被观察的应用。任务结束或暂停后停止。'):null,
      ...(task.observations??[]).map(r=>item(r.app,fmt(r.at),chip(({idle:'已停下',closed:'已关闭',running:'运行中',busy:'任务执行中',unknown:'无法核对'})[r.state]))),
      latest?.bytes?img:null));
  }
  if (granted('power')) {
    cards.push(card(title('目标电脑电源请求'),
      muted('每项任务限一次。二次确认后有 60 秒撤销期，之后须由目标电脑上的人保存工作并在本机终端确认。'),
      !task.steps.length?row(...[['shutdown','关机'],['restart','重启']].map(([op,label])=>
        small('申请'+label,()=>perform('power '+op,'预览目标电脑的'+label+'请求？')))):
        muted('当前记录 '+display(task.steps.at(-1).outcome)+'。取消任务可撤回未执行请求。')));
  }
  if (info.pending && open) {
    const {id,op,args,until}=info.pending;
    const text=[op,...args].join(' ');
    cards.unshift(card(title('待确认步骤',chip(fmt(until)+' 到期','warn')),h('pre','text-view',text),
      row(button('确认这一步',()=>perform('confirm '+id,'只执行以下步骤？\n'+text),'primary'),
        small('撤销步骤',()=>perform('discard '+id,'撤销此步骤？')))));
  }
  cards.push(commandBox('/pc status','桌面命令','应用操作和工作区导入、导出需额外确认。执行命令后可刷新查看待确认的步骤。'));
  return cards;
}
