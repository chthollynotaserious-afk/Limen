import {accessControls} from './access.mjs';
import {stickerPanel} from './stickers.mjs';
import {desktopPage} from './desktop.mjs';
import {accounting,memories} from './records.mjs';
import {messagesPage,reviewsPage} from './messaging.mjs';
import {filesPage} from './files.mjs';
import {voicePolicyPanel} from './communication.mjs';
import {conversation} from './conversation.mjs';
import {microphone} from './microphone.mjs';
const product=document.documentElement.dataset.product;
const limen=product==='Limen';
const $=id=>document.getElementById(id);
const h=(tag,classes,...children)=>{
  const el=document.createElement(tag);
  if (classes) el.className=classes;
  el.append(...children.flat().filter(x=>x!==null && x!==undefined && x!==false));
  return el;
};
const shapes={
  messages:'M2 10l20-7-7 19-4-8zM11 14L22 3',
  reviews:'M12 2l9 4v5q0 7-9 11-9-4-9-11V6z M8 12l3 3 5-6',
  desktop:'M2 4h20v13H2zM8 21h8M12 17v4',
  files:'M2 6a2 2 0 0 1 2-2h6l3 3h7a2 2 0 0 1 2 2v10H2zM2 10h20',
  home:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  chat:'M20 15a3 3 0 0 1-3 3h-7l-6 4V6a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3z M8 9h8M8 13h5',
  memory:'M12 7Q7 3 2 5v14q5-2 10 2 5-4 10-2V5Q17 3 12 7v14',
  roles:'M19 21v-2a7 6 0 0 0-14 0v2M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  diary:'M6 3h14v18H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2 M4 19a2 2 0 0 1 2-2h14 M9 7h7M9 11h4',
  world:'M3 21h18V9l-9-7-9 7z M9 21v-8h6v8',
  tasks:'M5 4h14v17H5z M9 2h6v4H9z M8 12l3 3 5-6',
  media:'M3 3h18v18H3zM3 18l7-7 5 5 3-3 3 3M17 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
  plugins:'M7 3v5M17 3v5M5 8h14v3a7 7 0 1 1-14 0z M12 18v4',
  models:'M6 6h12v12H6z M10 10h4v4h-4z M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4',
  tools:'M4 6l6 6-6 6M13 18h7',
  settings:'M3 6h9m5 0h4M3 12h3m5 0h10M3 18h9m5 0h4M12 4h5v4h-5zM6 10h5v4H6zM12 16h5v4h-5z',
};
function icon(name) {
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');svg.setAttribute('class','icon');
  const path=document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',shapes[name]);svg.append(path);return svg;
}
const stack=(...children)=>h('div','stack',...children);
const row=(...children)=>h('div','row',...children);
const grid=(...children)=>h('div','grid',...children);
const muted=text=>h('p','muted',text);
const chip=(text,state=true)=>h('span','chip '+(state==='warn'?'warn':state?'':'off'),text);
const card=(...children)=>h('article','card stack tight',...children);
const title=(name,...extra)=>h('div','between',h('h2','',name),row(...extra));
const details=(name,data)=>h('details','',h('summary','',name),h('pre','',typeof data==='string'?data:JSON.stringify(data,null,2)));
const list=(items,empty)=>h('div','',...(items.length?items:[h('p','empty',empty)]));
const item=(name,description,...actions)=>h('div','item between',h('div','meta',h('strong','',name),description?h('small','',description):null),row(...actions));
const field=(label,input)=>h('label','',label,input);
const content=$('content');
let pageLife=new AbortController();
let token='',page='home',revision=0,timer,overview,session=new AbortController(),chatRequest;
const labels={chat:'自然聊天',reserved:'一代仿真',reserved2:'二代仿真',focus:'专注',brief:'简短',default:'默认角色',
  active:'运行中',disabled:'停用',stopped:'已停止',rejected:'已拒绝',error:'异常',web:'工作台',phone:'手机',voice:'语音',
  polish:'语言润色',text:'文本',main:'主会话',tools:'工具',desktop:'桌面',owner:'主人',guest:'访客',background:'后台',shadow:'情绪判断',
  sleep:'睡觉',rest:'休息',study:'学习',cooking:'做饭',reading:'阅读',breakfast:'吃早餐',working:'工作',idle:'空闲',
  diary:'日记',dream:'梦境',social:'社交',private:'已保存',failed:'失败',cancelled:'已取消',preview:'待确认',
  floor_living:'客厅',bed_area:'卧室',study_corner:'书桌',bedroom:'卧室',living_room:'客厅',bathroom:'浴室',kitchen:'厨房',home:'家',away:'外出',done:'已完成',pending:'待办',due:'已到期'};
const display=x=>Object.hasOwn(labels,x)?labels[x]:String(x??'—');
const fmt=ts=>ts?new Date(ts).toLocaleString('zh-CN',{month:'long',day:'numeric',hour:'2-digit',minute:'2-digit'}):'—';
const alertMap={CONFIRM_REQUIRED:'请先确认操作。',UNKNOWN_COMMAND:'这条命令未开放，请查看当前命令清单。',UNKNOWN_OPERATION:'当前插件未启用此接口。',
  SETTINGS_CONFLICT:'设置有冲突，请检查开关或数值。',SETTINGS_STALE:'配置文件已改变，请刷新再编辑。',SETTINGS_DENIED:'该设置只能在本机文件中修改。',
  SETTINGS_PLUGIN:'插件参数不符合配置要求。',MODEL_BUDGET:'模型用量已达到限制。',MODEL_COOLDOWN:'模型暂不可用，正在等待恢复。',
  UPDATE_REJECTED:'当前版本无法保存，请刷新并核对输入。',INLINE_DENIED:'请先配置本地模型。命令请在工具页执行。',DIARY_DISABLED:'日记插件未开放。',
  MIC_DENIED:'请允许本机工作台使用麦克风，或选择录音文件。',MIC_UNAVAILABLE:'此浏览器无法开启录音，请选择 WAV 文件。',
  BAD_AUDIO:'请使用单声道 16 kHz、16 位 PCM WAV。',NO_SPEECH:'没有听清有效语音，请重新录制。',VOICE_TIMEOUT:'语音服务超时，请检查本机模型。',
  CANCELLED:'本次语音已打断。',MEDIA_UNAVAILABLE:'当前未接入可用的识别服务。',BAD_BODY:'文件或内容不符合输入要求。',BAD_MEDIA:'请使用小于 3 MB 的标准图片。',BUSY:'正在处理其他任务。'};
