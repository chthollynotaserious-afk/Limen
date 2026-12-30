import {createDraft,writeEntry,listDrafts,readDraft,loadDiaryConfig} from '../../diary-store.js';
import {safeText} from '../../sensitive.js';
import {loadDreamSchedule,saveDreamSchedule} from './dream-schedule.mjs';
const help=['/entry add <私人日记正文> · /entry draft private|friends|public <动态草稿>',
  '/entry drafts | preview <编号> | capability · /entry schedule [off|auto|HH:MM]'];
const valid=s=>s&&s.trim()&&s.length<=3400&&safeText(s)===s&&!/\*\*\*/.test(s);
export function journal(ctx,getService) {
  function execute({text,event}) {
    const {diaryDir,stateDir}=getService();
    const [,action='drafts',value,...tail]=text.split(/\s+/);
    if (action==='schedule') {
      if (!value) return JSON.stringify(loadDreamSchedule(stateDir));
      const custom=/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
      if (!custom&&!['auto','off'].includes(value)) return help[1];
      const schedule=saveDreamSchedule(stateDir,{enabled:value!=='off',mode:custom?'custom-fixed':'co-sleep-with-fallback',
        customTime:custom?value:null},'owner');
      return '已更新 '+(schedule.enabled?schedule.customTime??'auto':'off');
    }
    if (action==='capability') return JSON.stringify({drafts:!!loadDiaryConfig(diaryDir).qzone.draftsEnabled,
      manual:ctx.config.manual===true,delivery:false});
    if (action==='drafts') return listDrafts(diaryDir).drafts.map(d=>[d.id,d.visibility,d.preview].join(' · ')).join('\n').slice(0,3400)||'暂无草稿。';
    if (action==='preview') {
      const {draft}=readDraft(diaryDir,{id:value});
      return draft?['仅预览',draft.visibility,draft.body].join('\n'):'没有找到。';
    }
    if (!ctx.config.manual) return '未启用手动写入。';
    const idempotencyKey='owner-'+event.message_id;
    const time={now:new Date(ctx.now()),timeZone:'Europe/London'};
    if (action==='add') {
      const body=[value,...tail].join(' ').trim();
      if (!valid(body)) return help[0];
      const result=writeEntry(diaryDir,{trigger:'manual',body,idempotencyKey},time);
      return result.ok?'日记已保存 '+result.id:'未写入。';
    }
    if (action==='draft' && ['private','friends','public'].includes(value)) {
      const body=tail.join(' ');
      if (!valid(body)) return help[0];
      const result=createDraft(diaryDir,{visibility:value,source:'own_view',body,idempotencyKey},time);
      return result.ok?'已保存本地草稿 '+result.id:'未写入。';
    }
    return help.join('\n');
  }
  ctx.registerOwnerCommand({name:'diary-entry',match:(s,c)=>c.isOwner&&c.kind==='private'&&/^\/entry(?:\s|$)/.test(s),
    handler:async c=>{await c.sendOwner(execute(c));return {handled:true};}});
  ctx.registerHelpSection({title:'手记与草稿',lines:help});
}
