const split=s=>s.split(/[，,、\s]+/u).filter(Boolean);
const mime=s=>s.startsWith('R0lG')?'gif':s.startsWith('/9j/')?'jpeg':s.startsWith('UklG')?'webp':'png';
export async function stickerPanel(ui,signal) {
  const {h,row,stack,grid,card,chip,title,muted,small,field,item,list,view,cmd,input,select,confirmChange,
    change,fileData,notice}=ui;
  const permissions=(await view('metrics')).hooks.stickers;
  const box=stack(),editor=stack(),counter=chip(''),filter=input('搜索情绪、标签或备注');
  const mode=select([['listed','表情库'],['stars','已收藏'],['disabled','已禁用'],['hidden','已隐藏']],'listed','表情筛选');
  const file=input('上传表情图片');file.type='file';file.accept='image/png,image/jpeg,image/gif,image/webp';
  const labels=input('表情标签，用空格分隔');
  let records=[],selected;
  const run=async(text,question)=>{
    if (!await confirmChange(question)) return;
    signal.throwIfAborted();
    const {reply}=await cmd(text,true);
    await load();notice(reply);
  };
  const draw=()=>{
    const term=filter.value.trim().toLowerCase();
    const rows=records.filter(r=>(mode.value==='hidden'?r.hidden:!r.hidden&&
      (mode.value==='listed'||(mode.value==='stars'?r.favorite:r.disabled)))&&
      [r.id,r.official,r.remark,r.note,r.content,r.usage,r.emotion,...r.tags,...(r.keywords??[])]
        .filter(Boolean).join(' ').toLowerCase().includes(term));
    counter.textContent=records.filter(r=>r.available).length+' / '+records.length+' 可用';
    box.replaceChildren(list(rows.map(r=>item((r.favorite?'★ ':'')+(r.remark||r.official||r.content||r.tags.join(' · ')||r.id),
      [r.source==='qq'?'QQ':'本机',r.emotion,r.hidden?'已隐藏':r.disabled?'已禁用':r.missing?'远端已移除':!r.available?'未缓存':null]
        .filter(Boolean).join(' · '),small('查看表情',()=>open(r)))),'此筛选下没有表情。'));
  };
  async function load() {
    records=await view('stickers');
    signal.throwIfAborted();
    draw();
    const record=records.find(r=>r.id===selected);
    if (record) await open(record);
    else editor.replaceChildren(muted('选择一张表情查看图片、编辑备注或调整使用偏好。'));
  }
  async function open(r) {
    selected=r.id;
    const pic=r.available?await view('sticker',{id:r.id}):null;
    if (signal.aborted||selected!==r.id) return;
    const image=pic?h('img','thumbnail'):null;
    if (image) {image.src='data:image/'+mime(pic.bytes)+';base64,'+pic.bytes;image.alt=r.content||r.remark||'表情预览';}
    const manage=(action,label)=>small(label,()=>run('/sticker manage '+r.id+' '+action,label+'「'+r.id+'」？仅修改本地表情库。'));
    const buttons=row(r.hidden?manage('restore','恢复表情'):manage('delete','隐藏表情'),
      r.disabled?manage('enable','启用表情'):manage('disable','禁用表情'),
      r.favorite?manage('unfavorite','取消收藏'):manage('favorite','标为收藏'));
    const fields={emotion:['情绪',24],content:['画面描述',120],note:['我的笔记',200],usage:['使用场景',200],
      tags:['标签',24],keywords:['触发关键词',24]};
    const controls={},form=stack();
    for (const [key,[label,size]] of Object.entries(fields)) {
      const words=['tags','keywords'].includes(key);
      const el=controls[key]=input('表情'+label,words?(r[key]??[]).join(' '):r[key]??'');
      el.maxLength=words?199:size;
      form.append(field(label,el));
    }
    if (r.used) {
      const preference=select([['','维持当前偏好'],['positive','喜欢'],['negative','不再自动发送']],'','使用反馈');
      form.append(row(preference,small('记录使用反馈',()=>{
        if (preference.value) return run('/sticker note '+r.id+' '+JSON.stringify({preferenceFeedback:preference.value}),'为最近一次使用记录这条反馈？');
      })));
    }
    form.append(small('保存表情笔记',()=>{
      const patch={};
      for (const [k,el] of Object.entries(controls)) {
        if (['tags','keywords'].includes(k)) patch[k]=split(el.value);
        else if (el.value.trim()) patch[k]=el.value.trim();
      }
      return run('/sticker note '+r.id+' '+JSON.stringify(patch),'更新本地笔记、标签和情绪？不会修改账号备注。');
    }));
    if (r.source==='qq' && !r.hidden && !r.missing && permissions.account) {
      const official=input('QQ 账号备注',r.official);official.maxLength=50;
      if (!r.disabled) buttons.append(small('缓存原图',()=>run('/sticker pull '+r.id,'从 QQ 读取并缓存这一张表情？')));
      form.append(field('QQ 备注',official),small('预览账号备注修改',async()=>{
        if (!official.value.trim()) return;
        const {reply}=await cmd('/sticker official '+r.id+' '+official.value.trim(),true);
        const code=reply.match(/confirm ([a-f0-9]{12})$/)?.[1];
        if (!code) return notice(reply);
        await run('/sticker confirm '+code,reply);
      }));
    }
    editor.replaceChildren(row(chip(r.id),muted('使用 '+(r.uses??0)+' 次')), ...(image?[image]:[]),buttons,form);
  }
  const upload=small('保存到本机',async()=>{
    if (!file.files.length) return notice('请选择不超过 512 KiB 的图片。');
    const {data}=await fileData(file.files[0],524288);
    if (!await confirmChange('将这张表情保存在私人收藏中？')) return;
    signal.throwIfAborted();
    const {id}=await change('stickers',{bytes:data,tags:split(labels.value)});
    selected=id;file.value=labels.value='';
    await load();notice('已保存到本机。');
  });
  const actions=row(upload);
  if (permissions.account) actions.append(small('同步 QQ 收藏',()=>run('/sticker sync','仅同步当前账号的表情索引和备注？')));
  mode.onchange=filter.oninput=draw;
  await load();
  return card(title('表情收藏',counter),muted('本机图片每张最多 512 KiB。支持 PNG、JPEG、GIF 和 WebP。'),
    grid(stack(file,labels,actions,row(filter,mode),box),editor));
}