function notice(text,error=false) {
  clearTimeout(timer);$('notice').hidden=false;$('notice').textContent=text;$('notice').className=error?'error':'';
  timer=setTimeout(()=>$('notice').hidden=true,4500);
}
function fault(err) {
  if (!token || err.name==='AbortError') return;
  notice(alertMap[err.message]??('操作未完成 · '+(err.message||'请核对服务状态')),true);
}
function button(text,fn,cls='') {
  const b=h('button',cls,text);b.type='button';
  b.addEventListener('click',async()=>{
    b.disabled=true;
    try {await fn(b);} catch(err) {fault(err);}
    finally {b.disabled=false;}
  });
  return b;
}
const small=(text,fn)=>button(text,fn,'small');
function input(hint,value='',multi=false) {
  const el=h(multi?'textarea':'input','grow');
  el.placeholder=hint;el.setAttribute('aria-label',hint);el.value=value??'';el.autocomplete='off';
  return el;
}
function select(options,value,name) {
  const el=h('select','grow');el.setAttribute('aria-label',name);
  for(const opt of options) {
    const [v,label]=Array.isArray(opt)?opt:[opt,display(opt)];
    const o=h('option','',label);o.value=v;el.append(o);
  }
  if (value!=null) el.value=String(value);
  return el;
}
function confirmChange(text) {
  const dlg=$('confirm');
  if (dlg.open) return false;
  $('detail').textContent=text;
  dlg.returnValue='no';
  dlg.showModal();
  return new Promise(r=>dlg.addEventListener('close',()=>r(dlg.returnValue==='yes' && !!token),{once:true}));
}
function logout() {
  pageLife.abort();chatRequest?.abort();chatRequest=undefined;
  revision++;token='';overview=null;page='home';
  session.abort();session=new AbortController();
  if ($('confirm').open) $('confirm').close('no');
  content.replaceChildren();$('shell').hidden=true;$('gate').hidden=false;
  document.title=product+' · 私人工作台';
  $('notice').hidden=true;$('detail').textContent='';$('token').value='';$('token').focus();
}
async function call(url,body,external) {
  const signal=external?AbortSignal.any([external,session.signal]):session.signal;
  const res=await fetch(url,{method:body===undefined?'GET':'POST',signal,cache:'no-store',credentials:'omit',redirect:'error',
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  if (res.status===403 && !res.ok) {
    if (res.headers.get('content-type')?.includes('json')) {
      const info=await res.json();
      if (info.code==='UNAUTHORIZED') logout();
      throw Error(info.code??'DENIED');
    }
    throw Error('DENIED');
  }
  const result=await res.json();
  signal.throwIfAborted();
  if (!res.ok || result.ok===false) throw Error(result.code??'请求未完成');
  return url.startsWith('/manage/')?result.data:result;
}
const view=(name,params)=>call('/manage/view',{name,params});
const change=(name,params)=>call('/manage/change',{name,params,confirm:true});
const api=(path,params)=>call('/api/'+path,params===undefined?undefined:{params,confirm:true});
const cmd=(text,confirm=false)=>call('/manage/command',{text,confirm,requestId:crypto.randomUUID()});
async function execute(text,output) {
  try {
    let result;
    try {result=await cmd(text);}
    catch(err) {
      if (err.message!=='CONFIRM_REQUIRED') throw err;
      if (!await confirmChange('执行这条主人命令？\n'+text)) return;
      result=await cmd(text,true);
    }
    output.textContent=result.reply||'已完成。';
  } catch(err) {output.textContent=alertMap[err.message]??'命令执行失败。';throw err;}
}
const pages={
  home:['概览','Overview',dashboard],chat:['对话','Conversations',chat],roles:['角色与模式','Persona',roles],
  memory:['记忆','Memory',memory],diary:['日记与梦境','Journal',diary],world:['生活世界','LifeSim',world],
  tasks:['任务与提醒','Tasks',tasks],media:['语音与相册','Media',media],
  messages:['消息与投递','Messages',data=>messagesPage(ui,data,pageLife.signal)],
  reviews:['审核与记录','Review',data=>reviewsPage(ui,data,pageLife.signal)],
  files:['文件工作区','Files',files],desktop:['桌面任务','Desktop',data=>desktopPage(ui,data,pageLife.signal)],
  plugins:['插件','Plugins',plugins],models:['模型与用量','Inference',models],
  tools:['工具与状态','Operations',tools],settings:['设置','Settings',settings],
};
function nav() {
  const nodes=[];
  for (const [key,[label]] of Object.entries(pages)) {
    if (limen && !['home','chat','roles','memory','models','tools'].includes(key)) continue;
    if (!limen && ['home','memory','messages','plugins'].includes(key)) nodes.push(h('span','group',({home:'工作台',memory:'生活',messages:'协作',plugins:'系统'})[key]));
    const b=button(label,()=>show(key));b.prepend(icon(key));b.dataset.page=key;nodes.push(b);
  }
  $('nav').replaceChildren(...nodes);
}
async function show(target=page,reuse=false) {
  if (!token) return;
  pageLife.abort();pageLife=new AbortController();
  chatRequest?.abort();chatRequest=undefined;
  const ticket=++revision;
  content.inert=true;
  if (target!==page) $('notice').hidden=true;
  if (target!==page) window.scrollTo({top:0,behavior:'instant'});
  page=target;
  const [label,subtitle,build]=pages[page];
  $('title').textContent=label;$('subtitle').textContent=subtitle;
  document.title=label+' · '+product;
  for (const b of $('nav').querySelectorAll('button')) {
    if (b.dataset.page===page) {
      b.setAttribute('aria-current','page');
      if (window.innerWidth<=800 && (b.getBoundingClientRect().x<0 || b.getBoundingClientRect().right>innerWidth))
        b.scrollIntoView({block:'nearest',inline:'center'});
    } else b.removeAttribute('aria-current');
  }
  content.setAttribute('aria-busy','true');
  try {
    const data=reuse?overview:await call('/manage/overview');
    if (ticket!==revision) return;
    overview=data;
    $('version').textContent='v'+data.version+' · 本机';
    const elements=await build(data);
    if (ticket!==revision) return;
    content.replaceChildren(...elements);
    const log=content.querySelector('.chat');
    if(log) log.scrollTop=log.scrollHeight;
  } catch(err) {
    if (ticket!==revision) return;
    content.replaceChildren(card(title('暂时无法读取'),muted(alertMap[err.message]??'请核对本机服务和插件是否正常运行。'),
      row(small('重试',()=>show()))));fault(err);
  } finally {if(ticket===revision) {content.inert=false;content.removeAttribute('aria-busy');}}
}
const active=(data,id)=>data.status.plugins.some(p=>p.id===id && p.state==='active');
const link=(name,page)=>button(name,()=>show(page),'flat small');
function stat(name,value,note,glyph) {
  return h('div','card stat',h('label','',name,icon(glyph)),h('strong','',value),h('small','',note));
}
function uptime(seconds) {
  if (seconds<60) return seconds+' 秒';
  if (seconds<3600) return Math.floor(seconds/60)+' 分钟';
  return Math.floor(seconds/3600)+' 小时 '+Math.floor(seconds/60)%60+' 分';
}
function dashboard(data) {
  const {health,status,models,sessions,profile,routines}=data;
  const day=new Date(),hour=day.getHours();
  const hello=hour<5?'夜深了':hour<12?'早上好':hour<18?'下午好':'晚上好';
  const art=$('gate').querySelector('.cover').cloneNode(true);
  if (data.isolatedRole) {
    const ready=models.localModelConfigured;
    const role=data.isolatedRole;
    return [
      h('div','hero',art,h('div','eyebrow',product+' · 本机工作台'),
        h('h2','',role),h('p','',ready?'当前会话 · '+display(sessions.active):'可以先编辑角色说明，或记下一件事。'),
        button(ready?'继续对话  →':'编辑角色  →',()=>show(ready?'chat':'roles'),'primary')),
      grid(card(title('独立档案',chip(role)),muted('当前角色的对话和笔记保存在此档案中。'),
        row(link('角色与模式','roles'),link('查看记忆','memory'))),
        card(title('本机模型',chip(ready?'已配置':'未配置',ready)),
          ready?link('查看用量','models'):muted('启动时指定 --endpoint 和 --name 连接本机模型。'))),
    ];
  }
  const life=profile.life;
  const live=status.plugins.filter(p=>p.state==='active');
  const bad=status.plugins.filter(p=>['error','rejected'].includes(p.state));
  const links=Object.entries(data.surfaces).map(([k,v])=>item(({admin:'私人工作台',console:'只读接口',tools:'MCP 工具服务',app:'手机接口'})[k],'',
    chip(v?'已开启':'未开启',v)));
  if (data.alerts) links.unshift(item('待查看提醒',data.alerts+' 项',link('查看提醒','tools')));
  links.push(item('QQ 连接','',chip(health.channel.connected?'已连接':models.onebotConfigured?'等待连接':'未接入',health.channel.connected)));
  return [
    h('div','hero',art,h('div','eyebrow',day.toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'long'})),
      h('h2','',hello+'，欢迎回来'),
      h('p','',models.localModelConfigured?'当前会话 · '+display(sessions.active):'配置本地模型后，即可和 Denia 对话。'),
      button(models.localModelConfigured?'继续对话  →':'查看模型  →',()=>show(models.localModelConfigured?'chat':'models'))),
    h('div','stats',stat('当前运行',uptime(health.uptime),health.queue?'排队 '+health.queue+' 项':'服务已就绪','home'),
      stat('已启用插件',status.activeCount+' / '+status.plugins.length,bad.length?'异常 '+bad.length+' 项':'已注册 '+status.routeCount+' 条路由','plugins'),
      stat('主人会话',sessions.items.filter(t=>!t.archived).length,'包含归档共 '+sessions.items.length+' 个','chat'),
      stat('模拟生活',life?display(life.activity):'未启用',life?.zone?display(life.zone):profile.migrated?'已迁移档案':'独立档案','world')),
    grid(card(title('运行中的插件',link('管理插件','plugins')),
      list([...bad,...live].slice(0,5).map(p=>item(p.name,p.id,chip(display(p.state),p.state==='active'||'warn'))),'当前没有运行中的插件。')),
      card(title('连接状态',link('查看详情','tools')),list(links))),
    grid(card(title('最近的夜间任务',link('打开日记','diary')),list(routines.slice(0,4).map(r=>item(display(r.kind),r.day,chip(display(r.state)))),'尚无夜间任务记录。')),
      card(title('模型路由',link('查看用量','models')),muted(models.localModelConfigured?'已配置本机推理，详细用量见模型页。':'此档案没有配置推理服务。可以继续管理笔记、插件与会话。'),
        row(chip(models.localModelConfigured?'已配置':'未配置',models.localModelConfigured),chip(health.background?'后台任务已开启':'后台任务已关闭',health.background)))),
  ];
}
function fileData(file,limit) {
  if (!file || !file.size || file.size>limit) throw Error('BAD_MEDIA');
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve({mediaType:file.type==='audio/x-wav'?'audio/wav':file.type,data:reader.result.split(',')[1]});
    reader.onerror=()=>reject(Error('BAD_MEDIA'));reader.readAsDataURL(file);
  });
}
function player(blob,signal) {
  signal.throwIfAborted();
  const audio=h('audio','wide');
  const url=URL.createObjectURL(blob);
  audio.controls=true;audio.src=url;
  signal.addEventListener('abort',()=>{
    audio.pause();audio.removeAttribute('src');audio.load();URL.revokeObjectURL(url);
  },{once:true});
  return audio;
}
function voicePanel({log,bubble,empty,signal,lock}) {
  const panel=stack(),callId=crypto.randomUUID();
  let clip,recorder,recording,preview,last;
  const reset=()=>{
    recording?.abort();recording=null;recorder=null;
    clip=null;preview?.abort();preview=null;
    lock(false);
    if (signal.aborted) return;
    const file=input('选择标准语音录音');
    file.type='file';file.accept='.wav,audio/wav';
    file.onchange=()=>{
      if (!file.files[0]) return;
      if (file.files[0].size>1920044 || !/\.wav$/i.test(file.files[0].name)) {
        file.value='';return notice('请选择 60 秒以内的 WAV 录音。',true);
      }
      listen(file.files[0]);
    };
    panel.replaceChildren(row(small('开始录音',start),small('连续通话',handsFree),h('details','grow',h('summary','','使用录音文件'),file)),
      muted('最多 60 秒。发送前可试听或丢弃。文件请用单声道 16 kHz、16 位 PCM WAV。'));
  };
  const listen=blob=>{
    signal.throwIfAborted();
    last?.pause();
    clip=blob;
    preview=new AbortController();
    const audio=player(blob,AbortSignal.any([signal,preview.signal]));
    panel.replaceChildren(audio,row(button('发送语音',()=>{audio.pause();return submit();},'primary'),small('丢弃',reset)));
  };
  const stop=()=>{
    if (!recorder || signal.aborted) return;
    try {
      const result=recorder();
      recorder=null;
      if (result) listen(result);
    } catch(error) {reset();fault(error);}
  };
  async function start() {
    if (chatRequest) return notice('请先结束本轮回复。');
    last?.pause();
    lock(true);
    const controller=recording=new AbortController();
    const live=AbortSignal.any([controller.signal,signal]);
    panel.replaceChildren(row(chip('等待麦克风权限'),small('取消',reset)));
    const timer=chip('录音中 · 0 秒','warn');
    timer.setAttribute('role','status');
    try {
      const capture=await microphone(live,t=>{timer.textContent='录音中 · '+t+' 秒';},stop);
      live.throwIfAborted();
      recorder=capture;
      panel.replaceChildren(row(timer,small('结束录音',stop),small('丢弃',reset)));
    } catch(error) {
      if (controller===recording) reset();
      throw error;
    }
  }
  async function sendVoice(file,live) {
    const audio=await fileData(file,1920044);
    audio.mediaType='audio/wav';
    live.throwIfAborted();
    return call('/manage/voice',{requestId:crypto.randomUUID(),callId,audio},live);
  }
  function displayVoice(result,live,manual=false) {
    empty.remove();
    const reply=bubble(false,result.reply);
    log.append(bubble(true,result.transcript,'voice'),reply);
    let audio;
    if (result.audio) {
      const {data,mediaType}=result.audio;
      const blob=new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],{type:mediaType});
      audio=last=player(blob,live);
      if (manual) reply.append(last);
    } else reply.append(muted('语音合成不可用，本轮保留文字回复。'));
    log.scrollTop=log.scrollHeight;
    return audio;
  }
  async function handsFree() {
    if (chatRequest||recording || !await confirmChange('开启连续通话？停顿约 0.7 秒后自动提交这一段录音给已配置的语音和模型服务，并自动播放回复。请使用耳机，避免录入旁人。离开本页或通话满 15 分钟后自动关闭。')) return;
    if (signal.aborted||document.hidden||chatRequest||recording) return;
    last?.pause();
    lock(true);
    const controller=recording=new AbortController();
    const live=AbortSignal.any([signal,controller.signal]);
    const status=chip('等待麦克风权限','warn');
    status.setAttribute('role','status');
    const stop=message=>{
      if (recording!==controller || live.aborted) return;
      reset();
      if (message) notice(message);
    };
    const end=()=>stop('已挂断，麦克风已关闭。');
    panel.replaceChildren(row(status,small('挂断',end)));
    try {
      await conversation({signal:live,status:text=>{status.textContent=text;},
        submit:sendVoice,play:displayVoice,fail:fault,stop,
        controls:cancel=>panel.replaceChildren(row(status,small('打断本轮',cancel),small('挂断',end)),
          muted('连续收音中。停顿后自动发送，开口可打断。请在私密环境中使用耳机。'))});
    } catch(error) {
      if (live.aborted) return;
      reset();throw error;
    }
  }
  async function submit() {
    if (!clip || chatRequest) return notice('请先结束本轮回复。');
    const request=chatRequest=new AbortController();
    const live=AbortSignal.any([request.signal,signal]);
    const file=clip;
    preview?.abort();
    lock(true);
    panel.replaceChildren(row(chip('正在听取与回复…'),small('打断',()=>request.abort())));
    try {
      const result=await sendVoice(file,live);
      live.throwIfAborted();
      displayVoice(result,signal,true)?.play().catch(()=>{});
    } catch(error) {
      if (!signal.aborted && live.aborted) notice('已打断，请求不会自动重试。');
      throw error;
    } finally {
      if (request===chatRequest) chatRequest=undefined;
      reset();
    }
  }
  window.addEventListener('pagehide',reset,{signal});
  document.addEventListener('visibilitychange',()=>{
    if (document.hidden && recording && !clip) reset();
  },{signal});
  reset();
  return panel;
}

