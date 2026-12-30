import {classify} from '../runtime/operator.mjs';
import {safeText} from '../sensitive.js';

// Only translate explicit shortcuts. The canonical command still passes the
// owner's plugin, confirmation, request and per-operation authorization checks.
const shortcuts=new Map(Object.entries({
  菜单:'help',指令:'help',pause:'activity pause',resume:'activity resume',
  pending:'qq requests',friends:'qq contacts private',groups:'qq contacts group',
  家:'home view',home:'home view',房间:'home view','家 钱包':'home wallet','房间 钱包':'home wallet',
  '电脑 应用':'pc applications','电脑 状态':'pc status','电脑 任务 状态':'pc status','电脑 任务 暂停':'pc pause','电脑 任务 终止':'pc cancel',
  '电脑 关机':'pc power shutdown','电脑 重启':'pc power restart',
  '电脑 桌宠 开':'pc open_app pet','电脑 桌宠 关':'pc close_app pet',
  '电脑 取消':'pc cancel','电脑 遥控 关':'pc pause','电脑 遥控 读':'pc begin read 本机只读任务',
}));
const aliases=new Map(Object.entries({闹钟:'wake',gmail:'mail',gsv:'tts',模型:'model',切换模型:'model',训练:'train',模型审批:'train',
  叫醒:'wake',邮件:'mail',电脑:'pc',家:'home',房间:'home'}));
const subcommands={
  wake:{状态:'status',取消:'cancel',关闭:'cancel',时区:'tz'},
  mail:{状态:'status',草稿:'drafts',预览:'preview',丢弃:'discard'},
  tts:{状态:'status',开启:'on',关闭:'off'},
  train:{状态:'status',检查:'check',通过:'approve',拒绝:'reject'},
  home:{钱包:'wallet',查看:'view',储蓄:'savings'},
  pc:{状态:'status',确认:'confirm',撤销:'discard'},
};
const reports=new Map([
  ['health',core=>{
    const {uptime,queue,stopping,identity,active,background}=core.owner.view('health');
    return {uptime,queue,stopping,identity,active,background};
  }],
  ['version',core=>core.reads['/api/socialV2/owner/version']()],
  ['cost',core=>core.owner.view('usage')],
  ['warnings',core=>core.owner.view('notices').slice(0,12).map(({code,last,total})=>({code,last,total}))],
  ['logs',core=>core.owner.view('audit').slice(0,12).map(({operation,source,outcome,at})=>({operation,source,outcome,at}))],
]);
function translate(value) {
  if (typeof value!=='string'||value.length>8192||!value.startsWith('/')||/[\x00-\x1f\x7f]/u.test(value)) return null;
  const parts=value.trim().slice(1).split(/\s+/);
  const input=parts.join(' ');
  if (shortcuts.has(input)) return '/'+shortcuts.get(input);
  const name=aliases.get(parts[0])??parts[0].toLowerCase();
  parts[0]=name;
  if (['gift','赠送'].includes(name)) return parts.length===2&&/^[1-9]\d{0,3}$/.test(parts[1])&&Number(parts[1])<=2000?'/home grant '+parts[1]:null;
  if (name==='pc' && parts[1]==='保活' && parts.length===4 && ['开','关'].includes(parts[2]))
    return '/pc '+(parts[2]==='开'?'watch_app ':'unwatch_app ')+parts[3];
  if (name==='pc' && parts[1]==='任务' && ['授权','继续'].includes(parts[2]))
    return parts.length===4?'/pc '+(parts[2]==='授权'?'grant ':'resume ')+parts[3]:null;
  if (name==='model' && (parts.length===1||parts.length===2&&['状态','status'].includes(parts[1]))) return '/models';
  const subs=Object.hasOwn(subcommands,name)?subcommands[name]:null;
  if (subs && parts.length===1) parts.push(name==='home'?'view':'status');
  if (subs && Object.hasOwn(subs,parts[1])) parts[1]=subs[parts[1]];
  return '/'+parts.join(' ');
}

export function phoneCatalog(owner) {
  const available=new Set(owner.catalog().map(({cmd})=>cmd));
  const items=[
    ['状态',['status','health','version','cost','warnings','logs','balance','models','weight','plugins','profile','routines','help']],
    ['聊天',['session list','mode','role list','memory','dream list','persona show','review list','activity status','activity pause','activity resume']],
    ['生活',['life','world where','home view','home wallet','wake status','wake cancel','selfie list','task list']],
    ['工具',['mail status','mail drafts','tts status','tts on','tts off','train status','train check','sticker list']],
    ['桌面',['pc status','pc applications','pc pause','pc cancel']],
    ['联系人',['qq requests','qq contacts private','qq contacts group']],
  ];
  return items.map(([title,list])=>({title,items:list.flatMap(s=>{
    const cmd='/'+s;
    if (reports.has(s)) return [{cmd,tier:'direct'}];
    const route=classify(cmd);
    return route&&available.has(route.cmd)?[{cmd,tier:route.tier}]:[];
  })})).filter(x=>x.items.length);
}

export async function phoneCommand(core,body,signal) {
  const text=translate(body.text);
  const report=reports.get(text?.slice(1));
  if (report) {
    const reply=safeText(JSON.stringify(report(core))).slice(0,6000);
    return {ok:true,cmd:text.slice(1),tier:'direct',reply,images:0,messages:[{type:'text',text:reply}]};
  }
  if (!classify(text)) throw Error('UNKNOWN_COMMAND');
  const result=await core.owner.command(text,{signal,source:'phone',confirm:body.confirm,requestId:body.requestId});
  return {...result,images:0};
}
