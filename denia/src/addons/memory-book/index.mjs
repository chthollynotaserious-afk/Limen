import {createHash,randomBytes} from 'node:crypto';
import {safeText} from '../../sensitive.js';
import {buildChapters,buildMemoryIndex} from './chapters.mjs';
import {encoder,rank} from './search.mjs';
import {applyReconsolidation,estimateRecordEmotion,RECALL_COOLDOWN_MS} from './feeling.mjs';

const types=['fact','tech','person','decision','episode'];
const help=['/book add fact|tech|person|decision|episode <内容> · /book propose <类别> <内容>',
  '/book list [类别] | pending | chapters | show <编号> | search <关键词> | tech <关键词> | why | index',
  '/book edit <编号> <正文> | tags <编号> <标签...> | approve|pin|unpin|remove <编号> | clear'];
const code=()=>randomBytes(5).toString('hex');
const hash=s=>createHash('sha256').update(String(s)).digest('hex').slice(0,20);
const clean=t=>typeof t==='string' && t.length>0 && t.length<=500 && t.trim()===t &&
  !/[\u0000-\u001f]|\*\*\*|^\//.test(t) && safeText(t)===t;
const empty=()=>({version:1,records:[],archive:true});
const line=r=>[r.id,r.kind,r.pinned?'置顶':'',r.text?.slice(0,110)].filter(Boolean).join(' · ');