async function chat({sessions,models,speech,isolatedRole}) {
  const {signal}=pageLife;
  let locked=false;
  const history=await view('timeline');
  signal.throwIfAborted();
  const log=h('div','chat');
  const bubble=(mine,text,surface='web')=>h('div','bubble'+(mine?' mine':''),
    h('small','',mine?'我 · '+display(surface):isolatedRole??product),h('p','',text));
  for (const turn of history) log.append(bubble(true,turn.question,turn.surface),bubble(false,turn.answer));
  const empty=h('p','empty',models.localModelConfigured?'这是新会话。想从哪里聊起？':'尚未配置本地模型，请先检查模型设置。');
  if (!history.length) log.append(empty);
  const edit=input('输入消息，按 Enter 发送，Shift + Enter 换行','',true);edit.classList.add('compose');edit.maxLength=8192;
  const photo=input('选择图片');photo.type='file';photo.accept='image/jpeg,image/png,image/webp,image/gif';
  const stop=small('停止',()=>chatRequest?.abort());stop.hidden=true;
  const send=button('发送',async()=>{
    if (locked || chatRequest) return;
    const text=edit.value.trim();
    const file=photo.files[0];
    if (!text && !file) return;
    if (text.startsWith('/')) return notice('请到工具与状态页执行命令。',true);
    const image=file?await fileData(file,3145728):undefined;
    signal.throwIfAborted();
    if (locked || chatRequest) return;
    const request=chatRequest=new AbortController();
    empty.remove();
    const question=bubble(true,text+(image?'\n[本轮图片]':''));
    const pending=bubble(false,'正在回复…');
    edit.value='';photo.value='';stop.hidden=false;
    log.append(question,pending);log.scrollTop=log.scrollHeight;
    try {
      const result=await call('/manage/chat',{text,image,requestId:crypto.randomUUID()},request.signal);
      pending.replaceWith(bubble(false,result.reply||'（这一轮保持沉默）'));
    } catch(error) {
      pending.replaceWith(muted(request.signal.aborted?'本次请求已中止。':'回复未确认，请检查会话记录。'));
      if (!edit.value) edit.value=text;
      throw error;
    } finally {
      if (chatRequest===request) chatRequest=undefined;
      stop.hidden=true;log.scrollTop=log.scrollHeight;
    }
  },'primary');
  send.disabled=!models.localModelConfigured;
  edit.addEventListener('keydown',event=>{
    if (event.key==='Enter' && !event.shiftKey && !event.isComposing) {event.preventDefault();send.click();}
  });
  const name=input('新会话名称');
  const session=async(action,name)=>{
    if (locked || chatRequest) return notice('请先结束本轮对话。');
    if (!/^[\p{L}\p{N}_-]{1,40}$/u.test(name)) return notice('请使用不超过 40 字的名称，仅含文字、数字、下划线或短横线。',true);
    if (!await confirmChange(({new:'新建',switch:'切换到',archive:'归档'})[action]+'会话「'+display(name)+'」？')) return;
    const result=await cmd('/session '+action+' '+name,true);
    notice(result.reply);await show();
  };
  const buttons=sessions.items.map(s=>row(button(display(s.name)+(s.archived?' · 已归档':''),()=>session('switch',s.name),
    'grow '+(s.active?'selected':'')),s.active || s.archived || s.name==='main'?null:small('归档',()=>session('archive',s.name))));
  return [h('div','split',
    card(title('会话',chip(sessions.items.length)),h('div','stack tight scroll',...buttons),name,
      button('新建会话',()=>session('new',name.value.trim()))),
    card(title(display(sessions.active),chip('仅在此处回复')),log,edit,
      h('div','between',h('details','grow',h('summary','','附上一张图片'),photo),row(stop,send)),
      speech && models.localModelConfigured?voicePanel({log,bubble,empty,signal,lock:value=>{locked=value;send.disabled=value;}}):null,
      muted(limen?'图片只用于本轮。当前角色与命令行共用文字会话。':'图片只用于本轮。此处与其他主人入口共用文字会话。')))];
}

