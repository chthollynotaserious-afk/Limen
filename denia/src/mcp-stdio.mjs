// STDIO client for an existing independent tools listener. No second
// workspace writer, child model or messaging account is started.
import {createInterface} from 'node:readline';
import {once} from 'node:events';

const port=Number(process.env.DENIA_TOOLS_PORT);
const token=process.env.DENIA_TOOLS_TOKEN;
if (!Number.isInteger(port) || port<1 || port>65535 || !/^[!-~]{32,256}$/.test(token??'')) {
  process.stderr.write('TOOLS_CONFIG\n');
  process.exitCode=1;
} else {
  const lines=createInterface({input:process.stdin,crlfDelay:Infinity});
  const pending=new Set();
  const lifetime=new AbortController();
  const stop=()=>{lifetime.abort();lines.close();};
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  const send=async value=>{
    if (!process.stdout.write(JSON.stringify(value)+'\n')) await once(process.stdout,'drain');
  };
  async function forward(line) {
    let input;
    try {
      if (Buffer.byteLength(line)>65536) throw Error('LIMIT');
      input=JSON.parse(line);
    } catch {return send({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}});}
    try {
      const response=await fetch('http://127.0.0.1:'+port+'/mcp',{method:'POST',redirect:'error',
        headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream'},
        body:line,signal:AbortSignal.any([lifetime.signal,AbortSignal.timeout(320000)])});
      if (response.status===202) return;
      const value=await response.json();
      if (value.jsonrpc!=='2.0') throw Error('INVALID_RESPONSE');
      await send(value);
    } catch {
      if (input?.id!==undefined) await send({jsonrpc:'2.0',id:input.id,error:{code:-32000,message:'Tools endpoint unavailable'}});
    }
  }
  for await (const line of lines) {
    if (!line.trim()) continue;
    if (pending.size>=16) await Promise.race(pending);
    const request=forward(line).finally(()=>pending.delete(request));
    pending.add(request);
  }
  await Promise.allSettled(pending);
}
