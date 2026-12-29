import {localModel,loopback} from '../model.mjs';
import {failure} from './protocol.mjs';

// Optional for a local provider that requires authentication. Never bind a
// server-side credential to an address supplied by the browser alone.
export function inference(env) {
  const timeoutMs=Number(env.LIMEN_MODEL_TIMEOUT_MS??30000);
  if (!Number.isInteger(timeoutMs)||timeoutMs<1000||timeoutMs>180000) throw Error('LIMEN_TIMEOUT_INVALID');
  const token=env.LIMEN_MODEL_TOKEN;
  let target;
  if (token) {
    try {target=loopback(env.LIMEN_MODEL_ENDPOINT,'http:');}
    catch {throw Error('LIMEN_TOKEN_TARGET_REQUIRED');}
    if (!/^[!-~]{8,512}$/.test(token)) throw Error('LIMEN_TOKEN_INVALID');
  }
  const request=(url,init)=>{
    if (target===url) init.headers.authorization='Bearer '+token;
    return fetch(url,init);
  };
  return async (model,messages,options)=>{
    if (!model) throw Error('MODEL_UNCONFIGURED');
    try {
      const answer=await localModel({...model,timeoutMs},request)(messages,options);
      if (token && answer.includes(token)) throw Error('MODEL_RESPONSE');
      return answer;
    } catch (error) {
      if (error.name==='TimeoutError') throw Error('MODEL_TIMEOUT');
      if (error instanceof TypeError) throw Error('MODEL_NETWORK');
      if (failure(error.message)[0]===502) throw error;
      throw Error('MODEL_RESPONSE');
    }
  };
}
