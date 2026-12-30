import {visualJobs} from './worker.mjs';
import {randomBytes} from 'node:crypto';
import {endpoint} from '../../io/local-client.mjs';
import {safeText} from '../../sensitive.js';
import {validateMedia} from '../../channels/media.mjs';

const help='/selfie <场景描述> | confirm <确认码> | cancel [任务编号] | queue | list | show <编号> | remove <编号>';
export function localPictures(ctx) {
  const spec=ctx.config.generation;
  if (!spec) return;
  const worker=spec.protocol==='worker';
  if (!worker && spec.workerPort!==undefined) throw Error('AMBIGUOUS_VISUAL_CONFIG');
  const call=worker?null:endpoint(spec),scope=()=>ctx.service.memoryScope();
  const state=ctx.state;
  const album='album.json';
  let draft,working=false;
  const read=()=>{
    const data=state.readJson(album);
    return data?.scope===scope()?data.images:[];
  };
  const save=images=>state.writeJsonAtomic(album,{scope:scope(),images});
  let challenge,creative;
  const clear=()=>{draft=challenge=creative=undefined;};
  const active=()=>creative && creative.scope===scope() && creative.until>ctx.now();
  function createMode(text) {
    const [,op='status',code,extra]=text.trim().split(/\s+/u);
    if (!spec.creativeLimit || spec.creativeLimit<=spec.dailyLimit) return '没有配置较高的创作额度。';
    if (op==='status'&&!code) return active()?'创作模式开启中，今日上限 '+spec.creativeLimit+' 次。':'创作模式未开启。';
    if (op==='off'&&!code) {challenge=creative=undefined;return '已恢复普通额度。';}
    if (op!=='on'||extra) return '用法 /create status | on [确认码] | off';
    if (!code) {
      challenge={code:randomBytes(6).toString('hex'),scope:scope(),until:ctx.now()+300000};
      return '开启后十分钟内使用较高的当日累计上限 '+spec.creativeLimit+' 次。每张仍需单独确认。五分钟内发送 /create on '+challenge.code;
    }
    const asked=challenge;
    challenge=undefined;
    if (!asked || code!==asked.code || scope()!==asked.scope || ctx.now()>=asked.until) return '确认码无效或已过期。';
    creative={scope:scope(),until:ctx.now()+600000};
    return '已开启十分钟创作模式。仅提高预设上限，已用次数仍累计。';
  }
  function storeImage(selected,bytes,signal) {
    if (typeof bytes!=='string' || bytes.length>3000000 || !/^[\w+/]+={0,2}$/.test(bytes)) throw Error('INVALID_IMAGE_DATA');
    const buffer=Buffer.from(bytes,'base64');
    if (buffer.toString('base64')!==bytes) throw Error('INVALID_IMAGE_DATA');
    validateMedia({kind:'image',buffer},2097152);
    signal.throwIfAborted();
    if (scope()!==selected.scope) throw Error('STALE_SCOPE');
    const image={id:selected.code,at:ctx.now(),preview:selected.preview,bytes};
    const items=[image,...read()].slice(0,spec.keep);
    while (items.reduce((n,x)=>n+x.bytes.length,0)>12*1024*1024) items.pop();
    save(items);
    return image;
  }
  const jobs=worker?visualJobs(ctx,{scope,storeImage,exists:id=>read().some(x=>x.id===id)}):null;
  ctx.onDispose(clear);
  ctx.registerSessionHook('forgotten',()=>{clear();save([]);jobs?.reset();});
  function prepare(raw) {
    const text=[raw?.sceneDescription,raw?.userMessage,raw?.expression,raw?.customPose,raw?.outfit]
      .filter(s=>typeof s==='string' && s.trim()).join(' ').trim();
    if (working || !text || text.length>500 || text!==safeText(text) || /[\r\n]|https?:|\[CQ:/i.test(text)) {
      return {ok:false,reasonCode:'SCENE_REJECTED'};
    }
    const view=spec.useLife?ctx.service.scene?.():null;
    const scene=view?{activity:view.activity,outfit:view.outfit,city:view.where?.city,zone:view.zone}:undefined;
    const preview=[spec.style,scene?JSON.stringify(scene):'',text].filter(Boolean).join('\n');
    draft={preview,scene,scope:scope(),code:randomBytes(6).toString('hex'),expires:ctx.now()+300000};
    return {ok:false,approvalRequired:true,pendingRequestId:draft.code,preview,
      instruction:'五分钟内确认 /selfie confirm '+draft.code};
  }
  async function draw(code,signal) {
    if (!draft || code!==draft.code || ctx.now()>draft.expires || draft.scope!==scope() || working) return '确认码无效或已过期。';
    const selected=draft;
    draft=undefined;
    const day=new Date(ctx.now()).toISOString().slice(0,10);
    const usage=state.readJson('generation-usage.json');
    const count=usage?.day===day?usage.count:0;
    if (count>=(active()?spec.creativeLimit:spec.dailyLimit)) return '已达到当天的生成上限。';
    signal.throwIfAborted();
    if (jobs?.status().jobs.filter(job=>['waiting','claimed'].includes(job.state)).length>=3)
      return '绘图队列已满，请稍后再试。';
    working=true;
    try {
      state.writeJsonAtomic('generation-usage.json',{day,count:count+1});
      if (jobs) {
        jobs.enqueue(selected);
        return '已提交本机绘图任务 '+code+'。完成后可在私人相册查看。';
      }
      const prompt=selected.preview;
      const request=spec.protocol==='webui'?{prompt,width:spec.width,height:spec.height,steps:spec.steps,batch_size:1}:
        {model:spec.model,prompt,size:spec.width+'x'+spec.height,n:1,response_format:'b64_json'};
      const result=await call(request,{signal,limit:4*1024*1024});
      const bytes=result?.data?.[0]?.b64_json??result?.images?.[0];
      return storeImage(selected,bytes,signal);
    } catch {return '生成结果未确认，请检查本地出图服务。不会自动重试。';}
    finally {working=false;}
  }
  async function command(c) {
    const [,verb,id]=c.text.trim().split(/\s+/);
    if (!verb || verb==='help') return help;
    if (verb==='queue') return jobs?.status().jobs.map(job=>job.id+' '+job.state).join('\n')||'没有绘图任务。';
    if (verb==='cancel' && id) return jobs?.cancel(id)?'已撤销任务，后续结果不会被接收。':'没有对应的待处理任务。';
    if (verb==='cancel') {draft=undefined;return '已取消。';}
    if (verb==='list') return read().map(x=>x.id+' '+x.preview.split('\n').at(-1).slice(0,45)).join('\n')||'没有图片。';
    if (verb==='remove') {save(read().filter(x=>x.id!==id));return '已更新相册。';}
    if (['confirm','show'].includes(verb)) {
      const image=verb==='show'?read().find(x=>x.id===id):await draw(id,c.signal);
      if (!image) return '没有找到图片。';
      if (typeof image==='string') return image;
      if (!c.sendImageV2) return '已保存在私人相册 '+image.id;
      try {await c.sendImageV2(c.key,{buffer:Buffer.from(image.bytes,'base64')});}
      catch {return '图片已保存，投递结果未知。可查阅私人相册 '+image.id;}
      return;
    }
    const result=prepare({sceneDescription:c.text.slice(c.text.indexOf(verb)).trim()});
    return result.preview?result.preview+'\n'+result.instruction:'请输入有效的场景描述。';
  }
  ctx.registerOwnerCommand({name:'selfie:create',match:(s,c)=>c.isOwner&&c.kind==='private'&&/^\/create(?:\s|$)/.test(s),
    handler:async c=>{await c.sendOwner(createMode(c.text));return {handled:true};}});
  ctx.registerOwnerCommand({name:'selfie:local',match:(s,c)=>c.isOwner && c.kind==='private' && /^\/(?:selfie|自拍)(?:\s|$)/.test(s),
    timeoutMs:190000,handler:async c=>{
      const reply=await command(c);
      if (reply) await c.sendOwner(reply);
      return {handled:true};
    }});
  ctx.registerStatusHook('selfieLocal',()=>({busy:working,count:read().length,pending:!!draft && ctx.now()<draft.expires}));
  ctx.registerHelpSection({title:'本地出图',lines:[help,'/create status | on [确认码] | off · 仅在设有独立创作额度时生效']});
  return {prepare,jobs,album:()=>read().map(({id,at,preview})=>({id,at,preview})),
    image:id=>read().find(x=>x.id===id)};
}
