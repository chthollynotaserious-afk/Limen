import {randomUUID} from 'node:crypto';
import {abortable} from '../../abortable.mjs';

const validId=id=>typeof id==='string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(id);
async function read(req,maximum=32768) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']??'') ||
      req.headers['content-encoding']) throw Error('TYPE');
  if (Number(req.headers['content-length'])>maximum) throw Error('SIZE');
  const chunks=[];
  let total=0;
  for await (const part of req) {
    total+=part.length;
    if (total>maximum) throw Error('SIZE');
    chunks.push(part);
  }
  const input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
  if (!input || typeof input!=='object' || Array.isArray(input)) throw Error('BODY');
  return input;
}

// The authenticated caller has owner-level read access through conversation.
// A caller cannot pick an identity, execute commands or request QQ delivery.
export async function startCalls({signal,timeoutMs,listen,respond,audio}) {
  const requests=new Map(),rooms=new Map();
  let listener;
  const status=()=>({port:listener?.port??null,inFlight:requests.size});
  async function handle({req,res,sendJson}) {
    const fail=(status,code)=>sendJson({ok:false,code},status);
    if (req.method!=='POST') return fail(405,'METHOD');
    const spoken=req.url==='/internal/audio' && !!audio;
    if (!spoken&&!['/internal/chat','/internal/cancel'].includes(req.url)) return fail(404,'PATH');
    if (signal.aborted) return fail(503,'STOPPED');
    let body;
    try {body=await read(req,spoken?2700000:32768);} catch (error) {
      return fail(error.message==='SIZE'?413:error.message==='TYPE'?415:400,'BODY');
    }
    if (signal.aborted || res.destroyed) return;
    if (req.url==='/internal/cancel') {
      if (!validId(body.requestId)) return fail(400,'REQUEST_ID');
      const active=requests.get(body.requestId);
      if (!active) return fail(404,'NOT_RUNNING');
      active.abort();
      return sendJson({ok:true,cancelled:body.requestId});
    }
    const {via,text,requestId=randomUUID(),callId}=body;
    if (!validId(requestId) || (callId!==undefined && !validId(callId)) || !spoken && (via!=='voice' ||
        Object.keys(body).some(k=>!['via','text','requestId','callId'].includes(k)) ||
        typeof text!=='string' || !text.trim() || text.trimStart().startsWith('/') || text.length>8192)) {
      return fail(400,'INVALID_CALL');
    }
    if (requests.has(requestId)) return fail(409,'DUPLICATE');
    if (requests.size>=8 && !rooms.has(callId)) return fail(429,'BUSY');
    const controller=new AbortController();
    const timeout=AbortSignal.timeout(timeoutMs);
    const live=AbortSignal.any([signal,controller.signal,timeout]);
    const interrupt=()=>controller.abort();
    if (callId!==undefined) {
      rooms.get(callId)?.abort();
      rooms.set(callId,controller);
    }
    requests.set(requestId,controller);
    res.once('close',interrupt);
    try {
      if (spoken) {
        const result=await abortable(live,()=>audio({...body,requestId},{signal:live,surface:'voice'}));
        live.throwIfAborted();
        return sendJson(result);
      }
      const reply=await abortable(live,()=>respond(text,{requestId,signal:live}));
      live.throwIfAborted();
      if (!reply) return fail(409,'UNAVAILABLE');
      sendJson({ok:true,reply,requestId});
    } catch (error) {
      if (error.message==='BAD_AUDIO'||error.message==='NO_SPEECH') return fail(400,error.message);
      if (timeout.aborted || error.message==='VOICE_TIMEOUT') return fail(504,'TIMEOUT');
      if (live.aborted) return fail(409,'CANCELLED');
      if (error.message==='DUPLICATE_EVENT') return fail(409,'DUPLICATE');
      if (error.message==='TURN_REJECTED') return fail(429,'BUSY');
      return fail(503,'UNAVAILABLE');
    } finally {
      res.off('close',interrupt);
      requests.delete(requestId);
      if (rooms.get(callId)===controller) rooms.delete(callId);
    }
  }
  listener=await listen(handle);
  if (signal.aborted) {await listener.close();signal.throwIfAborted();}
  return {status,close:async()=>{
    for (const c of requests.values()) c.abort();
    await listener.close();
  }};
}
