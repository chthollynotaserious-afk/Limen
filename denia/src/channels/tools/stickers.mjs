import {stickerFields,stickerNote,stickerActions} from '../../io/sticker-note.mjs';

export function stickerTools(t) {
  const {add,owner,proposal,text,word,number,choice,id,allows}=t;
  const home=choice('owner');
  const find=(r,q)=>!q||[r.id,r.official,r.remark,r.emotion,r.note,r.content,r.usage,...r.tags,...(r.keywords??[])]
    .filter(Boolean).join(' ').toLowerCase().includes(q.toLowerCase());
  const account=allows('accounts');
  if (account) {
    proposal('denia_sync_stickers','申请同步 QQ 收藏索引，不下载图片。',{},[],()=>'/sticker sync');
    proposal('denia_cache_sticker','申请下载一张已同步的 QQ 收藏图片。',{stickerId:id},['stickerId'],a=>'/sticker pull '+a.stickerId);
  }
  add('qq_list_stickers','按标签、笔记、情绪和描述检索本地表情。',{
    ...(account?{refresh:{type:'boolean'}}:{}),query:text(60),count:number(1,120),includeHidden:{type:'boolean'},favorites:{type:'boolean'},
  },[],async(a,signal)=>(a.refresh?await owner.stickerCatalogue(signal):owner.view('stickers')).filter(r=>(a.includeHidden||!r.hidden)&&(!a.favorites||r.favorite)&&find(r,a.query)).slice(0,a.count??24));
  add('qq_get_sticker_image','读取一张可用的表情图片。',{stickerId:id},['stickerId'],a=>t.image(owner.view('sticker',{id:a.stickerId})));
  proposal('qq_set_sticker_remark','申请修改本地备注。显式选择账号备注时，需要二次确认。',{
    stickerId:id,content:text(120),...(account?{official:{type:'boolean'},remark:text(50)}:{}),
  },['stickerId'],a=>{
    if (!!a.content===!!a.remark||a.official===false&&a.remark) throw Error('INVALID_REMARK');
    return '/sticker '+(a.official||a.remark?'official':'remark')+' '+a.stickerId+' '+(a.remark??a.content);
  });
  proposal('qq_sticker_note','申请补充表情笔记和使用场景。偏好仅适用于主人的明确反馈。',{
    key:home,stickerId:id,...stickerNote.properties,
  },['stickerId'],({key,stickerId,...note})=>{
    if (!Object.keys(note).length || note.preferenceContext&&!note.preferenceFeedback) throw Error('INVALID_NOTE');
    return '/sticker note '+stickerId+' '+JSON.stringify(note);
  });
  const actions=t.proposals?[...stickerActions,'stats']:['stats'];
  const name='qq_sticker_manage';
  add(name,'统计表情。收藏、禁用、隐藏与恢复需要主人审核。',{key:home,action:choice(...actions),stickerId:id},['action'],
    (a,s)=>{
      if (a.action==='stats') return owner.view('sticker-stats');
      if (!a.stickerId||!t.proposals) throw Error('INVALID_STICKER');
      return owner.propose('/sticker manage '+a.stickerId+' '+a.action,name,s);
    },!t.proposals,t.proposals);
  if (allows('messages')) add('denia_recent_images','列出主人最近十五分钟可申请收藏的图片标识。',{},[],()=>owner.view('sticker-recent'));
  proposal('qq_collect_sticker','申请收藏主人下一张图，或按消息号申请收藏限时缓存中的主人图片。',{
    key:home,remark:word,...(allows('messages')?{messageId:id,...stickerFields}:{}),
  },[],({key,remark,messageId,...note})=>{
    if (!messageId) {
      if (!remark||remark.length>24||Object.keys(note).length) throw Error('INVALID_STICKER');
      return '/sticker save '+remark;
    }
    const image=owner.view('sticker-recent').find(i=>i.id===messageId);
    if (!image||remark?.length>24) throw Error('IMAGE_UNAVAILABLE');
    if (remark) note.tags=[...new Set([remark,...(note.tags??[])])].slice(0,8);
    return '/sticker collect '+messageId+' '+image.sha+' '+JSON.stringify(note);
  });
}
