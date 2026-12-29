import {randomUUID} from 'node:crypto';
import {pcm16} from '../io/pcm.mjs';
import {safeText} from '../sensitive.js';

function recording(audio) {
  if (audio?.mediaType!=='audio/wav' || typeof audio?.data!=='string' || audio.data.length>2560060) throw Error('BAD_AUDIO');
  const buffer=Buffer.from(audio.data,'base64');
  if (buffer.toString('base64')!==audio.data) throw Error('BAD_AUDIO');
  const pcm=pcm16(buffer);
  let active=0;
  for (let i=0;i<pcm.length&&active<80;i+=2) if (Math.abs(pcm.readInt16LE(i))>240) active++;
  if (active<80) throw Error('NO_SPEECH');
  return {kind:'record',buffer};
}

// Keep the entire recognition, inference and synthesis operation in one
// owner's turn. Interruption cannot leave an unplayed reply in recall.
export function audioConversation(app,turn) {
  const {host,identity,store,queue}=app;
  const active=new Map(),rooms=new Map();
  async function run(body,{signal,surface='voice'}={}) {
    const {requestId=randomUUID(),callId}=body;
    const valid=id=>typeof id==='string'&&/^[a-zA-Z0-9_.:-]{1,128}$/.test(id);
    if (!valid(requestId) || callId!==undefined&&!valid(callId) || !['phone','web','voice'].includes(surface) ||
        Object.keys(body).some(k=>!['audio','requestId','callId'].includes(k))) throw Error('BAD_AUDIO');
    const provider=host.getPluginInstance('voice');
    if (!provider?.audioCalls || !provider.render || !host.getStatusHook('perception')?.speech) throw Error('MEDIA_UNAVAILABLE');
    const item=recording(body.audio),event=surface+':'+requestId;
    const channel=callId?surface+':'+callId:null;
    if (active.has(event)||store.seen(identity.room,event)) throw Error('DUPLICATE_EVENT');
    if (active.size>=4 && !rooms.has(channel)) throw Error('TURN_REJECTED');
    const cancel=new AbortController();
    const deadline=AbortSignal.timeout(provider.audioCalls.timeoutMs);
    const live=AbortSignal.any([cancel.signal,signal,deadline,provider.audioCalls.signal].filter(Boolean));
    live.throwIfAborted();
    active.set(event,cancel);
    if (channel) {rooms.get(channel)?.abort();rooms.set(channel,cancel);}
    try {
      return await queue.enqueue(async current=>{
        if (store.seen(identity.room,event)) throw Error('DUPLICATE_EVENT');
        const result=await host.perceive({key:identity.key,isOwner:true,attachments:[item],signal:current});
        current.throwIfAborted();
        const heard=result?.items?.[0]?.text?.trim();
        const text=heard?.replace(/^\[语气 [^\]]+\]\s*/u,'').trim();
        if (!text || text.startsWith('/') || heard.length>4000 || /(\*\*\*|\[CQ:)/i.test(heard) ||
            safeText(heard)!==heard) throw Error('NO_SPEECH');
        let audio;
        const render=async reply=>{
          if (!reply || reply.length>500 || /https?:\/\/|\*\*\*|\[CQ:/i.test(reply)) return;
          try {
            const bytes=await provider.render(reply,current);
            current.throwIfAborted();
            if (Buffer.isBuffer(bytes)&&bytes.length>44&&bytes.length<=8388608&&bytes.toString('ascii',0,4)==='RIFF'&&
                bytes.toString('ascii',8,12)==='WAVE' && bytes.readUInt32LE(4)<=bytes.length-8)
              audio={mediaType:'audio/wav',data:bytes.toString('base64')};
          } catch {current.throwIfAborted();}
        };
        app.state.routines?.inbound();
        const reply=await turn({text:'[语音识别，可能有错字] '+heard,event,destination:identity.key,
          inline:true,surface,signal:current,render,voiceInput:true});
        current.throwIfAborted();
        if (!reply) throw Error('CHAT_UNAVAILABLE');
        return {ok:true,requestId,transcript:text,reply,audio:audio??null,...(!audio?{fallback:'text'}:{})};
      },live);
    } catch(error) {
      if (deadline.aborted) throw Error('VOICE_TIMEOUT');
      if (live.aborted) throw Error('CANCELLED');
      throw error;
    } finally {
      active.delete(event);
      if (channel&&rooms.get(channel)===cancel) rooms.delete(channel);
    }
  }
  return {run};
}
