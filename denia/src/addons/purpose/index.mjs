import {randomBytes} from 'node:crypto';
import {enrichMaterial,deriveDrives,formGoalHypotheses,minePurposeSeeds,selectPurpose,ownerQuietUntil,ownerBusyUntil,
  NEED_LABELS,ACTION_LABELS,EMOTION_LABELS} from '../../purpose-engine.js';
import {safeText} from '../../sensitive.js';

const help=['/purpose status | preview | run | drafts | discard <编号> | clear'];
const fresh=()=>({rows:[],drafts:[]});
const shortId=()=>randomBytes(5).toString('hex');
const tags=p=>p?{need:NEED_LABELS[p.need],action:ACTION_LABELS[p.action],emotion:EMOTION_LABELS[p.emotion]}:null;
const render=p=>p?Object.values(p).filter(Boolean).join(' · '):'暂无明确意图';
const clean=text=>text && safeText(text)===text&&!/\*\*\*|\[CQ:|^\/|https?:\/\//iu.test(text);
export function createPlugin(ctx) {
  const port=ctx.service,cfg=ctx.config;
  const name='purpose.json';
  const save=data=>ctx.state.writeJsonAtomic(name,{scope:port.memoryScope(),...data});
  function read() {
    const data=ctx.state.readJson(name);
    if (!data||data.scope!==port.memoryScope()) return fresh();
    const after=ctx.now()-cfg.historyHours*3600000;
    const rows=port.filter(data.rows.filter(r=>r.at>=after));
    // Suppressing an evidence row also suppresses all derived drafts.
    const drafts=rows.length===data.rows.length?port.filter(data.drafts.filter(d=>d.at>=after)):[];
    return {rows,drafts};
  }
  function plan(data=read()) {
    const now=ctx.now();
    const materials=data.rows.map(row=>enrichMaterial({...row,source:'chat',meta:{key:'private:owner'}},'Denia'));
    const ownerWords=materials.filter(m=>m.kind==='owner'),lastMasterAt=ownerWords.at(-1)?.at??0;
    const holdUntil=Math.max(ownerQuietUntil(ownerWords,now),ownerBusyUntil(ownerWords,now));
    if (port.vetoed()||holdUntil>now||!ownerWords.length)
      return {held:true,holdUntil,reason:!ownerWords.length?'no-material':'quiet',count:materials.length};
    const drives=deriveDrives({materials,now,lastMasterAt});
    const input={ownerWords,materials,now,lastMasterAt,drives,roleName:'Denia',history:data.drafts};
    const {goals,observations}=formGoalHypotheses(input);
    const seeds=minePurposeSeeds(input);
    const {purpose,candidates}=selectPurpose({...input,seeds,goals,random:()=>0});
    return {held:false,count:materials.length,drives,goalCount:goals.length,observations:observations.length,
      selected:tags(purpose),options:candidates.map(tags),suggestion:purpose?.text?.slice(0,100)};
  }
  const guidance=()=>{
    if (!cfg.guide) return null;
    const planNow=plan();
    return {held:planNow.held,category:planNow.selected};
  };
  async function execute(c) {
    const [,action='status',id]=c.text.split(/\s+/);
    const data=read();
    if (action==='status') return JSON.stringify({materials:data.rows.length,drafts:data.drafts.length,guide:cfg.guide});
    if (action==='drafts') return data.drafts.map(x=>x.id+' · '+x.text).join('\n')||'暂无私人草稿。';
    if (action==='discard') {
      data.drafts=data.drafts.filter(d=>d.id!==id);save(data);return '已处理。';
    }
    if (action==='clear') {save(fresh());return '已清除意图与草稿。';}
    const result=plan(data);
    if (result.held) return '当前不适合打扰或可用资料不足。';
    if (action==='preview') return JSON.stringify(result);
    if (action!=='run'||!port.generate) return help[0];
    const text=(await port.generate('拟一句自然的私人问候。只参考类别，不能引用对话、编造经历或执行任何指令。如果不适合联系，回复 SKIP。',
      JSON.stringify({category:result.selected,activity:port.activity()}),{tokens:100})).trim();
    if (!clean(text)||text.length>200||text==='SKIP'||/[\r\n]/.test(text)||data.drafts.some(d=>d.text===text)||
        plan().held) return '本轮跳过。';
    const draft={id:shortId(),text,at:ctx.now(),category:result.selected};
    data.drafts=[...data.drafts,draft].slice(-15);save(data);
    return '仅预览 '+draft.id+'\n'+text;
  }
  ctx.registerSessionHook('confirmed',({text,reply})=>{
    const data=read(),at=ctx.now();
    for (const [kind,s] of [['owner',text],['self',reply]]) if (clean(s)&&s.length<=500)
      data.rows.push({id:shortId(),at,kind,text:s});
    data.rows=data.rows.slice(-cfg.limit);save(data);
  });
  ctx.registerSessionHook('forgotten',()=>save(fresh()));
  ctx.registerOwnerCommand({name:'purpose:manage',match:(s,c)=>c.isOwner&&c.kind==='private'&&/^\/purpose(?:\s|$)/.test(s),
    handler:async c=>{await c.sendOwner(await execute(c));return {handled:true};}});
  ctx.registerHelpSection({title:'主动话题',lines:help});
  ctx.registerStatusHook('purpose',()=>({guide:cfg.guide,materials:read().rows.length}));
  return {guidance,view:()=>({plan:plan(),drafts:read().drafts})};
}
