// A second machine can use two user-managed loopback tunnels. The provider
// URL and credentials stay in this process, never in a job or its response.
import {setTimeout as pause} from 'node:timers/promises';
import {endpoint} from '../src/io/local-client.mjs';
import {loopback} from '../src/model.mjs';

export async function processVisualJob({port,worker='local',token,provider,protocol='openai',signal}) {
  if (!Number.isInteger(port)||port<1||port>65535||!['openai','webui'].includes(protocol)||
    !/^[!-~]{32,256}$/.test(token??'')) throw Error('WORKER_CONFIG');
  const local='http://127.0.0.1:'+port;
  if (new URL(loopback(provider.endpoint,'http:')).origin===local) throw Error('WORKER_CONFIG');
  const render=endpoint(provider);
  const request=(action,params,signal)=>endpoint({endpoint:local+'/v1/visual/'+action,timeoutMs:10000})(
    params,{signal,headers:{authorization:'Bearer '+token},limit:32768});
  const {lease,ttl}=await request('connect',{worker},signal);
  let monitor,job;
  const end=new AbortController();
  const live=signal?AbortSignal.any([signal,end.signal]):end.signal;
  try {
    ({job}=await request('claim',{lease},live));
    if (!job) return {result:'idle'};
    monitor=(async()=>{
      while (!live.aborted) {
        await pause(Math.max(500,Math.min(ttl/3,4000)),null,{signal:live});
        const beat=await request('heartbeat',{lease},live);
        if (beat.active!==job.id) throw Error('WITHDRAWN');
      }
    })().catch(()=>end.abort());
    const {prompt,width,height,steps,model}=job;
    const payload=protocol==='webui'?{prompt,width,height,steps,batch_size:1}:
      {model,prompt,size:width+'x'+height,n:1,response_format:'b64_json'};
    const deadline=AbortSignal.timeout(Math.max(1,Math.min(180000,job.deadline-Date.now())));
    const result=await render(payload,{signal:AbortSignal.any([live,deadline]),limit:4194304});
    const bytes=result?.data?.[0]?.b64_json??result?.images?.[0];
    if (typeof bytes!=='string'||bytes.length>2800000) throw Error('WORKER_OUTPUT');
    const receipt=await request('complete',{lease,id:job.id,bytes},live);
    return {result:receipt.state,id:job.id};
  } catch {
    if (job && !live.aborted) await request('fail',{lease,id:job.id},live).catch(()=>{});
    throw Error('WORKER_UNCONFIRMED');
  } finally {
    end.abort();
    await monitor;
    await request('release',{lease}).catch(()=>{});
  }
}
