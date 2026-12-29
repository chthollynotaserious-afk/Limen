import {timing,scheduleCommand} from './schedules.mjs';
export function actionTools(t) {
  const {add,owner,command,proposal,text,word,key,room,number,choice,has,allows,id,group}=t;
  if (allows('delivery') && has('outbox')) {
    const message=text(1600),replyToMessageId={...text(17),pattern:'^-?[0-9]{1,16}$'};
    const proposeMessage=(target,a)=>a.replyToMessageId?`/outbox reply ${target} ${a.replyToMessageId} ${a.message}`:
      `/outbox text ${target} ${a.message}`;
    proposal('qq_send_message','拟定会话消息。',{key,message,replyToMessageId},['key','message'],a=>proposeMessage(a.key,a));
    proposal('qq_send_group_message','拟定群消息。',{groupId:group,message,replyToMessageId},['groupId','message'],
      a=>proposeMessage('group:'+a.groupId,a));
    proposal('qq_send_private_message','拟定白名单好友消息。',{userId:group,message,replyToMessageId},['userId','message'],
      a=>proposeMessage('private:'+a.userId,a));
    proposal('qq_reply','拟定引用回复。',{key:room,message,replyToMessageId},['key','message','replyToMessageId'],a=>proposeMessage(a.key,a));
    proposal('qq_owner_send_message','拟定主人指定的消息。',{target:key,message},['target','message'],a=>proposeMessage(a.target,a));
    proposal('qq_owner_schedule_message','拟定单次或重复文本投递。指定含时区时间、延时或本机排期时区的重复时刻，周一为 1。',
      {target:key,message,...timing(t)},['target','message'],
      a=>'/outbox '+scheduleCommand(a)+' text '+a.target+' '+a.message);
    proposal('qq_send_burst','拟定最多五段连发。',{key,messages:{type:'array',items:{...text(350),pattern:'^[^|]+$'},minItems:2,maxItems:5}},
      ['key','messages'],a=>'/outbox burst '+a.key+' '+a.messages.join(' || '));
    proposal('qq_send_poke','申请单次轻触提醒。',{key:room,targetUserId:group},['key'],a=>'/outbox poke '+a.key+' '+(a.targetUserId??''));
    for (const [name,kind,field] of [['qq_send_image','image','imageRef'],['qq_send_file','file','fileId'],
      ['qq_send_audio_file','record','fileId'],['qq_send_sticker','sticker','stickerId'],['qq_send_voice','voice','text'],
      ['qq_owner_send_voice','voice','text'],['qq_owner_send_sticker','sticker','stickerId']]) {
      const dest=name.startsWith('qq_owner')?'target':'key';
      proposal(name,'拟定指定会话的媒体消息。',{[dest]:key,[field]:kind==='voice'?text(240):word},[dest,field],
        a=>'/outbox '+kind+' '+a[dest]+' '+a[field]);
    }
    proposal('denia_forward_attachment','申请转发指定会话的一项附件。',{key,source:room,messageId:replyToMessageId,index:number(1,4)},
      ['key','source','messageId'],a=>'/outbox forward '+a.key+' '+a.source+' '+a.messageId+' '+(a.index??1));
    add('denia_outbox','查询独立发件箱的投递回执。',{},[],()=>owner.view('outbox'));
  }
  if (allows('desktop') && has('desktop')) {
    const path=word,app={...word,pattern:'^[a-z0-9_-]{1,40}$'},control={...word,pattern:'^[a-zA-Z0-9_-]{1,64}$'};
    add('pc_task_status','查看任务状态和范围。',{},[],()=>owner.view('desktop'));
    proposal('pc_task_begin','申请建立桌面任务。授权须由主人授予。',{title:text(120),
      features:{type:'array',items:choice('read','write','word','gui','apps'),minItems:1,maxItems:5}},
      ['title','features'],a=>'/pc begin '+a.features.join(',')+' '+a.title);
    proposal('pc_task_note','为任务添加备注。',{text:text(400)},['text'],a=>'/pc note '+a.text);
    proposal('pc_task_finish','请求结束任务。',{},[],()=>'/pc finish');
    add('pc_list_dir','在已授权桌面任务中列目录。',{path},[],(a,s)=>command('/pc ls '+(a.path??'.'),s),false);
    add('pc_read_text','在已授权任务中读文本。',{path,page:number(1,200)},['path'],(a,s)=>command('/pc read '+a.path+' '+(a.page??1),s),false);
    add('pc_word_read','在已授权任务中读当前文档。',{start:number(1,500)},[],(a,s)=>command('/pc word_read '+(a.start??1),s),false);
    for (const [name,op] of [['pc_write_text','write'],['pc_append_text','append']])
      proposal(name,'申请在任务文件区写入文本。',{path,text:text(3000)},['path','text'],a=>'/pc '+op+' '+a.path+' '+a.text);
    proposal('pc_make_dir','申请在任务区新建目录。',{path},['path'],a=>'/pc mkdir '+a.path);
    proposal('pc_move','申请移动任务文件。',{from:path,to:path},['from','to'],a=>'/pc move '+a.from+' '+a.to);
    for (const op of ['word_open','word_save'])
      proposal('pc_'+op,'申请打开或保存独立文档。',{path},['path'],a=>'/pc '+op+' '+a.path);
    proposal('pc_word_insert','申请插入一段正文。',{index:number(1,500),text:text(2000)},['text'],a=>'/pc word_insert '+(a.index??'end')+' '+a.text);
    proposal('pc_word_replace','申请替换文档中的文本。',{from:text(200),to:text(200)},['from','to'],a=>'/pc word_replace '+a.from+' => '+a.to);
    proposal('pc_word_style','申请设置段落样式。',{index:number(1,500),style:choice('normal','title','heading1','heading2','code','quote')},
      ['index','style'],a=>'/pc word_style '+a.index+' '+a.style);
    for (const op of ['open_app','close_app','watch_app','watch_status','screenshot','ui_snapshot'])
      proposal('pc_'+op,'请求本地配套应用执行指定动作。',{app},['app'],a=>'/pc '+op+' '+a.app);
    proposal('pc_arknights_daily','只在主人明确要求时申请启动明日方舟与 MAA 执行已选日常，须另行批准。',
      {app:choice('arknights')},[],()=>'/pc arknights_daily arknights');
    for (const op of ['ui_click','open_doc']) proposal('pc_'+op,'申请操作应用内指定控件或文档。',{app,control},
      ['app','control'],a=>'/pc '+op+' '+a.app+' '+a.control);
    proposal('pc_ui_type','申请向指定控件输入普通文本。',{app,control,text:text(500)},['app','control','text'],
      a=>'/pc ui_type '+a.app+' '+a.control+' '+a.text);
    proposal('pc_open_url','申请在授权应用内打开允许站点。',{app,url:word},['app','url'],a=>'/pc open_url '+a.app+' '+a.url);
    proposal('pc_key','申请在授权应用内使用单个导航键。',{app,key:choice('Enter','Escape','Tab','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Backspace')},
      ['app','key'],a=>'/pc key '+a.app+' '+a.key);
    proposal('pc_mouse','申请操作授权应用窗口中的坐标。',{app,x:number(0,4095),y:number(0,4095)},['app','x','y'],
      a=>'/pc mouse '+a.app+' '+a.x+' '+a.y);
  }
}
