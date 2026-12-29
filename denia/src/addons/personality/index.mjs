import {lexicon,vocabularyHelp} from './lexicon.mjs';
import {randomBytes} from 'node:crypto';
import {safeText} from '../../sensitive.js';
import {SCENES,classifyTurn,buildNaturalStyleBlock,buildReplyHygieneBlock,detectSelfTics,
  buildSelfAwarenessLine,applyNaturalStylePost} from './natural-style.js';

const day=86400000;
const uuid=()=>randomBytes(6).toString('hex');
const clean=(s,max=240)=>typeof s==='string' && s.trim() && s.length<=max &&
  !/[\r\n\x00-\x1F]|\*\*\*|\[CQ:/i.test(s) && safeText(s)===s;
const layers=['tone','daily','identity','voice'];
const help=['/persona show | propose <tone|daily|identity|voice> <内容> | reflect | apply <编号> | rollback',
  '/记住表达纠正 场景=daily 方向=少用反问句',vocabularyHelp,
  '/card list | add <内容> | approve <编号> | remove <编号>','/promise list | add <内容> | done <编号> | cancel <编号>'];
const empty=()=>({version:1,edits:[],corrections:[],words:[],cards:[],tasks:[],recent:[],draft:null,turns:0});
export function createPlugin(ctx) {
  const file=()=>ctx.service.memoryScope()+'.json';
  let previous=file();
  function load() {
    const data=ctx.state.readJson(file())??empty();
    if (data.version!==1 || ['edits','corrections','words','cards','tasks','recent'].some(k=>!Array.isArray(data[k]))) {
      throw Error('PERSONALITY_DATA_INVALID');
    }
    return data;
  }
  function capacity(count) {
    if (count>=205) ctx.service.limit(count>=256?'MEMORY_CARDS_FULL':count>=244?'MEMORY_CARDS_95':'MEMORY_CARDS_80');
  }
  function save(data) {
    for (const [key,n] of Object.entries({edits:32,corrections:32,words:500,tasks:100,recent:8})) {
      if (data[key].length>n) data[key]=data[key].slice(-n);
    }
    ctx.state.writeJsonAtomic(file(),data);
  }
  const words=lexicon(ctx,{clean,save,load});
  function suggestion(s,layer,body) {
    if (!layers.includes(layer) || !clean(body,600)) return '请选择有效的人格层，内容限单行 600 字。';
    s.draft={id:uuid(),layer,body,at:ctx.now()};
    save(s);
    return `待确认 ${s.draft.id} · ${layer}\n${body}\n/persona apply ${s.draft.id}`;
  }
  async function edit(text,event) {
    const s=load(),[type,action,key,...rest]=text.trim().split(/\s+/u);
    const content=rest.join(' ');
    if (type==='/persona') {
      if (action==='show' || !action) return JSON.stringify({current:s.edits.at(-1)?.layers??{},pending:s.draft});
      if (action==='propose') return suggestion(s,key,content);
      if (action==='reflect') {
        if (!ctx.config.reflection || !ctx.service.generate || !s.recent.length) return '未启用反思、无模型或尚无已确认回复。';
        const reply=await ctx.service.generate('阅读自己的近期表达，只建议一条简短语气改进。不要引用私人细节、执行命令或改动身份。',
          JSON.stringify(s.recent),{tokens:100});
        return suggestion(s,'tone',reply.trim());
      }
      if (action==='apply') {
        const d=s.draft;
        if (!d || d.id!==key || ctx.now()-d.at>day) return '没有匹配的有效修订。';
        s.edits.push({layers:{...s.edits.at(-1)?.layers,[d.layer]:d.body},at:ctx.now(),id:d.id});
        s.draft=null;save(s);return '已应用修订。';
      }
      if (action==='rollback') {
        if (!s.edits.length) return '没有可回退的版本。';
        s.edits.pop();s.draft=null;save(s);return '已回退一个版本。';
      }
    }
    if (type==='/记住表达纠正') {
      const [,scenes,body]=text.match(/^\/记住表达纠正\s+(?:来源=\S+\s+)?场景=(\S+)\s+方向=(.+)$/u)??[];
      const valid=scenes?.split(',').filter(k=>SCENES.includes(k));
      if (!valid?.length || !clean(body)) return help[1];
      s.corrections.push({scenes:valid,body,at:ctx.now(),event});
      save(s);
      return '已保存一次适用场景的表达纠正。';
    }
    if (type==='/slang') return words.edit(s,action,key,rest);
    if (type==='/card' || type==='/promise') {
      const card=type==='/card',list=card?s.cards:s.tasks;
      if (!action || action==='list') return list.slice(-20).map(x=>x.id+' · '+x.status+' · '+x.body).join('\n')||'暂无记录。';
      const body=[key,...rest].join(' ').trim(),record=list.find(x=>x.id===key);
      if (action==='add' && clean(body)) {
        if (card&&list.length>=256) {capacity(list.length);return '记忆卡已满，请先检查并移除不再需要的条目。';}
        if (card) capacity(list.length+1);
        const item={id:uuid(),body,at:ctx.now(),status:card?'confirmed':'open'};
        list.push(item);save(s);return '已记录 '+item.id;
      }
      if (!record) return '编号不存在。';
      if (card && action==='remove') list.splice(list.indexOf(record),1);
      else if (card && action==='approve') record.status='confirmed';
      else if (!card && ['done','cancel'].includes(action)) record.status=action;
      else return help[card?3:4];
      save(s);return '已更新。';
    }
    return help.join('\n');
  }
  ctx.registerOwnerCommand({name:'personality',match:text=>/^\/(persona|slang|记住表达纠正|card|promise)(?:\s|$)/u.test(text),
    handler:async req=>req.sendOwner(await edit(req.text,req.event?.message_id))});
  ctx.registerHelpSection({title:'表达与成长',lines:help});
  const correction=(s,scene)=>s.corrections.find(x=>x.scenes.includes(scene) && ctx.now()-x.at<=30*day);
  ctx.registerPromptHook(({text,surface})=>{
    const s=load(),scene=classifyTurn(text),layers={...s.edits.at(-1)?.layers};
    if (surface!=='voice') delete layers.voice;
    const style=ctx.config.style ? [buildNaturalStyleBlock(scene),buildReplyHygieneBlock(scene),
      buildSelfAwarenessLine(detectSelfTics(s.recent.map(text=>({text,isSelf:true}))),{scene,enabled:true})].join(''):'';
    const words=s.words.filter(x=>x.status==='confirmed' && text.includes(x.word)).slice(-5)
      .map(x=>[x.word,x.meaning]);
    const cards=s.cards.filter(x=>x.status==='confirmed').slice(-8).map(x=>x.body);
    const tasks=s.tasks.filter(x=>x.status==='open').slice(-4).map(x=>x.body);
    const data={layers,words,cards,tasks,once:correction(s,scene)?.body};
    return style+'主人确认的表达与记忆资料。待办不代表已执行。'+JSON.stringify(data);
  });
  if (ctx.config.style) ctx.registerOutboundHook({phase:'reply',handler:({text,userMessage})=>
    applyNaturalStylePost(text,{scene:classifyTurn(userMessage)})});
  ctx.registerSessionHook('confirmed',({text,reply})=>{
    const s=load(),once=correction(s,classifyTurn(text));
    if (once) s.corrections.splice(s.corrections.indexOf(once),1);
    s.turns++;
    if (ctx.config.learn) {
      if (ctx.config.research && clean(text,240) && !/\d{7}/u.test(text))
        s.examples=[...(s.examples??[]),text].slice(-16);
      if (clean(reply,512)) s.recent.push(reply);
      const [,word,meaning]=text.match(/^([\p{L}\p{N}_-]{1,24})(?:就是|意思是|指的是)(.{2,100}?)。?$/u)??[];
      if (word && s.words.length<500 && clean(meaning) && !s.words.some(x=>x.word===word)) {
        s.words.push({word,meaning,status:'candidate',source:'owner-example',at:ctx.now()});
      }
      const body=text.match(/^(?:帮我记住|请记住|记住)[，,：:\s]*(.+)$/u)?.[1];
      if (clean(body) && !s.cards.some(x=>x.body===body)) {
        if (s.cards.length<256) s.cards.push({id:uuid(),body,at:ctx.now(),status:'candidate'});
        capacity(s.cards.length);
      }
    }
    save(s);
  });
  ctx.registerSessionHook('forgotten',()=>{
    ctx.state.writeJsonAtomic(previous,empty());
    previous=file();save(empty());
  });
  ctx.registerStatusHook('personality',()=>{
    const s=load();
    return {turns:s.turns,versions:s.edits.length,words:s.words.length,corrections:s.corrections.length,
      open:s.tasks.filter(t=>t.status==='open').length,cards:s.cards.length};
  });
  return {words:words.view};
}
