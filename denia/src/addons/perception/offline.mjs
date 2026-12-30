import {onnxWorker} from '../../io/speech-onnx.mjs';
import fs from 'node:fs';
import {dataPath} from '../../paths.mjs';
import {safeText} from '../../sensitive.js';
import {convert,ffmpeg} from './process.mjs';
import {wav,pcm16} from '../../io/pcm.mjs';

export function wordBook(spec) {
  const hints=spec.hotwords??[],pairs=spec.corrections??[];
  for (const value of [...hints,...pairs.flatMap(item=>[item.from,item.to])]) {
    if (!value.trim()||safeText(value)!==value || !/^[\p{L}\p{N}_ .-]+$/u.test(value)) throw Error('SPEECH_WORD');
  }
  const prompt=hints.join(', ').slice(0,500);
  function correct(raw) {
    if (typeof raw!=='string') return '';
    let text=raw.trim().slice(0,16000);
    for (const {from,to} of pairs) text=text.replaceAll(from,to).slice(0,16000);
    return text;
  }
  return {prompt,correct};
}

export function offlineTranscriber(spec,hints) {
  const onnx=spec.protocol==='sensevoice'?onnxWorker(spec):null;
  if (!onnx && (spec.tokenEnv || spec.endpoint || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,118}\.bin$/.test(spec.model)))
    throw Error('INVALID_WHISPER_MODEL');
  const file=dataPath('models',spec.model);
  function checkFile() {
    if (onnx) return;
    const st=fs.lstatSync(file,{throwIfNoEntry:false});
    if (!st?.isFile() || st.nlink!==1 || st.size<1024 || fs.realpathSync(file)!==file)
      throw Error('WHISPER_MODEL_UNAVAILABLE');
  }
  checkFile();
  return async(buffer,signal)=>{
    checkFile();
    let pcm;
    try {pcm=pcm16(buffer,90);}
    catch {
      pcm=await convert('ffmpeg',[...ffmpeg,'-vn','-t','90','-ac','1','-ar','16000','-threads','1',
        '-f','s16le','pipe:1'],buffer,signal,2880000);
    }
    let active=0;
    for (let i=0;i<pcm.length-1 && active<80;i+=2) if (Math.abs(pcm.readInt16LE(i))>240) active++;
    if (active<80) return '';
    if (onnx) return JSON.parse((await onnx(pcm,signal)).toString('utf8'));
    // Stdin is named '-' in whisper.cpp. Override the output stem without
    // selecting a file format so segments are printed on the inherited fd.
    // Reopening /dev/stdout fails on Node's socket-backed child pipes.
    const args=['-ng','-t','1','-np','-nt','-of','result','-bs','1','-l',spec.language,'-m',file,...(hints?['--prompt',hints]:[]),'-f','-'];
    const output=await convert('whisper-cli',args,wav(pcm),signal,98304,spec.timeoutMs??120000);
    const value=output.toString('utf8').trim();
    if (/^\[[^\]]{0,100}\]$/.test(value) || /(.{4,60})\1{4}/u.test(value)) return '';
    return value;
  };
}