async function modeEditor(role) {
  const panel=stack();
  const target=select(role.modes,role.mode,'编辑模式的提示词');
  async function load() {
    const current=await view('preset',{mode:target.value});
    if (current.mode!==target.value) return;
    const edit=input('输入当前模式的附加提示词',current.body,true);
    edit.rows=5;edit.maxLength=6000;
    const write=async(action,restore)=>{
      const label=action==='save'?'保存':restore?'恢复第 '+restore+' 版':'恢复内置设置';
      if (!await confirmChange(label+'「'+display(current.mode)+'」提示词？下次对话生效。')) return;
      await change('preset',{action,mode:current.mode,body:edit.value,revision:current.revision,restore});
      await show();notice('提示词已更新。');
    };
    panel.replaceChildren(field('追加到角色卡后的指令',edit),
      row(button('保存提示词',()=>write('save'),'primary'),small('恢复内置',()=>write('restore',0))),
      details('内置内容',current.base||'无附加指令。'),
      list(current.backups.map(r=>item('第 '+r.revision+' 版 · '+fmt(r.at),r.body.slice(0,100)||'无附加指令',
        small('恢复',()=>write('restore',r.revision)))),'尚无历史版本。'));
  }
  target.onchange=()=>load().catch(fault);
  await load();
  return card(title('模式提示词'),row(target),panel);
}
async function roles() {
  const role=await view('role');
  let info=role;
  const cap=input('注入上限',role.maxInjectChars);
  Object.assign(cap,{type:'number',min:'1000',max:'20000',step:'1'});

  const name=input('角色名称'),body=input('角色卡正文','',true);
  body.rows=13;body.maxLength=65536;
  const rename=input('新的角色名称');
  const budget=card(title('角色卡字数上限'),cap,
    muted('按模式筛选章节后取前 1,000 到 20,000 字，保留角色卡全文。'),
    button('应用字数限制',async()=>{
      if (!cap.checkValidity() || !cap.value) return notice('请输入 1000 到 20000 之间的整数。',true);
      if (await confirmChange('下一轮开始最多使用 '+cap.value+' 字的角色卡内容？')) {
        await change('role',{action:'limit',name:Number(cap.value),revision:role.maxInjectChars});
        await show();notice('字数限制已更新。');
      }
    }));
  const controls=h('div','stack tight');
  const selected=select(info.items,info.active,'选择角色');
  if (!role.isolated) selected.append(Object.assign(h('option','','＋ 新建角色'),{value:''}));
  const switchMode=select(info.modes,info.mode,'模式');
  const save=async action=>{
    const value=name.value.trim();
    if (!value || value==='default') return notice('请使用新的角色名称。');
    const verb=({save:'保存',use:'切换为',rollback:'回滚',delete:'删除'})[action];
    if (!await confirmChange(verb+'角色「'+value+'」？')) return;
    await change('role',{action,name:value,body:body.value,revision:info.revision});
    await show();notice('角色已更新。');
  };
  function draw() {
    const base=info.name==='default';rename.value='';
    name.value=base?'默认角色':info.name;body.value=info.body;name.readOnly=!!info.name;body.readOnly=base;
    const actions=[];
    if (!base) actions.push(button('保存角色',()=>save('save'),'primary'));
    if (info.name && info.name!==info.active) actions.push(button('切换至此角色',async()=>{
      if (!base) return save('use');
      if (await confirmChange('切换回默认角色？')) {await change('role',{action:'use',name:'default'});await show();}
    }));
    if (info.canRollback) actions.push(button('回滚上一版',()=>save('rollback')));
    if (!base && info.name && info.name!==info.active) actions.push(button('删除角色',()=>save('delete'),'alert'));
    controls.replaceChildren(...[title('角色卡',chip(base?'只读':info.revision?'第 '+info.revision+' 版':'新建')),
      field('名称',name),field('内容',body),row(...actions),
      info.truncated?chip('当前预览已按上限截短','warn'):null,
      !role.isolated && !base && info.name?row(rename,small('重命名',async()=>{
        const next=rename.value.trim();
        if (next && await confirmChange('将「'+info.name+'」改为「'+next+'」？未保存的正文会丢失。')) {
          await change('role',{action:'rename',name:info.name,body:next,revision:info.revision});
          await show();notice('角色已更名。');
        }
      })):null,
      muted(base?'默认角色来自档案或本机配置。可在左侧选择新建角色。':'章节标题加 [v1] 或 [v2] 可指定仿真模式，未标记的章节共享。'),
      info.prompt?details('当前模式的提示词预览',info.prompt):null].filter(Boolean));
  }
  selected.onchange=async()=>{
    try {
      const chosen=selected.value;
      info=chosen?await view('role',{name:chosen}):{name:'',body:'',revision:0,active:info.active};
      draw();
    } catch(err){fault(err);}
  };
  draw();
  return [h('div','split',
    stack(card(title('当前角色'),chip(role.isolated?info.active:display(info.active)),
      role.isolated?muted('可直接编辑角色说明。新建或切换角色时，用 --role <名称> 重新启动。每个角色独立保存会话与记忆。'):field('浏览与编辑',selected)),card(title('会话模式'),switchMode,
      button('应用模式',async()=>{
        if (!await confirmChange('将当前会话切换到「'+display(switchMode.value)+'」模式？')) return;
        await change('role',{action:'mode',name:switchMode.value});await show();notice('模式已切换。');
      })),budget),stack(card(controls),await modeEditor(role)))];
}
async function memory(data) {
  const signal=pageLife.signal;
  const state=await view('memory');
  const note=input('希望 '+(data.isolatedRole??product)+' 记住的事'),query=input('搜索对话和笔记'),found=h('pre','');
  const search=async()=>{
    if (!query.value.trim()) return;
    const result=await cmd('/recall '+query.value.trim());found.textContent=result.reply;
  };
  const notes=state.records??state.notes.map(text=>({text}));
  const entries=notes.map(({text,id,revision,role,source})=>item(text,source??'',small('移除',async()=>{
    if (await confirmChange('移除这条笔记？\n'+text)) {
      await change('remove-note',state.records?{role,id,revision}:{note:text});
      await show();
    }
  })));
  return [grid(card(title('回忆',chip(state.recall?'历史可用':'历史已停用',state.recall)),
    row(query,button('查找',search,'primary')),found,
    muted(data.profile.migrated?'已载入迁移档案，共 '+state.cards+' 条记忆卡。':'正在使用本机独立档案。')),
    card(title('记下一件事'),note,row(button('加入笔记',async()=>{
      if (!note.value.trim() || note.value.length>500) return notice('请输入 1 到 500 个字。',true);
      if (await confirmChange('保存为笔记？\n'+note.value)) {await cmd('/remember '+note.value,true);await show();}
    },'primary')))),
    card(title('最近笔记',chip(entries.length)),list(entries,'还没有笔记。')),
    ...await memories(ui,data,signal),
    card(title(limen?'清除当前角色的内容':'清除主人上下文'),muted(limen?
      '清除当前角色的说明、模式提示词、会话内容和笔记。其他角色不受影响。':
      '清除当前主人所有会话、角色和笔记，重置相关插件记忆并停用历史召回。原始迁移档案和私人日记会保留。'),
      row(button('清除上下文',async()=>{
        if (!await confirmChange(limen?'清空当前角色的说明、会话内容和笔记？无法撤销。':'将清除所有主人会话的本机上下文，无法撤销。继续吗？')) return;
        await cmd('/forget',true);await show();
      },'alert')))];
}

