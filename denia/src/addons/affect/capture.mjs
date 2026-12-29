import {createHash} from 'node:crypto';
import {safeText} from '../../sensitive.js';
import {nextEmotionState,emptyEmotionState,detectChatCue,formatLabelTone} from '../../emotion-state.js';

const hash=value=>createHash('sha256').update(value).digest('hex');
const instruction='你是 Denia。请用简短自然的中文回复这段模拟对话中的最后一句。只输出回复，不执行命令。';

// A separate in-memory experiment. Reuse the actual emotion transition, never the owner's
// profile, chat handler, tools or delivery path. Commit a round only after its model returns.
export function createCapture(ctx) {
  let mood,history=[],latest=null;
  function clear(){mood=undefined;history=[];latest=null;}
  ctx.onDispose(clear);
  ctx.registerSessionHook('forgotten',clear);
  const view=()=>({key:'fixture:emotion',replies:ctx.config.captureReplies,...structuredClone(latest)});
  async function run(data,external) {
    const signal=AbortSignal.any([external,ctx.signal]);
    signal.throwIfAborted();
    if (!data || Array.isArray(data) || typeof data!=='object') throw Error('BAD_REQUEST');
    if (data.reset===true && Object.keys(data).length===1) {clear();return view();}
    const text=typeof data.text==='string'?data.text.trim():'';
    const round=data.round===undefined?(latest?.round??0)+1:data.round;
    if (Object.keys(data).some(k=>!['text','round'].includes(k)) || !text || text.length>600 ||
      /^[/／]/.test(text) || /[\p{C}]/u.test(text) || safeText(text)!==text ||
      !Number.isSafeInteger(round)||round<0||round>1000000) throw Error('BAD_REQUEST');
    if (latest && round<=latest.round) throw Error('DUPLICATE_EVENT');
    const at=ctx.now(),cue=detectChatCue(text),base=mood??emptyEmotionState(at);
    const next=nextEmotionState(base,{kind:'owner_message',cue,textHash:hash(text)},{now:at})??base;
    const tone=formatLabelTone(next);
    const system=[instruction,tone].filter(Boolean).join('\n');
    const input=JSON.stringify({history,message:text});
    const prompt=system+'\n'+input;
    let reply='';
    if (ctx.config.captureReplies) {
      if (!ctx.service.generate) throw Error('MODEL_UNAVAILABLE');
      const result=await ctx.service.generate(system,input,{tokens:180,signal});
      signal.throwIfAborted();
      if (typeof result!=='string'|| !result.trim()) throw Error('MODEL_UNAVAILABLE');
      reply=safeText(result.trim()).slice(0,500);
    }
    mood=next;
    history=[...history,{message:text,reply}].slice(-5);
    latest={at,round,reason:cue||'neutral',tone,labels:next.labels,valence:next.valence,arousal:next.arousal,
      chars:prompt.length,hash:hash(prompt),hashNorm:hash(prompt.replace(/\s+/g,' ')),text:prompt,reply};
    return view();
  }
  return {view,run};
}
