import {onnxWorker} from '../../io/speech-onnx.mjs';
import {convert} from '../../io/convert.mjs';
import {wav} from '../../io/pcm.mjs';
import {detectVoiceRequest} from './communication-engine.js';
import {endpoint} from '../../io/local-client.mjs';
import {safeText} from '../../sensitive.js';

export function speechProvider(spec,approvedDirectory) {
  if (spec.protocol==='melo') {
    const generate=onnxWorker(spec,approvedDirectory);
    return async({text,signal})=>{
      if (!text?.trim() || text.length>500 || safeText(text)!==text || /[\0<>]/.test(text)) throw Error('INVALID_SPEECH');
      return generate(Buffer.from(text),signal);
    };
  }
  if (spec.protocol==='espeak') {
    const lang=spec.voice==='default'?spec.language:spec.voice;
    if (spec.endpoint||spec.tokenEnv||spec.refAudio||!(/^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(lang))) throw Error('VOICE_LOCAL_CONFIG');
    return async ({text,signal})=>{
      if (!text||text.length>500||safeText(text)!==text||/[\0<>]|\[\[/.test(text)) throw Error('INVALID_SPEECH');
      const data=await convert('espeak-ng',['--stdin','--stdout','-v',lang,'-s',String(spec.speed??155)],
        Buffer.from(text+'\n'),signal,8388608,spec.timeoutMs??60000);
      if (data.length<1000||data.toString('ascii',0,4)!=='RIFF'||data.toString('ascii',8,16)!=='WAVEfmt '||
          data.readUInt16LE(20)!==1||data.readUInt16LE(22)!==1||data.readUInt16LE(34)!==16||
          data.toString('ascii',36,40)!=='data') throw Error('INVALID_SPEECH_AUDIO');
      return wav(data.subarray(44),data.readUInt32LE(24));
    };
  }
  const call=endpoint(spec);
  if (spec.protocol==='sovits' && !spec.refAudio) throw Error('REFERENCE_AUDIO_REQUIRED');
  return async ({text,signal,voice=spec.voice})=>{
    if (!text || text.length>500 || safeText(text)!==text) throw Error('INVALID_SPEECH');
    const request=spec.protocol==='sovits'?{
      text,text_lang:spec.language,ref_audio_path:spec.refAudio,prompt_text:spec.promptText??'',
      prompt_lang:spec.language,text_split_method:'cut5',batch_size:1,media_type:'wav',streaming_mode:0,
    }:{model:spec.model,voice,input:text,response_format:'wav'};
    const data=await call(request,{signal,raw:true,limit:8*1024*1024});
    if (data.length<44 || data.toString('ascii',0,4)!=='RIFF' ||
        data.toString('ascii',8,12)!=='WAVE' || data.readUInt32LE(4)>data.length-8) {
      throw Error('INVALID_SPEECH_AUDIO');
    }
    return data;
  };
}

export function bindVoiceReplies(ctx,service) {
  if (!service.canSpeak || ctx.config.replyMode==='text') return;
  ctx.registerReplyMedia(async ({text,userMessage,signal})=>{
    if (/(?:别|不要|不用|不想|不许|甭)(?:用|发|说|来)?(?:语音|声音)/.test(userMessage)) return;
    if (text.length>120 || /https?:\/\/|[\r\n]|\*\*\*|[<>{}]/.test(text) || safeText(text)!==text) return;
    const policy=ctx.config.replyMode==='rules'?service.replyPolicy:null;
    const revision=policy && service.communication.getConfig();
    if (policy) {
      const explicitVoice=detectVoiceRequest(userMessage);
      const decision=policy.evaluate({text,explicitVoice,isOwner:true,channel:'qq'});
      if (decision.modality!=='QQ_VOICE') {
        if (revision.enabled) policy.remember(false);
        return;
      }
    }
    const buffer=await service.synthesize({text,signal});
    signal.throwIfAborted();
    if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length>service.recordLimit) return;
    // Reserve before handing the recording to the external channel. A lost
    // receipt must not authorize another attempt, including after restart.
    if (policy) {
      if (revision!==service.communication.getConfig()) return;
      policy.remember(true);
    }
    return {kind:'record',buffer};
  });
}