function actionsPanel(name,entries,info='') {
  const output=h('pre','');
  return card(title(name),info?muted(info):null,
    row(...entries.map(([name,text])=>small(name,()=>execute(text,output)))),output);
}
async function diary(data) {
  if(!active(data,'diary-dream')) return [unavailable('日记和梦境','diary-dream')];
  const [entries,dream]=await Promise.all([call('/manage/diary',{}),api('dream/status')]);
  const query=input('按内容搜索'),index=h('div','scroll'),entry=h('div','sheet prose','选择左侧日记阅读。');
  function listEntries(entries) {
    index.replaceChildren(list(entries.map(r=>item(r.date+' '+(r.time??''),r.preview,small('阅读',async()=>{
      const detail=await call('/manage/diary',{id:r.id});entry.textContent=detail?.body??'无法读取此条日记。';
    }))), '尚无符合条件的日记。'));
  }
  listEntries(entries);
  const out=h('pre',''),id=input('候选记忆编号');
  const run=async(kind,params={})=>{
    if (!await confirmChange('运行「'+display(kind)+'」？将按当前档案和模型预算执行。')) return;
    out.textContent='正在运行…';
    try {out.textContent=JSON.stringify(await api(kind==='diary'?'diary/trigger':'dream/run',params),null,2);}
    catch(err){out.textContent='当前无法执行，可能尚无可用的对话资料。';throw err;}
  };
  return [card(title('私人日记'),row(query,small('搜索',async()=>listEntries(await call('/manage/diary',{query:query.value})))),
    h('div','split',index,entry)),
    grid(card(title('夜间整理',chip(dream.available?'已开启':'未开启',dream.available)),
      row(small('生成日记',()=>run('diary')),small('预演梦境',()=>run('dream',{dryRun:true})),small('运行梦境',()=>run('dream'))),
      list(data.routines.map(r=>item(display(r.kind),r.day,chip(display(r.state)))),'暂无运行记录。'),details('日程与状态',dream.status)),
      card(title('记忆审核'),row(small('查看候选',()=>execute('/dream list',out))),id,
        row(small('确认加入',()=>execute('/dream approve '+id.value,out)),small('驳回',()=>execute('/dream reject '+id.value,out))),out))];
}
function unavailable(titleText,id) {
  return card(title(titleText),muted('此功能需要启用 '+id+' 模块。'),row(link('前往插件页','plugins')));
}
function world(data) {
  const s=data.profile.life;
  if (!s) return [unavailable('生活世界','LifeSim')];
  const metrics=Object.entries({energy:'精力',hunger:'饥饿',hygiene:'清洁',sleepiness:'困意'}).map(([key,label])=>{
    const bar=h('progress','');bar.max=100;bar.value=Number(s[key])||0;
    return card(title(label),bar,h('strong','',String(Math.round(bar.value))+' / 100'));
  });
  return [card(title('当前生活',chip(s.frozen?'只读快照':'运行中')),row(chip(display(s.zone)),chip(display(s.activity))),
    details('查看完整状态',s)),h('div','stats',...metrics),
    grid(actionsPanel('日常与出行',[['所在位置','/world where'],['最近片段','/world moments'],['习惯','/world habits'],['可去城市','/world cities'],['模拟行程','/travel']]),
    actionsPanel('家与物品',[['房间','/home view'],['衣橱','/home wardrobe'],['虚拟钱包','/home wallet'],['虚拟商店','/home shop']])),
    commandBox('/world','安排活动或行程','生活操作只会影响当前模拟世界。')];
}
function commandBox(defaultText='/help',label='主人命令',intro='仅执行已授权的命令。会改变数据的操作需要单独确认。') {
  const edit=input('输入以 / 开头的命令',defaultText),out=h('pre','');
  const send=button('执行',()=>execute(edit.value.trim(),out),'primary');
  edit.onkeydown=e=>{if (e.key==='Enter' && !e.isComposing) send.click();};
  return card(title(label),muted(intro),row(edit,send),out);
}
async function tasks(data) {
  const actions=actionsPanel('整理与训练',[['训练状态','/train status'],['表达草稿','/persona show'],['约定','/promise list']]);
  const output=h('pre','');
  const wish=input('整理说明，不含私人标识或第三方对话');
  const kind=select([['tag','标注'],['dedupe','去重'],['digest','摘要'],['extract','提取'],['diary','日记整理']],'tag','整理类型');
  const work=active(data,'local-work')?card(title('本地整理'),muted('提交后进入意向队列。只生成供审核的草稿。'),kind,wish,
    row(small('查询状态',async()=>{output.textContent=JSON.stringify(await api('socialV2/local-work/status'),null,2);}),
      small('提交意向',async()=>{
        if (wish.value.trim() && await confirmChange('将这条意向加入后台队列？')) {
          const result=await api('socialV2/local-work/wish',{kind:kind.value,note:wish.value});
          output.textContent=result.note;wish.value='';
        }
      })),output):unavailable('本地整理','local-work');
  if (!active(data,'tasks')) return [grid(actions,work),unavailable('任务与提醒','tasks')];
  const status=await view('tasks');
  const name=input('任务名称'),when=input('提醒时间');when.type='datetime-local';
  const refresh=async text=>{
    if (!await confirmChange('执行任务操作？\n'+text)) return;
    const result=await cmd(text,true);await show();notice(result.reply);
  };
  return [card(title('新建任务'),row(name,when,button('添加',async()=>{
    if (!name.value.trim()) return;
    const date=when.value?new Date(when.value).toISOString():'';
    await refresh((date?'/remind '+date:'/task add')+' '+name.value.trim());
  },'primary')),muted('留空时间时仅记录待办。提醒时间按浏览器所在时区输入。')),
    card(title('我的任务',chip(status.filter(t=>['pending','due'].includes(t.state)).length+' 项待办')),
      list(status.map(t=>item(t.title,t.due?'提醒 · '+fmt(t.due)+(t.daily?' · 每日':'')+(['unknown','reserved'].includes(t.delivery)?' · 通知待核对':''):'待办',chip(display(t.state),t.state==='pending'),
        ['pending','due'].includes(t.state)?small('完成',()=>refresh('/task done '+t.id)):null,
        ['pending','due'].includes(t.state)?small('取消',()=>refresh('/task cancel '+t.id)):null)),'还没有任务。')),
    grid(actions,work),commandBox('/task list','管理任务')];
}
const ui={h,stack,row,grid,muted,chip,card,title,details,list,item,field,fmt,notice,button,small,
  input,select,confirmChange,view,change,call,show,fileData,commandBox,active,cmd,execute,display,unavailable,link};
