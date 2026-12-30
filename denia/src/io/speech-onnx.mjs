import fs from 'node:fs';
import path from 'node:path';
import {dataPath} from '../paths.mjs';
import {convert} from './convert.mjs';

export const meloFiles=Object.freeze(['model.onnx','tokens.txt','lexicon.txt','phone.fst','date.fst','number.fst','new_heteronym.fst']);
const files={
  sensevoice:['model.int8.onnx','tokens.txt'],
  melo:meloFiles,
};

// Model locations are selected by the local operator only. No archives,
// script names or model paths from a conversation enter this interface.
export function onnxWorker(spec,approvedDirectory) {
  const {protocol,model,language,timeoutMs=120000}=spec;
  const recognize=protocol==='sensevoice';
  if (spec.tokenEnv || spec.endpoint || spec.refAudio || spec.promptText || spec.hotwords?.length ||
      !Object.hasOwn(files,protocol) || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,119}$/.test(model) ||
      (recognize && !['auto','zh','en','ja','ko','yue'].includes(language)) ||
      (!recognize && spec.voice && spec.voice!=='default')) throw Error('INVALID_SPEECH_CONFIG');
  const dir=approvedDirectory??dataPath('models',model);
  function verify() {
    if (dir.includes(',')) throw Error('INVALID_SPEECH_DIRECTORY');
    for (const name of files[protocol]) {
      const file=path.join(dir,name);
      const stat=fs.lstatSync(file,{throwIfNoEntry:false});
      if (!stat?.isFile() || !stat.size || stat.nlink!==1 || fs.realpathSync(file)!==file) throw Error('SPEECH_MODEL_UNAVAILABLE');
    }
  }
  verify();
  return async(buffer,signal)=>{
    signal.throwIfAborted();
    verify();
    return convert('speech-onnx',[protocol,dir,recognize?language:String(spec.speed??155)],
      buffer,signal,recognize?98304:8388608,timeoutMs);
  };
}
