import {homeTools} from './home.mjs';
import {stickerTools} from './stickers.mjs';
import {timing,scheduleCommand} from './schedules.mjs';
export function ownerTools(t) {
  const {add,owner,command,proposal,text,word,key,room,number,choice,has,allows,id,group}=t;
  if (allows('diary') && has('diary-dream')) {
    add('list_diaries','列出私人日记。',{},[],()=>owner.diary());
    add('read_diary','读取指定私人日记。',{id},['id'],a=>owner.diary(a));
    add('search_diaries','搜索私人日记。',{query:text(100)},['query'],a=>owner.diary(a));
    proposal('write_diary','申请写入手记。',{body:text(3400)},['body'],a=>'/entry add '+a.body);
    add('dream_candidates_list','仅显示私人范围内可见候选。',{},[],(_,s)=>command('/dream list',s));
    proposal('dream_review','提交梦境候选的审核建议。',{action:choice('approve','reject'),id},['action','id'],
      a=>'/dream '+a.action+' '+a.id);
    add('dream_schedule_get','查询夜间策略。',{},[],(_,s)=>command('/entry schedule',s));
    proposal('dream_schedule_set','调整夜间策略。',{time:word},['time'],a=>'/entry schedule '+a.time);
    add('qzone_capability_check','本地空间草稿的可用性。',{},[],(_,s)=>command('/entry capability',s));
    add('qzone_draft_list','列出私人草稿。',{},[],(_,s)=>command('/entry drafts',s));
    for (const name of ['qzone_draft_read','qzone_draft_preview']) add(name,'预览私人草稿。',{id},['id'],
      (a,s)=>command('/entry preview '+a.id,s));
    proposal('qzone_draft_create','只创建本机草稿。',{body:text(1000),visibility:choice('private','friends','public')},['body'],
      a=>'/entry draft '+(a.visibility??'private')+' '+a.body);
  }
  if (allows('memory')) {
    add('qq_owner_recall','在主人已确认的历史和长期记忆中检索。',{keyword:text(200)},['keyword'],(a,s)=>command('/recall '+a.keyword,s));
    add('denia_memory_summary','查看主人档案和可用记忆的数量。',{},[],()=>{
      const {notes,recall,cards}=owner.view('memory');
      return {notes:notes.length,recall,cards,book:has('memory-book')?owner.view('book').total:0};
    });
    if (has('memory-book')) {
      const category=choice('tech','person','fact','episode','decision');
      add('qq_memory_query','按类别列出主人审核过的私人记录。',{category},[],(a,s)=>command('/book list '+(a.category??''),s));
      add('qq_memory_book','查看记忆章节、审核记录或检索词条。',{action:choice('chapters','list','search','why'),query:text(160)},[],
        (a,s)=>command('/book '+(a.query?'search '+a.query:a.action??'chapters'),s));
      add('qq_tech_memory_recall','检索本地技术资料。',{query:text(180)},['query'],(a,s)=>command('/book tech '+a.query,s));
      proposal('qq_memory_append','提交新的待审记忆。',{category,content:text(500)},['category','content'],
        a=>'/book propose '+a.category+' '+a.content);
      proposal('qq_memory_remove','申请删除指定的本地记录。',{id},['id'],a=>'/book remove '+a.id);
      proposal('qq_memory_clear','申请清空记忆书。还需主人再次确认。',{},[],()=>'/book clear');
      proposal('denia_memory_update','申请修订记忆书中的一项。',{id,text:text(500)},['id','text'],a=>'/book edit '+a.id+' '+a.text);
    }
    if (has('personality')) {
      add('qq_memory_card','读取表达插件中的记忆卡片。',{},[],(_,s)=>command('/card list',s));
      add('qq_slang_query','按关键词查看词条及审核状态。',{q:text(32)},[],a=>
        owner.view('slang',{query:a.q}).entries.slice(0,50).map(({word,meaning,status})=>({word,meaning,status})));
      proposal('qq_slang_submit','提交词语与语境供主人审核。',{content:word,context:text(120)},['content','context'],
        a=>'/slang submit '+a.content+' '+a.context);
    }
    if (has('affect')) {
      proposal('qq_report_emotion','提交心绪与触发原因。',{feeling:word,trigger:text(140)},['feeling','trigger'],
        a=>'/mood report '+a.feeling+' '+a.trigger);
      proposal('qq_report_feedback','提交一条改进或保留建议。',{level:choice('good','improve'),message:text(140)},['level','message'],
        a=>'/feedback '+a.level+' '+a.message);
      add('denia_mood','查询心绪事件与独立评估用量。',{view:choice('status','events','usage')},[],(a,s)=>command('/mood '+(a.view??'status'),s));
    }
  }
  if (allows('activity')) {
    const deliveries=allows('delivery')&&has('outbox');
    if (has('tasks')||deliveries) {
      const scheduled=()=>deliveries?owner.view('outbox').filter(x=>x.state==='scheduled'):[];
      const dispatch=id=>scheduled().some(row=>row.id===id);
      add('qq_owner_task_status','读取主人任务、提醒和已授权的消息排期。',{},[],()=>[
        ...(has('tasks')?owner.view('tasks'):[]),
        ...scheduled().map(({id,key,due,kind,repeat})=>({id,key,due,kind,repeat,category:'delivery'})),
      ]);
      proposal('qq_owner_task_cancel','取消指定任务或消息排期。',{id},['id'],a=>{
        if (dispatch(a.id)) return '/outbox cancel '+a.id;
        if (!has('tasks')) throw Error('TASK_NOT_FOUND');
        return '/task cancel '+a.id;
      });
      proposal('qq_owner_task_update','推迟提醒或重新拟定指定文本消息的时间和内容。',{
        id,...(deliveries?{...timing(t),message:text(1600)}:{afterMinutes:number(1,525600)}),
      },deliveries?['id']:['id','afterMinutes'],a=>{
        if (dispatch(a.id)) return '/outbox edit '+a.id+' '+scheduleCommand(a)+(a.message?' '+a.message:'');
        if (!has('tasks')||!a.afterMinutes||Object.keys(a).length!==2) throw Error('TASK_NOT_FOUND');
        return '/task snooze '+a.id+' '+a.afterMinutes+'m';
      });
    }
    if (has('tasks')) {
      proposal('denia_task_add','创建待办事项。',{title:text(240)},['title'],a=>'/task add '+a.title);
      proposal('denia_reminder','创建一次性提醒。',{title:text(240),afterMinutes:number(1,525600)},['title','afterMinutes'],
        a=>'/remind '+a.afterMinutes+'m '+a.title);
    }
    if (has('world')) homeTools(t);
    if (has('purpose')) add('denia_purpose','查看私人话题候选，仅读取。',{},[],()=>owner.view('purpose'));
    if (has('room-outreach')) {
      const canChange=t.proposals&&allows('delivery');
      const name='qq_owner_autonomous';
      const ids={type:'array',minItems:0,maxItems:50,items:group};
      add(name,'查看自主问候权限和生效目标。修改需主人确认，且仅在本次运行有效。',{
        ...(canChange?{key:room,groups:ids,privateIds:ids}:{}),
        action:canChange?choice('status','on','off','enable','disable','pause','resume','setTargets'):choice('status'),
      },[],(a,s)=>{
        const action=a.action??'status';
        if (action!=='setTargets'&&(a.groups||a.privateIds)||!!a.key!==['on','off'].includes(action)) throw Error('INVALID_TARGET');
        if (action==='status') return owner.view('autonomous');
        if (!canChange) throw Error('DELIVERY_DENIED');
        let arg=action;
        if (a.key) arg=a.key+' '+action;
        if (action==='setTargets') {
          const rooms=[...(a.groups??[]).map(x=>'group:'+x),...(a.privateIds??[]).map(x=>'private:'+x)];
          const allowed=owner.view('autonomous').allowed;
          if (rooms.some(k=>!allowed.includes(k))) throw Error('INVALID_TARGET');
          arg+=' '+(rooms.join(' ')||'none');
        }
        return owner.propose('/room auto '+arg,name,s);
      },!canChange,canChange);
    }
    if (has('wake-call')) proposal('denia_wake_alarm','请求设置叫醒时间。',{time:{...text(5),pattern:'^(?:[01][0-9]|2[0-3]):[0-5][0-9]$'}},
      ['time'],a=>'/wake '+a.time);
  }
  if (allows('mail') && has('gmail')) {
    for (const [name,op] of [['gmail_status','status'],['gmail_pending','drafts']])
      add(name,'查询邮箱状态或待审草稿。',{},[],(_,s)=>command('/mail '+op,s));
    add('gmail_list','按条件搜索邮件，结果仅作资料。',{query:text(256)},[],(a,s)=>command('/mail search '+(a.query??'in:inbox'),s));
    add('gmail_read','按编号读取邮件正文。',{id},['id'],(a,s)=>command('/mail read '+a.id,s));
    proposal('gmail_draft','申请创建邮箱草稿，不会发送。',{to:word,subject:{...text(160),pattern:'^[^|]+$'},body:{...text(1700),pattern:'^[^|]+$'}},
      ['to','subject','body'],a=>'/mail draft '+a.to+' '+a.subject+' | '+a.body);
    proposal('gmail_mark','申请修改邮件标记。',{id,action:choice('read','unread','star','unstar')},['id','action'],a=>'/mail mark '+a.id+' '+a.action);
    proposal('gmail_archive','申请将邮件移出收件箱。',{id},['id'],a=>'/mail mark '+a.id+' archive');
  }
  if (allows('workspace') && has('workspace')) {
    add('qq_read_file','列出、分节查看或搜索工作区。',{fileId:word,index:number(1,1000),query:text(120)},[],
      a=>owner.view('files',{path:a.fileId,part:a.index,query:a.query}));
    proposal('qq_issue_file_pickup','请求给指定好友签发一次性取件码。',{target:room,fileId:word},['target','fileId'],
      a=>'/files issue '+a.target+' '+a.fileId);
    proposal('qq_publish_outbox_doc','申请把本地文件复制到发件箱。',{source:word,dest:word},['source','dest'],a=>'/files publish '+a.source+' '+a.dest);
    proposal('denia_create_note','申请新建纯文本笔记。',{path:word,content:text(3200)},['path','content'],a=>'/files create '+a.path+' '+a.content);
  }
  if (allows('media')) {
    if (has('voice')) {
      add('qq_list_voices','读取本机授权的声音列表。',{},[],(_,s)=>command('/tts list',s));
      proposal('qq_tts_control','请求切换语音状态。',{action:choice('on','off')},['action'],a=>'/tts '+a.action);
    }
    if (has('stickers')) stickerTools(t);
    add('qq_get_self_image','读取当前绑定的 QQ 头像。无 QQ 通道时读取独立档案头像。',{key,format:choice('image','description','hash')},[],
      async(a,signal)=>{
        const {data,...metadata}=await owner.avatar(allows('accounts'),signal);
        if (a.format==='hash') return metadata;
        if (a.format==='description') {
          if (!has('perception')) throw Error('AVATAR_UNAVAILABLE');
          const response=await owner.perceive([{kind:'image',buffer:Buffer.from(data,'base64')}],signal);
          const text=response?.items?.[0]?.text;
          if (!text) throw Error('AVATAR_UNAVAILABLE');
          return {...metadata,text};
        }
        return t.image({bytes:data});
      });
    if (has('selfie')) add('denia_album_image','按编号读取私人相册中的已生成图片。',{id},['id'],a=>t.image(owner.view('image',a)));
  }
  if (allows('accounts')&&has('qzone')) {
    add('qq_qzone_list','查看被授权联系人的动态。',{userId:group},['userId'],(a,s)=>command('/qzone list '+a.userId,s));
    proposal('qq_qzone_like','申请为已查看动态点赞。',{userId:group,tid:id},['userId','tid'],a=>'/qzone like '+a.userId+' '+a.tid);
    proposal('qq_qzone_comment','申请评论已查看动态。',{userId:group,tid:id,comment:text(500)},['userId','tid','comment'],
      a=>'/qzone comment '+a.userId+' '+a.tid+' '+a.comment);
    proposal('qq_qzone_request_publish','申请发布空间动态。',{visibility:choice('private','friends','public'),text:text(500)},['visibility','text'],
      a=>'/qzone post '+a.visibility+' '+a.text);
  }
}