async function files(data) {
  if (!active(data,'workspace')) return [unavailable('文件工作区','workspace')];
  if (!data.health.plugins) return [unavailable('文件管理','pluginCommands')];
  const signal=pageLife.signal;
  const video=active(data,'perception') && (await view('metrics')).hooks.perception?.videoTools;
  return filesPage(ui,{video,signal});
}

async function media(data) {
  const alive=active(data,'voice');
  const [packs,images]=await Promise.all([alive?api('voice/packs').catch(()=>null):null,view('album')]);
  const output=h('div','stack tight');
  const text=input('试听内容','你好，欢迎回来。');
  const edit=input('描述想拍的画面'),result=h('pre','');
  const update=async(key,params,message)=>{
    if (!await confirmChange(message)) return;
    await api('voice/packs/'+key,params);
    await show();notice('声音设置已更新。');
  };
  const inspect=async p=>{
    const info=await api('voice/packs/import-inspect',{id:p.id});
    const message='导入「'+p.name+'」的离线数据？\\n'+info.files+' 个文件，共 '+
      (info.bytes/1048576).toFixed(1)+' MB。\\nSHA-256  '+info.sha256+'\\n现有选择将备份一次。';
    if (!await confirmChange(message)) {await api('voice/packs/import-cancel',{});return;}
    await api('voice/packs/import',{id:p.id,code:info.code});
    await show();notice('已校验并导入。可随时移除暂存副本。');
  };
  const use=async(p,key,label)=>{
    if (key==='import') return inspect(p);
    if (key!=='sample') return update(key,{id:p.id},label+'声音「'+p.name+'」？');
    if (!await confirmChange('试听「'+p.name+'」并计入用量？')) return;
    const info=await api('voice/packs/sample',{id:p.id,text:text.value});
    const file=new Blob([Uint8Array.from(atob(info.audio),c=>c.charCodeAt(0))],{type:info.mime});
    output.replaceChildren(player(file,pageLife.signal));
  };
  const voice=alive?card(title('声音管理',chip(packs?.running?'运行中':'未启动',!!packs?.running)),
    list((packs?.packs??[]).map(p=>{
      const actions=p.installed?p.active?p.running?[['sample','试听'],['stop','停止']]:[['start','启动'],['remove','移除']]:
        [['activate','启用'],['remove','移除']]:p.offline?p.staged?[['import','检查并导入']]:[]:[['install','安装']];
      const buttons=actions.map(([k,label])=>small(label,()=>use(p,k,label)));
      if (p.offline&&p.staged) buttons.push(small('移除暂存',()=>update('import-delete-source',
        {id:p.id,sha256:p.sha256},'删除「'+p.name+'」的暂存副本？原始模型与已安装副本会保留。')));
      const row=item(p.name,p.protocol+' · 已用 '+p.chars+' / '+p.limit+' 字'+
        (!p.installed&&p.offline&&!p.staged?' · 请用 stage-voice 暂存':''),...buttons);
      if (!p.installed) return row;
      const limit=input(p.name+'每日字数上限',String(p.limit));limit.type='number';limit.min=0;limit.max=p.maximum;
      return h('div','stack tight',row,h('div','row',limit,small('保存限额',async()=>{
        const dailyChars=limit.valueAsNumber;
        if (!Number.isInteger(dailyChars)||dailyChars<0||dailyChars>p.maximum) return notice('请输入 0 到 '+p.maximum+' 之间的整数。');
        await update('cloud-config',{id:p.id,dailyChars},'将「'+p.name+'」的每日用量上限设为 '+dailyChars+' 字？');
      })));
    }),'暂无已声明的声音包。'),text,output,
    packs?.hasBackup&&h('div','row',
      !packs.running&&small('恢复声音备份',()=>update('restore',{},'恢复上一次安装清单和选择？恢复后需手动启动。')),
      small('删除声音备份',()=>update('import-delete-backup',{},'删除声音备份后无法撤销上一次安装变更。确定删除？'))),
    ...(packs?.unused??[]).map(sha256=>item('未使用的模型',sha256.slice(0,12),
      small('清理文件',()=>update('clean',{sha256},'永久清理已卸载且无备份引用的副本？\\n'+sha256)))),
    link('查看工具状态','tools')):unavailable('声音管理','voice');
  const art=h('div','stack tight');
  const preview=async id=>{
    const file=await view('image',{id});
    if (!file) return notice('图片已移除。');
    const img=h('img','thumbnail');img.alt=file.preview;
    img.src='data:image/'+(file.bytes.startsWith('/9j/')?'jpeg':file.bytes.startsWith('UklG')?'webp':'png')+';base64,'+file.bytes;
    art.replaceChildren(img,muted(file.preview));
  };
  const album=card(title('私人相册',chip(images.length+' 张')),art,list(images.map(entry=>item(entry.preview,fmt(entry.at),small('查看',()=>preview(entry.id)))),'还没有保存在本机的图片。'));
  const take=card(title('生成照片'),muted('先查看场景描述，确认后才会调用本地出图服务。'),edit,
    row(small('预览场景',async()=>{
      if (!edit.value.trim()) return;
      const draft=await cmd('/selfie '+edit.value.trim(),true);
      result.textContent=draft.reply;
      const code=draft.reply.match(/confirm ([a-f0-9]{12})/)?.[1];
      if (code && await confirmChange(draft.reply+'\n确认生成这张照片？')) {
        const response=await cmd('/selfie confirm '+code,true);await show();notice(response.reply);
      }
    })),result);
  const file=input('本地图片或标准 WAV 录音');file.type='file';file.accept='image/png,image/jpeg,image/webp,audio/wav';
  const answer=h('pre','');
  const recognize=card(title('图片与语音识别'),muted('图片最大 3 MB。WAV 使用 16 kHz、16 位单声道，最长 60 秒。'),file,row(small('识别内容',async()=>{
    const selected=file.files[0];
    if (!selected) return notice('请先选择文件。');
    const data=await fileData(selected,3145728);
    const response=await call('/manage/media',{[data.mediaType.startsWith('audio/')?'audio':'image']:data});
    answer.textContent=response.items.map(i=>i.text).join('\n');
  })),answer);
  const cards=[grid(voice,recognize),grid(album,active(data,'selfie')?take:unavailable('生成照片','selfie'))];
  if (alive) cards.push(await voicePolicyPanel(ui,pageLife.signal));
  if (active(data,'stickers')&&data.health.plugins) cards.push(await stickerPanel(ui,pageLife.signal));
  const drawing=active(data,'selfie')?await view('visual'):null;
  if (drawing) {
    const states={waiting:'等待领取',claimed:'生成中',done:'已完成',failed:'失败',cancelled:'已撤销',expired:'已过期',interrupted:'已中断'};
    cards.push(card(title('绘图队列',chip(drawing.connected?'工作端在线':'等待工作端',drawing.connected)),
      muted('工作端只能领取已确认的场景。中断后需要重新预览和授权。'),
      list(drawing.jobs.map(job=>item(job.id,states[job.state]+' · '+fmt(job.updated),
        ['waiting','claimed'].includes(job.state)&&small('撤销任务',async()=>{
          if (!await confirmChange('撤销这次绘图任务？若已开始生成，可能仍会计费。')) return;
          const response=await cmd('/selfie cancel '+job.id,true);
          await show();notice(response.reply);
        }))), '没有绘图任务。')));
  }
  if (active(data,'wake-call') && data.health.plugins) {
    const status=await cmd('/wake status');
    const clock=input('叫醒时间','07:30');clock.type='time';
    const repeat=select([['once','仅一次'],['daily','每天']],null,'重复方式');
    const zone=input('时区，如 Asia/Shanghai');
    const update=async(action,question)=>{
      if (!await confirmChange(question)) return;
      const result=await cmd('/wake '+action,true);
      await show();notice(result.reply);
    };
    cards.push(card(title('叫醒来电'),h('pre','text-view',status.reply),
      muted('时间按闹钟所在时区计算。设备需要同步日程与录音，保存日程不保证手机已收到。'),
      row(clock,repeat,button('设置叫醒',async()=>{
        if (clock.value) await update(clock.value+' '+repeat.value,'设置「'+clock.value+'」'+(repeat.value==='daily'?'每天':'一次')+'叫醒？');
      },'primary')),
      row(zone,small('更改时区',()=>update('tz '+zone.value.trim(),'将叫醒时区改为「'+zone.value.trim()+'」？'))),
      row(small('取消单次',()=>update('cancel once','取消单次叫醒？')),
        small('取消每日',()=>update('cancel daily','取消每日叫醒？')))));
  }
  return cards;
}
function plugins(data) {
  const states=[['all','全部状态'],['active','运行中'],['disabled','已关闭'],['bad','异常']];
  const filter=select(states,'all','按状态筛选'),search=input('搜索插件名称或编号');
  const roster=h('div','');
  function draw(){
    const items=data.status.plugins.filter(p=>{
      const value=search.value.toLowerCase();
      return (p.name+p.id).toLowerCase().includes(value) && (filter.value==='all' || p.state===filter.value ||
        filter.value==='bad' && !['active','disabled','stopped'].includes(p.state));
    }).map(p=>{
      const enabled=p.state==='active',allowed=data.health.controls && data.authorized.includes(p.id);
      const state=chip(display(p.state),enabled || (p.reason && !['disabled','stopped'].includes(p.state)?'warn':false));
      const run=async(action,label)=>{
        if (await confirmChange(label+'「'+p.name+'」？将改变当前运行状态。')) {
          const r=await cmd('/plugin '+action+' '+p.id,true);await show();notice(r.reply);
        }
      };
      const meta=h('div','meta',h('strong','',p.name),h('small','',p.id+' · v'+p.version+' · 定时器 '+p.timers+' · 错误 '+p.faults));
      const controls=allowed?[enabled?small('重启',()=>run('restart','重启')):null,small(enabled?'停用':'启动',()=>run(enabled?'stop':'start',enabled?'停用':'启动'))]:[];
      if (p.reason && !enabled && p.reason!=='enabled=false') meta.append(h('small','',p.reason));
      return h('div','item between',meta,row(state,...controls));
    });
    roster.replaceChildren(list(items,'没有符合条件的插件。'));
  }
  filter.onchange=draw;search.oninput=draw;draw();
  return [card(title('模块清单',chip(data.status.activeCount+' 个运行中')),row(search,filter),
    muted(data.health.controls?'只能控制配置已授权的模块。启动、停用和重启只影响本次运行。':'当前只允许查看插件状态。'),
    roster,details('组件与权限',data.status.plugins.map(({id,capabilities})=>({id,capabilities}))))];
}
async function modelShares(ids) {
  if (!ids || ids.length<2) return null;
  const {targets,rules}=await view('model-shares');
  const labels=[['group','全部群聊'],['private','全部访客私聊'],...targets.map(key=>[key,key])];
  const names=new Map(labels);
  const target=select(labels,'group','比例适用范围');
  const a=select(ids,ids[0],'模型 A');
  const b=select(ids,ids[1],'模型 B');
  const pct=input('模型 A 的百分比','50');
  pct.type='number';pct.min='0';pct.max='100';pct.step='1';
  const split=muted('');
  function update() {
    const n=pct.valueAsNumber;
    split.textContent=!Number.isInteger(n)||n<0||n>100?'请选择 0 到 100 的整数。':a.value===b.value?
      '请选择两个不同的模型。':a.value+' '+n+'% · '+b.value+' '+(100-n)+'%';
  }
  function load() {
    const rule=rules.find(r=>r.target===target.value);
    a.value=rule?.a??ids[0];b.value=rule?.b??ids[1];pct.value=rule?.percent??50;update();
  }
  target.onchange=load;a.onchange=update;b.onchange=update;pct.oninput=update;load();
  async function save(reset) {
    const key=target.value;
    if (!reset && (!Number.isInteger(pct.valueAsNumber)||!pct.validity.valid||a.value===b.value)) return update();
    const setting=reset?'移除该范围的比例规则':split.textContent;
    if (!await confirmChange('为「'+names.get(key)+'」'+(reset?'':'设置首选比例 ')+setting+'？')) return;
    const value=reset?'reset':[pct.valueAsNumber,a.value,b.value].join(' ');
    const result=await cmd('/weight '+key+' '+value,true);
    await show();notice(result.reply);
  }
  return card(title('访客模型比例'),muted('指定会话优先于类别。比例只分配首选模型，故障时可能改用另一项。0% 的模型不会接收请求。'),
    field('适用范围',target),grid(field('模型 A',a),field('模型 B',b)),field('模型 A 的百分比',pct),split,
    row(small('保存比例',()=>save(false)),small('移除比例',()=>save(true))),
    list(rules.map(r=>item(names.get(r.target),r.a+' '+r.percent+'% · '+r.b+' '+(100-r.percent)+'%')),
      '还没有单独的比例规则，按访客路由顺序使用。'));
}