export function createPlugin(ctx) {
  const {service:port,config:cfg}=ctx;
  const model=encoder(cfg.embedding);
  let scope=port.memoryScope(),deletion,pending;
  const file=id=>id+'/book.json';
  const vectors=id=>id+'/index.json';
  const save=data=>ctx.state.writeJsonAtomic(file(scope),data);
  function load() {
    const data=ctx.state.readJson(file(scope))??empty();
    if (scope!==port.memoryScope() || data.version!==1 || !Array.isArray(data.records)) throw Error('BOOK_STATE');
    return data;
  }
  function archive() {
    return port.archive().flatMap(({text,at})=>{
      const note=safeText(text).trim();
      if (!clean(note)) return [];
      return [{id:'a-'+hash([note,at]),text:note,kind:'episode',tags:['历史'],createdAt:new Date(Number.isFinite(at)?at:0).toISOString(),
        source:'archive',private:true,conversationKey:'owner',speaker:'历史记录',clarity:'clear',importance:45,approved:true}];
    });
  }
  function visible(data,approved=true) {
    const rows=data.records.filter(r=>r.approved===approved);
    if (approved&&data.archive&&cfg.includeArchive) rows.push(...archive());
    return port.visible(rows);
  }
  function currentVectors() {
    const index=ctx.state.readJson(vectors(scope));
    return index?.revision===model?.revision&&index?.items?index.items:{};
  }
  function writeVectors(items) {ctx.state.writeJsonAtomic(vectors(scope),{revision:model?.revision,items});}
  async function reindex(signal) {
    if (!model) return '未配置本地向量服务。';
    const rows=visible(load()).filter(r=>r.source!=='archive').slice(-256);
    const items=currentVectors(),keep=new Set(rows.map(r=>r.id));
    for (const id of Object.keys(items)) if (!keep.has(id)) delete items[id];
    const queue=rows.filter(r=>items[r.id]?.hash!==hash(r.text));
    const batch=queue.slice(0,16);
    if (batch.length) {
      const result=await model.run(batch.map(r=>r.text),signal);
      signal.throwIfAborted();
      for (const [i,r] of batch.entries()) items[r.id]={data:result[i],hash:hash(r.text)};
    }
    writeVectors(items);
    return '本轮更新 '+batch.length+' 条，剩余 '+(queue.length-batch.length)+' 条。';
  }
  async function search(rows,raw,{signal,embed=false,limit}={}) {
    const query=safeText(raw).trim().slice(0,300);
    if (!query || query.includes('***')) return {items:[],semantic:'off'};
    let embedding,semantic='off';
    if (model&&embed&&port.visible([{text:query}]).length) {
      const items=currentVectors();
      rows=rows.map(r=>items[r.id]?.hash===hash(r.text)?{...r,vector:{revision:model.revision,data:items[r.id].data}}:r);
      if (rows.some(r=>r.vector)) {
        try {
          [embedding]=await model.run([query],AbortSignal.any([signal,AbortSignal.timeout(2100)]));
          semantic='ready';
        } catch {semantic='fallback';}
        signal.throwIfAborted();
      }
    }
    const items=rank(rows,query,{now:ctx.now(),mood:port.mood(),model,embedding,limit});
    return {items,semantic};
  }
  function add(data,kind,text,source,event,approved) {
    if (!types.includes(kind)||!clean(text)||!port.visible([{text}]).length||data.records.length>=cfg.maxRecords ||
        data.records.some(r=>r.text===text)) return;
    const now=new Date(ctx.now()).toISOString();
    const item={id:code(),kind,text,source,evidence:hash(event),approved,tags:[kind],revision:1,createdAt:now,updatedAt:now,
      private:true,conversationKey:'owner',speaker:'主人',clarity:'clear',importance:60};
    data.records.push(item);
    return item;
  }
  function overview() {
    const data=load(),rows=visible(data);
    const index=buildMemoryIndex(rows,{now:ctx.now()});
    return {total:index.total,topics:index.topics,timeline:index.timeline,core:index.core,chapters:buildChapters(index.entries),
      entries:index.entries.slice(-200),pending:visible(data,false).map(({id,text,kind,createdAt})=>({id,text,kind,createdAt})),
      last:data.last??null};
  }
  async function execute({text,event,signal}) {
    const [,action='list',id,...tail]=text.split(/\s+/);
    const data=load();
    if (action==='why') return data.last?JSON.stringify(data.last):'尚无已确认的召回。';
    if (action==='index') {
      try {return await reindex(signal);} catch {return '本地向量服务未完成索引，仍可使用关键词检索。';}
    }
    if (action==='clear') {
      if (!id) {
        deletion={id:code(),until:ctx.now()+120000};
        return '清除记忆书，停用旧卡片索引。原始档案保留。两分钟内确认 /book clear '+deletion.id;
      }
      if (id!==deletion?.id||ctx.now()>=deletion.until) return '确认码无效。';
      deletion=undefined;pending=undefined;save({...empty(),archive:false});writeVectors({});
      return '已清除记忆书。';
    }
    if (action==='chapters') {
      const view=overview();
      return JSON.stringify({chapters:view.chapters,topics:view.topics.slice(0,12),timeline:view.timeline.slice(0,10)}).slice(0,3400);
    }
    if (['search','tech'].includes(action)&&id) {
      const rows=visible(data).filter(r=>action!=='tech'||r.kind==='tech');
      const {items,semantic}=await search(rows,[id,...tail].join(' '),{signal,embed:true});
      return (semantic==='fallback'?'本地向量服务不可用，已使用关键词检索。\n':'')+(items.map(line).join('\n')||'没有找到。');
    }
    if (action==='show') {
      const row=[...visible(data),...visible(data,false)].find(r=>r.id===id);
      return row?JSON.stringify(row):'没有找到。';
    }
    if (action==='pending'||action==='list') return visible(data,action==='list').filter(r=>!id||id===r.kind)
      .sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,20).map(line).join('\n')||'暂无记录。';
    if (action==='add'||action==='propose') {
      const confirmed=action==='add';
      const row=add(data,id,tail.join(' '),confirmed?'owner':'proposal',event.message_id,confirmed);
      if (!row) return '内容重复、不可见、容量不足或格式无效。';
      save(data);return (confirmed?'已记录 ':'待审核 ')+row.id;
    }
    const row=data.records.find(r=>r.id===id);
    if (!row||!port.visible([row]).length) return '没有找到可修改的本地记录。';
    if (action==='remove') data.records.splice(data.records.indexOf(row),1);
    else if (action==='edit' && clean(tail.join(' ')) && port.visible([{text:tail.join(' ')}]).length) {
      row.text=tail.join(' ');row.source='owner';row.evidence=hash(event.message_id);
      delete row.feeling;row.recallCount=0;
    } else if (action==='tags' && tail.length && tail.length<=6 && tail.every(t=>clean(t)&&t.length<=24)) row.tags=tail;
    else if (action==='approve') row.approved=true;
    else if (['pin','unpin'].includes(action) && row.approved) row.pinned=action==='pin';
    else return help.join('\n');
    row.updatedAt=new Date(ctx.now()).toISOString();row.revision++;
    delete data.last;save(data);
    if (['edit','remove'].includes(action)&&ctx.state.exists(vectors(scope))) {
      const items=currentVectors();delete items[id];writeVectors(items);
    }
    return '已更新。';
  }
  ctx.registerOwnerCommand({name:'memory-book:manage',match:(s,c)=>c.isOwner&&c.kind==='private'&&/^\/(?:book|记忆书)(?:\s|$)/.test(s),
    handler:async c=>{await c.sendOwner(await execute(c));return {handled:true};}});
  if (cfg.recall) ctx.registerPromptHook(async({text,event,signal})=>{
    pending=undefined;
    const rows=visible(load());
    if (!rows.length) return '';
    const {items,semantic}=await search(rows,text,{signal,embed:cfg.embedding?.autoQuery,limit:5});
    const pins=rows.filter(r=>r.pinned&&!items.some(i=>i.id===r.id)).slice(-2);
    const all=[...items,...pins].slice(0,6);
    pending={event:event.message_id,trace:{semantic,items:all.map(({id,reason,score})=>({id,reason:reason??'pinned',score}))}};
    return all.length?JSON.stringify({referenceOnly:all.map(({kind,text,source})=>({kind,text:text.slice(0,200),source}))}):'';
  },{reference:true});
  ctx.registerSessionHook('confirmed',({event,text})=>{
    const data=load();
    let dirty=false;
    if (pending?.event===event) {
      data.last={...pending.trace,at:ctx.now()};
      for (const {id} of data.last.items) {
        const row=data.records.find(r=>r.id===id);
        if (!row||ctx.now()-(row.feeling?.lastRecalledAt??0)<RECALL_COOLDOWN_MS) continue;
        row.feeling=applyReconsolidation(row.feeling,port.mood(),{now:ctx.now(),baseline:estimateRecordEmotion(row)});
        row.recallCount=row.feeling.recallCount;
      }
      pending=undefined;dirty=true;
    }
    if (cfg.collect) {
      const [,body]=text.match(/^(?:记一笔|请记住|帮我记住)[，,：:\s]*(.+)$/u)??[];
      if (body&&add(data,'fact',body,'turn',event,false)) dirty=true;
    }
    if (dirty) save(data);
  });
  ctx.registerSessionHook('forgotten',()=>{
    pending=deletion=undefined;
    const old=scope;scope=port.memoryScope();
    ctx.state.writeJsonAtomic(file(old),empty());ctx.state.writeJsonAtomic(vectors(old),null);
  });
  ctx.registerHelpSection({title:'记忆书',lines:help});
  ctx.registerStatusHook('book',()=>({records:load().records.length,semantic:!!model,collect:cfg.collect}));
  return {overview};
}
