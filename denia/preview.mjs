// Run the local Svelte build and one selected Limen profile. No Vite server,
// filesystem routes, browser credentials or public network listener.
import http from 'node:http';
import fs from 'node:fs';
import {once} from 'node:events';
import {parseArgs} from 'node:util';
import {createHash,randomBytes} from 'node:crypto';
import {acceptsLoopback} from './src/channels/local-http.mjs';
import {profiles} from './src/preview/profiles.mjs';
import {validate,failure} from './src/preview/protocol.mjs';

process.umask(0o077);

function build() {
  const file=new URL('../app/dist/index.html',import.meta.url);
  if (!fs.existsSync(file)) throw Error('LIMEN_BUILD_REQUIRED');
  const body=fs.readFileSync(file,'utf8').replaceAll('\r\n','\n');
  const start=body.indexOf('<script type="module"');
  const end=body.indexOf('</script>',start);
  if (start<0 || end<start) throw Error('LIMEN_BUILD_REQUIRED');
  const script=body.slice(body.indexOf('>',start)+1,end);
  const hash=createHash('sha256').update(script).digest('base64');
  return {body,policy:"default-src 'none'; script-src 'sha256-"+hash+"'; style-src 'unsafe-inline'; "+
    "connect-src 'self'; img-src data: blob:; font-src data:; media-src data: blob:; "+
    "object-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'"};
}

async function bodyOf(req) {
  if (req.headers['content-type']?.split(';')[0].trim()!=='application/json') throw Error('BAD_REQUEST');
  const chunks=[];
  let length=0;
  for await (const chunk of req) {
    if ((length+=chunk.length)>32768) throw Error('BAD_REQUEST');
    chunks.push(chunk);
  }
  try {return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}
  catch {throw Error('BAD_REQUEST');}
}

async function main() {
  const {values}=parseArgs({options:{port:{type:'string',default:'0'}}});
  if (!/^\d{1,5}$/.test(values.port) || Number(values.port)>65535) throw Error('LIMEN_PORT_INVALID');
  const html=build();
  const runtime=await profiles();
  const secret=randomBytes(32).toString('base64url');
  const server=http.createServer({requestTimeout:15000,headersTimeout:5000,maxHeaderSize:8192},async(req,res)=>{
    const port=server.address()?.port;
    const cookie='limen_'+port+'='+secret;
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    function json(status,value) {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(value));
    }
    const deny=()=>json(403,{error:'DENIED',message:'本机连接已过期，请重新打开启动地址。'});
    try {
      if (!port || !acceptsLoopback(req,port,true)) return deny();
      if (req.method==='GET' && req.url==='/ready') return json(200,{ok:true});
      if (req.method==='GET' && req.url==='/') {
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':html.policy,
          'X-Frame-Options':'DENY','Permissions-Policy':'camera=(), microphone=(), geolocation=()',
          'Set-Cookie':cookie+'; HttpOnly; SameSite=Strict; Path=/api/'});
        return res.end(html.body);
      }
      if (req.method!=='POST' || !/^\/api\/[a-z]+$/.test(req.url)) return json(404,{error:'NOT_FOUND'});
      if (req.headers.origin!=='http://127.0.0.1:'+port || req.headers['x-limen']!=='1' ||
          !req.headers.cookie?.split(/;\s*/).includes(cookie)) return deny();
      const action=req.url.slice(5);
      const data=validate(action,await bodyOf(req));
      // A browser may disconnect after committing a turn. Let the receipt
      // finish so an explicit retry can return the original answer.
      json(200,await runtime.request(action,data));
    } catch(error) {json(...failure(error.message));}
  });
  server.maxConnections=32;
  const stopped=new AbortController();
  const stop=()=>stopped.abort();
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  try {
    server.listen(Number(values.port),'127.0.0.1');
    await once(server,'listening');
    process.stdout.write('LIMEN_READY http://127.0.0.1:'+server.address().port+'/\n');
    if (!stopped.signal.aborted) await once(stopped.signal,'abort');
  } finally {
    server.close();
    server.closeAllConnections();
    await runtime.close();
    process.off('SIGINT',stop);
    process.off('SIGTERM',stop);
  }
}

main().catch(error=>{
  const code=error.code==='EADDRINUSE'?'LIMEN_PORT_BUSY':
    error.message==='DENIA_HOME_BUSY'?'LIMEN_HOME_BUSY':
    /^(LIMEN_[A-Z_]+|ROLE_MISSING|PROFILE_STOPPED)$/.test(error.message)?error.message:'LIMEN_START_FAILED';
  process.stderr.write(code+(code==='LIMEN_BUILD_REQUIRED'?' · npm --prefix app run build':'')+'\n');
  process.exitCode=1;
});