async function models(data) {
  const routing=data.models.routing;
  if (!routing) return [card(title('本机推理',chip(data.models.localModelConfigured?'已配置':'未配置',data.models.localModelConfigured)),
    muted(data.models.localModelConfigured?'当前使用单一模型接口。用量与优先级需要启用路由。':'可在本机档案配置托管模型，或接入本机推理接口。'),
    muted('模型、地址和服务凭据由本机配置管理。')),await accounting(ui)];
  const usage=routing.usage,spent=usage.reduce((a,x)=>a+x.tokens,0),requests=usage.reduce((a,x)=>a+x.requests,0);
  const providers=routing.providers.map(p=>item(p.id,'并发 '+p.pending+' · 连续错误 '+p.failures,
    chip(p.retryAt>Date.now()?'冷却至 '+fmt(p.retryAt):'可调度',!(p.retryAt>Date.now()))));
  const routes=Object.entries(routing.routes).map(([scene,ids])=>{
    const selectId=select(ids,ids[0],'优先模型');
    async function set(id) {
      if (await confirmChange('调整本次进程「'+display(scene)+'」场景的首选模型？')) {
        const r=await cmd('/model '+scene+' '+id,true);await show();notice(r.reply);
      }
    }
    const pin=routing.pins?.[scene];
    const strengths={none:'关闭',minimal:'最少',low:'低',medium:'中',high:'高',xhigh:'最高'};
    const slot=stack();
    let effort;
    function choose() {
      const values=routing.providers.find(p=>p.id===selectId.value)?.efforts??[];
      effort=select([['','提供方默认'],...values.map(v=>[v,strengths[v]])],pin?.id===selectId.value?pin.effort??'':'',display(scene)+'推理档位');
      slot.replaceChildren(...(values.length?[effort]:[]));
    }
    choose();selectId.onchange=choose;
    const save=async reset=>{
      if (!await confirmChange((reset?'恢复默认顺序':'保存模型选择')+'，适用于「'+display(scene)+'」，重启后仍有效？')) return;
      const request=reset?'/model default '+scene:['/model pin',scene,selectId.value,effort.value].join(' ').trim();
      const result=await cmd(request,true);await show();notice(result.reply);
    };
    return stack(item(display(scene),ids.join(' → '),chip(pin?'已固定 '+pin.id:'跟随配置',!!pin)),
      row(selectId,slot),row(small('临时优先',()=>set(selectId.value)),small('固定选择',()=>save(false)),
      small('跟随默认',()=>save(true))));

  });
  return [h('div','stats',stat('本机模型',providers.length,'配置数量','models'),
    stat('今日请求',requests,routing.day+' UTC','chat'),stat('已记用量',spent.toLocaleString(),'Token','tools'),
    stat('每日上限',routing.dailyTokens?.toLocaleString()??'未设限','Token','settings')),
    grid(card(title('模型状态'),list(providers),routing.managed?details('托管进程',routing.managed):null),
      card(title('路由优先级'),list(routes))),
    ...(routing.routes.guest?.length>=2?[await modelShares(routing.routes.guest)]:[]),
    card(title('用量明细'),list(usage.map(u=>item(u.provider+' · '+display(u.purpose),u.requests+' 次请求 · 预留 '+u.reserved+' Token',
      chip(u.tokens+' Token'))),'本日尚无使用记录。')),await accounting(ui)];
}
async function tools(data) {
  const [info,help,alerts]=await Promise.all([view('metrics'),view('help'),view('notices')]);
  const action=(r,what,label)=>small(label,async()=>{
    if (!await confirmChange(label+'「'+r.code+'」？仅调整提醒，不会解除限制。')) return;
    await change('notice',{code:r.code,action:what});await show();
  });
  const render=r=>item(r.body,[r.code,fmt(r.last),r.total+' 次'].join(' · '),
    !r.muted&&!r.seen?action(r,'ack','标为已查看'):null,r.muted?action(r,'unmute','恢复提醒'):action(r,'mute','静音'));
  const open=alerts.filter(r=>!r.muted&&!r.seen),archived=alerts.filter(r=>r.muted||r.seen);
  const history=await view('versions');
  const first=history[0];
  const search=input('检索本机能力');search.maxLength=80;
  const scope=select([['all','全部范围'],['verified','本机验证'],['testing','适配与替代']],'all','验证范围');
  const release=stack();
  const refresh=async()=>{
    const result=await view('updates',{query:search.value,status:scope.value,limit:60});
    const caps=result.capabilities;
    const lines=[...caps.verified??[],...caps.testing??[]].map(x=>item(x.name,x.summary+' · '+x.limitations.join(' '),
      chip(x.status==='verified'?'本机验证':'范围受限',x.status==='verified')));
    release.replaceChildren(list(lines,'没有匹配的已启用能力。'));
  };
  await refresh();
  const labels={first:'首次载入',upgrade:'升级',rollback:'回退',revision:'修订'};
  const versions=card(title('独立版 '+first.version,chip(labels[first.change])),muted(first.build),
    muted('只列出本机当前启用的能力。部分操作还需要专门授权、模型、设备或外部账号。'),
    details('版本变化',history.map(r=>fmt(r.at)+' · '+labels[r.change]+' · '+r.build).join('\n')),
    row(scope,search,small('查询版本能力',refresh)),release);
  return [commandBox(),grid(
    card(title('主人命令',chip(help.commands.length+' 组')),muted('可从以下命令开始。涉及账号授权或直接外发的操作只在主人私聊开放。'),
      h('p','prose',help.commands.map(x=>'/'+x.cmd).join('　')),
      details('已加载模块的帮助',help.sections.flatMap(s=>[s.title,...s.lines,'']).join('\n'))),
    card(title('本机诊断'),item('当前身份',data.health.identity),item('活动队列',data.health.queue+' 项'),
      item('模块路由',info.routes.length+' 条'),item('背景任务',data.health.background?'开启':'关闭'),
      details('模块指标',info.hooks),details('已登记的插件工具',info.tools),details('接口清单',info.routes))),
    card(title('本机提醒',chip(open.length+' 项未读')),muted('同类提醒十分钟内合并。静音仅影响提醒显示。'),
      list(open.map(render),'当前没有未读提醒。'),h('details','',h('summary','','已查看和已静音 · '+archived.length),
        list(archived.map(render),'暂无归档。'))),
    card(title('最近事件'),list(data.health.lastErrors.map(e=>item(e.code,fmt(e.at))),'本次运行尚无错误记录。')),versions];
}
const settingTitles={
  pluginCommands:'插件命令',pluginControl:'运行时插件管理',life:'生活模拟',evolution:'成长与记忆演化',enabled:'启动时启用',
  dailyLimit:'每日上限',intervalMs:'执行间隔（毫秒）',idleMinutes:'空闲分钟',maxChars:'最大字符数',style:'自然表达风格',
  historyLimit:'历史记录上限',maxTranscript:'文本记录上限',pendingTtlMs:'待处理有效期（毫秒）',
  maxRunsPerDay:'每日最多运行次数',maxMinutesPerDay:'每日最多运行分钟',maxCallsPerDay:'每日最多调用次数',
  maxPromptChars:'提示字数上限',maxOutputTokens:'输出 Token 上限',maxCallSeconds:'单次时限（秒）',startHour:'开始小时',
  endHour:'结束小时',windowStart:'开始时间',windowEnd:'结束时间',idleWatch:'空闲检测',sampleLimit:'样本数量上限',
  cooldownMinutes:'冷却分钟',callTimeoutMs:'通话响应时限（毫秒）',replyMode:'回复模式',checkEveryMs:'检查间隔（毫秒）',
  initialCheckDelayMs:'初次检查延时（毫秒）',quietStart:'静默开始',quietEnd:'静默结束',limit:'容量上限',
};
async function settings(data) {
  const settings=await call('/manage/settings');
  const groups=new Map(),changes=new Map();
  async function reopen(clear) {
    const route=clear?'/api/workspace/reset':'/api/restart';
    const prompt=clear?'将当前会话归档并重开独立服务？历史、长期记忆、发送回执和已确认的计划保留。':'重开当前独立服务并载入已保存的设置？';
    if (changes.size) return notice('请先保存设置或放弃更改。');
    const {code}=(await call(route,{})).data;
    if (!await confirmChange(prompt+' 临时提案和连接将结束。')) return;
    await call(route,{code,confirm:true});
    notice('已受理。请等待服务就绪后刷新。');
  }
  const commit=async restore=>{
    if (!restore && !changes.size) return notice('尚未修改设置。');
    if (!await confirmChange(restore?'恢复上一个配置文件？下次启动生效。':'将 '+changes.size+' 项设置保存到本机？下次启动生效。')) return;
    await call('/manage/configure',{confirm:true,revision:settings.revision,changes:[...changes.values()],restore});
    await show();notice(restore?'已恢复上一个配置。':'配置已保存。');
  };
  for (const f of settings.fields) {
    const name=f.plugin??'system';
    if (!groups.has(name)) groups.set(name,[]);
    const label=settingTitles[f.key]??f.key;
    const toggle=f.type==='boolean',numeric=['number','integer'].includes(f.type);
    const edit=f.choices?select(f.choices,f.value,label):input('使用默认值',f.value);
    if (toggle) {edit.type='checkbox';edit.checked=f.value===true;}
    if (numeric) {
      edit.type='number';
      if (f.min!==undefined) edit.min=f.min;
      if (f.max!==undefined) edit.max=f.max;
      edit.step=f.type==='integer'?'1':'any';
    }
    edit.disabled=!settings.writable;
    const key=name+'/'+f.key;
    edit.oninput=()=>{
      const value=toggle?edit.checked:numeric?Number(edit.value):edit.value;
      if (value===f.value || !toggle && !edit.value) changes.delete(key);
      else changes.set(key,{plugin:f.plugin,key:f.key,value});
    };
    groups.get(name).push(toggle?h('label','toggle',edit,label):field(label,edit));
  }
  const names=Object.fromEntries(data.status.plugins.map(p=>[p.id,p.name]));
  return [card(title('本机配置',chip(settings.writable?'可编辑':'只读',settings.writable)),
    muted(settings.changed?'配置已变更。需在本机重新启动独立进程后生效。':'仅展示常用运行选项。账号、凭据、外部授权、模型路径和服务地址由本机文件管理。'),
    settings.writable?row(button('保存设置',()=>commit(false),'primary'),settings.canRestore?button('恢复上一版',()=>commit(true)):null):null),
    ...(settings.maintenance?[card(title('本机维护'),
      muted('操作仅影响当前独立服务。会话归档保留历史、记忆和已确认的计划。'),
      row(button('重开服务',()=>reopen(false)),button('归档并重开',()=>reopen(true))))]:[]),
    ...await accessControls(ui,settings),
    grid(...[...groups].map(([id,entries])=>card(title(id==='system'?'通用':names[id]??id),...entries)))];
}
$('access').addEventListener('submit',async e=>{
  e.preventDefault();
  const btn=e.currentTarget.querySelector('button');
  btn.disabled=true;token=$('token').value.trim();$('token').value='';
  $('login-error').textContent='';
  try {
    overview=await call('/manage/overview');
    $('gate').hidden=true;$('shell').hidden=false;
    await show('home',true);
  } catch(error) {
    token='';$('login-error').textContent=error.message==='UNAUTHORIZED'?'令牌无效，请重新输入。':'连接失败，请确认本机服务正在运行。';
    $('token').focus();
  } finally {btn.disabled=false;}
});
$('refresh').onclick=()=>show();
$('logout').onclick=logout;
window.addEventListener('pagehide',()=>logout());
nav();
