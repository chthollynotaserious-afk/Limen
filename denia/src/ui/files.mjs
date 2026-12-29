// Workspace paths are virtual. No browser-side resource is opened as HTML,
// including user-supplied documents and archive entries.
export async function filesPage(ui,{video,signal}) {
  const {h,stack,row,grid,muted,chip,card,title,details,list,item,field,fmt,notice,button,small,
    input,select,confirmChange,view,change,call,show,fileData,commandBox}=ui;
  const read=params=>view('files',params);
  const [caps,all,history]=await Promise.all([read({action:'capabilities'}),read(),read({action:'history'})]);
  const ordered=all.slice().reverse();
  const kb=n=>Math.max(1,Math.ceil(n/1024))+' KB';
  const contents=stack(),picker=h('div','scroll');
  const fresh=input('新文件路径','notes/'),body=input('新建正文','',true);
  const incoming=input('本机文件');incoming.type='file';
  const query=input('查找文件内容');
  let serial=0;
  const write=async (message,payload)=>{
    signal.throwIfAborted();
    if (!await confirmChange(message)) return;
    signal.throwIfAborted();
    await change('files',payload);
    await show();notice('工作区已更新。');
  };
  function createForm() {
    contents.replaceChildren(title('新建文本'),field('路径',fresh),field('正文',body),
      muted('写入 notes 或 outbox。支持 UTF-8 文本、Markdown、JSON、CSV、TSV 与 YAML，最大 256 KB。'),
      row(button('创建文件',()=>write('创建「'+fresh.value+'」？',{action:'create',path:fresh.value,content:body.value}),'primary')));
  }
  async function bytes(ref) {
    const data=await view('download',ref);
    const bytes=Uint8Array.from(atob(data.bytes),c=>c.charCodeAt(0));
    const digest=await crypto.subtle.digest('SHA-256',bytes);
    const hash=Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
    if (hash!==ref.sha) throw Error('UPDATE_REJECTED');
    signal.throwIfAborted();
    return bytes;
  }
  async function download(ref) {
    const file=new Blob([await bytes(ref)],{type:'application/octet-stream'});
    const link=h('a','');
    link.download=ref.path.split('/').at(-1);
    const url=URL.createObjectURL(file);
    link.href=url;link.click();setTimeout(()=>URL.revokeObjectURL(url),30000);
  }
  const paging=(num,total,go)=>row(num>1?small('上一节',()=>go(num-1)):null,chip(num+' / '+total,false),
    num<total?small('下一节',()=>go(num+1)):null);
  function videoViewer(ref) {
    const modes=[['probe','视频信息'],['sheet','关键帧拼图'],['read','单帧'],['grid','均匀取帧'],['plan','镜头计划'],
      ['audio_probe','声音检测'],['asr','分段转写']];
    const pick=select(modes,'probe','分析方式'),time=input('帧时间（秒）','0');
    Object.assign(time,{type:'number',min:'0',step:'0.1',hidden:true});
    pick.onchange=()=>{time.hidden=pick.value!=='read';};
    const result=stack();
    const run=small('开始分析',async()=>{
      result.replaceChildren(muted('正在分析本机文件…'));
      const mode=pick.value;
      try {
        const {bytes,...info}=await call('/manage/video',{...ref,mode,...(mode==='read'?{time:Number(time.value)}:{})},signal);
        result.replaceChildren();
        if (bytes) {
          const img=h('img','thumbnail');
          img.alt='抽取的画面';img.src='data:image/jpeg;base64,'+bytes;
          result.append(img);
        }
        result.append(details('分析结果',info));result.lastChild.open=true;
      } catch(error) {result.replaceChildren(muted('分析失败，请检查格式、时长与识别插件。'));throw error;}
    });
    return stack(title('本地音视频分析'),row(pick,time,run),result);
  }
  function tableViewer(ref) {
    const result=h('div','table-wrap');
    const load=async start=>{
      const {header,rows,total}=await read({...ref,action:'csv',start,limit:30});
      const cells=(row,tag)=>h('tr','',...row.map(t=>h(tag,'',t)));
      result.replaceChildren(h('table','',h('thead','',cells(header,'th')),h('tbody','',...rows.map(r=>cells(r,'td')))),
        row(start>1?small('上页',()=>load(start-30)):null,chip('共 '+total+' 行'),
          start+30<=total?small('下页',()=>load(start+30)):null));
    };
    return stack(row(small('查看表格',()=>load(1))),result);
  }
  function archiveViewer(ref) {
    const result=stack(),entries=h('div','scroll');
    async function open(entry,part=1) {
      const info=await read({...ref,action:'archive',entry,part});
      const dest=input('提取至','notes/'+entry.split('/').at(-1));
      result.replaceChildren(title(entry),h('pre','text-view',info.text),paging(part,info.parts,n=>open(entry,n)),
        caps.create?row(dest,small('提取为笔记',()=>write('从压缩包提取完整文本至「'+dest.value+'」？',
          {...ref,action:'extract',entry,dest:dest.value}))):null);
    }
    return stack(row(small('查看压缩包',async()=>{
      const data=await read({...ref,action:'archive'});
      entries.replaceChildren(list(data.files.map(f=>item(f.path,kb(f.size),small('预览',()=>open(f.path)))),'没有可读取的条目。'));
    })),entries,result);
  }
  async function open(f,part=1) {
    const ticket=++serial;
    const {path,sha}=f,ref={path,sha};
    const info=await read({...ref,part});
    if (ticket!==serial) return;
    const primary=row(button('下载',()=>download(ref),'primary'),small('移除',()=>write('移除「'+path+'」？'+
      (caps.revisions?'旧版本最多保留 '+caps.retentionDays+' 天。':'当前没有开启版本保留，移除后无法恢复。'),
      {...ref,action:'remove'})));
    contents.replaceChildren(title(path),muted(kb(info.size)+' · '+fmt(info.at)),primary,details('SHA-256',sha));
    if (info.isText) {
      contents.append(h('pre','text-view',info.text),paging(part,info.parts,n=>open(f,n)));
      if (/\.[ct]sv$/i.test(path)) contents.append(tableViewer(ref));
      if (caps.create && !path.startsWith('inbox/') && info.size<=caps.textWriteBytes) {
        const editor=stack();
        const begin=async action=>{
          const text=action==='replace'?new TextDecoder('utf-8',{fatal:true}).decode(await bytes(ref)):'';
          const edit=input('编辑文件内容',text,true);edit.rows=10;
          const label=action==='replace'?'保存全文':'追加内容';
          editor.replaceChildren(edit,row(button(label,()=>write(label+'到「'+path+'」？',{...ref,action,content:edit.value}),'primary'),
            small('放弃',()=>editor.replaceChildren())));
        };
        primary.append(small('编辑',()=>begin('replace')),small('追加',()=>begin('append')));
        contents.append(editor);
      }
    } else if (/\.zip$/i.test(path)) contents.append(archiveViewer(ref));
    if (video && /^inbox\/.+\.(?:mp4|webm|gif|webp|m4a|wav|ogg|mp3)$/i.test(path)) contents.append(videoViewer(ref));
    if (caps.create) {
      const move=input('新的工作区路径',path);
      contents.append(field('在同一目录分区内更名或移动',move),row(small('移动',()=>write('移动「'+path+'」到「'+move.value+'」？',
        {...ref,action:'move',dest:move.value}))));
      if (!path.startsWith('outbox/') && !/\.zip$/i.test(path)) {
        const target=input('发件区路径','outbox/'+path.split('/').at(-1));
        contents.append(field('复制到发件区，保留原文件',target),row(small('复制到发件区',()=>write('复制「'+path+'」到「'+target.value+'」？此操作不会发送文件。',
          {...ref,action:'publish',dest:target.value}))));
      }
    }
  }
  function browse() {
    picker.replaceChildren(list(ordered.map(f=>item(f.path,kb(f.size),small('打开',()=>open(f)))),'还没有文件。'));
  }
  const search=small('查找',async()=>{
    if (!query.value.trim()) return browse();
    const results=await read({query:query.value.trim()});
    picker.replaceChildren(list(results.map(hit=>{
      const f=all.find(f=>f.path===hit.path);
      return item(hit.path+' · '+hit.part,hit.text,f?small('打开',()=>open(f,hit.part)):null);
    }),'没有找到匹配内容。'));
  });
  const left=card(title('工作区',chip(all.length+' 项')),row(query,search),picker,
    row(small('全部',browse),caps.create?small('新建文本',()=>{serial++;createForm();}):null),
    caps.capture?stack(field('导入收件箱',incoming),muted('每个文件最多 2 MB。文件名请勿包含空格。'),
      row(small('导入文件',async()=>{
        const file=incoming.files[0];
        if (!file || file.size>caps.fileBytes || !file.size) return notice('请选择 2 MB 以内的非空文件。',true);
        const {data}=await fileData(file,caps.fileBytes);
        await write('将「'+file.name+'」存进本机收件箱？',{action:'capture',name:file.name.normalize('NFC'),bytes:data});
      }))):null,details('容量与格式',caps));
  browse();
  if (all.length) await open(ordered[0]);
  else if (caps.create) createForm();
  else contents.append(muted('选择左侧文件查看。'));
  const versions=history.map(f=>{
    const target=input('还原路径',f.path.replace(/(\.[^.]+)$/,'_恢复$1'));
    return item(f.path,fmt(f.expires)+' 到期 · '+kb(f.size),target,small('还原副本',()=>write('恢复旧版到「'+target.value+'」？',
      {action:'restore',id:f.id,dest:target.value})));
  });
  return [h('div','split',left,card(contents)),
    ...(caps.revisions?[card(title('历史版本',chip(caps.retentionDays+' 天')),list(versions,'暂无历史版本。'))]:[]),
    commandBox('/files list','文件与取件命令')];
}
