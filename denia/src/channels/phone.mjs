import {pcm16} from '../io/pcm.mjs';
import {localAvatar as avatar} from './avatar.mjs';
import {validateMedia} from './media.mjs';
import {readJsonBody} from '../io/body.mjs';
import {listenPrivate} from './local-http.mjs';
import {phoneCatalog,phoneCommand} from './phone-commands.mjs';

const mediaType=buffer=>buffer[0]===137?'image/png':buffer[0]===255?'image/jpeg':
  buffer.toString('ascii',0,3)==='GIF'?'image/gif':'image/webp';
function bytes(data,max) {
  if (typeof data!=='string' || !data || data.length>Math.ceil(max/3)*4) throw Error('BAD_MEDIA');
  const buffer=Buffer.from(data,'base64');
  if (buffer.length>max || buffer.toString('base64')!==data) throw Error('BAD_MEDIA');
  return buffer;
}
export function picture(image) {
  const buffer=bytes(image?.data,3*1024*1024);
  if (mediaType(buffer)!==image?.mediaType) throw Error('BAD_MEDIA');
  return validateMedia({kind:'image',buffer});
}
export function recording(audio) {
  const buffer=bytes(audio?.data,1920044);
  if (audio?.mediaType!=='audio/wav') throw Error('BAD_AUDIO');
  pcm16(buffer);
  return {kind:'record',buffer};
}

export async function inlineChat(core,body,signal,surface) {
  const text=body.text??'';
  if (typeof text!=='string' || text.length>8192 || text.trimStart().startsWith('/') || (!text.trim() && !body.image))
    throw Error('BAD_REQUEST');
  const attachments=body.image?[picture(body.image)]:[];
  const reply=await core.respond(body.via==='voice'?'[语音转文字，可能有错字] '+text:text,
    {requestId:body.requestId,surface,signal,attachments});
  if (reply===undefined) throw Error('CHAT_UNAVAILABLE');
  return {ok:true,reply};
}

export function listenApp(core,config) {
  const {owner,host}=core;
  let calls=0,transcribing=false;
  const recent=[];
  const vision=()=>host.getStatusHook('perception');
  return listenPrivate({port:config.appPort,kind:'APP',token:process.env.DENIA_APP_TOKEN},async({req,sendJson,signal})=>{
    const fail=(code,status=400)=>sendJson({ok:false,code},status);
    const get=req.method==='GET',url=req.url;
    if (get && url==='/v1/app/ping') {
      const media=vision();
      const features=['chat','command'];
      if (media?.speech) features.push('voice');
      if (media?.speech&&host.getStatusHook('voice')?.audioCalls) features.push('audio-call');
      if (media?.ocr || media?.vision) features.push('image');
      try {avatar();features.push('avatar');} catch {}
      return sendJson({ok:true,serverTimeMs:Date.now(),apiVersion:1,features});
    }
    if (get && /^\/v1\/app\/avatar(?:\?sha=[a-f0-9]{64})?$/.test(url)) {
      try {return sendJson(avatar(url.split('=')[1]));} catch {return fail('AVATAR_UNAVAILABLE',404);}
    }
    if (get && url==='/v1/app/commands') {
      const groups=phoneCatalog(owner);
      return sendJson({ok:true,groups,qqOnlyNote:'外发、账户授权和付款码等操作请使用主人私聊。'});
    }
    if (req.method!=='POST' || !['/v1/app/command','/v1/app/chat','/v1/app/transcribe','/v1/app/voice'].includes(url)) return fail('NOT_FOUND',404);
    if (calls>=4) return fail('BUSY',429);
    calls++;
    try {
      const body=await readJsonBody(req,url.endsWith('command')?8192:5*1024*1024);
      if (url.endsWith('command')) return sendJson(await phoneCommand(core,body,signal));
      if (url.endsWith('/voice')) return sendJson(await core.audio(body,{surface:'phone',signal}));
      if (url.endsWith('transcribe')) {
        if (!vision()?.speech) return fail('VOICE_UNAVAILABLE',404);
        if (transcribing) return fail('BUSY',429);
        const start=performance.now();
        while (recent.length && recent[0]<=start-60000) recent.shift();
        if (recent.length>=6) return fail('RATE_LIMIT',429);
        const clip=recording(body.audio);
        const durationMs=Math.round((clip.buffer.length-44)/32);
        transcribing=true;
        recent.push(start);
        try {
          const result=await owner.perceive([clip],signal);
          const text=result?.items?.[0]?.text?.replace(/^\[语气 [^\]]+\]\s*/,'');
          const ms=Math.round(performance.now()-start);
          return text?sendJson({ok:true,text,ms,durationMs}):fail('NO_SPEECH',200);
        } finally {
          clip.buffer.fill(0);
          transcribing=false;
        }
      }
      return sendJson(await inlineChat(core,body,signal,'phone'));
    } catch(err) {
      const codes={CONFIRM_REQUIRED:428,UNKNOWN_COMMAND:404,BODY_LIMIT:413,TURN_REJECTED:429,
        CANCELLED:409,NO_SPEECH:422,BAD_AUDIO:400,VOICE_TIMEOUT:504,MEDIA_UNAVAILABLE:404,
        DUPLICATE_EVENT:409,CHAT_UNAVAILABLE:503,INLINE_DENIED:403,COMMAND_UNAVAILABLE:503};
      const code=Object.hasOwn(codes,err.message)?err.message:'BAD_BODY';
      return fail(code,codes[code]??400);
    } finally {calls--;}
  });
}
