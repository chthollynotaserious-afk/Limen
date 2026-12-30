import http from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';

export const surfaces=Object.freeze(['ADMIN','APP','TOOLS','CALL','WAKE','ONEBOT','CONSOLE','VISUAL']);

export function acceptsLoopback(req,port,admin=false) {
  const host='127.0.0.1:'+port;
  const origin=req.headers.origin;
  const blocked=Object.keys(req.headers).some(k=>/^(?:x-agent-token|x-agent-call|forwarded|x-forwarded-.*|x-original-url|x-rewrite-url)$/.test(k));
  return !(req.headers.host!==host || req.headersDistinct.host?.length!==1 || blocked ||
      (origin!==undefined && (!admin || origin!=='http://'+host || req.headersDistinct.origin.length!==1)) ||
      (req.headers['sec-fetch-site'] && !['none','same-origin'].includes(req.headers['sec-fetch-site'])));
}

// Every surface has a distinct credential. The only unauthenticated files
// permitted by this transport are the admin application's static resources.
export async function listenPrivate({port,token,kind,exclude=[],auth='bearer',assets},handle) {
  const other=surfaces.filter(k=>k!==kind).map(k=>process.env['DENIA_'+k+'_TOKEN']);
  if (!Number.isInteger(port) || port<0 || port>65535 || typeof token!=='string' ||
      !/^[!-~]{32,256}$/.test(token) || exclude.includes(token) || other.includes(token) || (assets && kind!=='ADMIN')) {
    throw Error(kind+'_CONFIG');
  }
  if (auth!=='bearer' && !(auth==='internal' && kind==='CALL')) throw Error(kind+'_CONFIG');
  const credential=auth==='internal'?'x-denia-internal':'authorization';
  const conflicting=auth==='internal'?'authorization':'x-denia-internal';
  const expected=Buffer.from((auth==='internal'?'':'Bearer ')+token);
  const server=http.createServer({requestTimeout:15000,headersTimeout:5000,maxHeaderSize:8192},async(req,res)=>{
    const cancel=new AbortController();
    res.once('close',()=>{if(!res.writableEnded) cancel.abort(Error('DISCONNECTED'));});
    const sendJson=(data,status=200)=>{
      if (res.writableEnded || res.destroyed) return;
      const body=JSON.stringify(data);
      res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store',
        'x-content-type-options':'nosniff','cross-origin-resource-policy':'same-origin',connection:'close'});
      res.end(body);
    };
    try {
      if (!acceptsLoopback(req,server.address()?.port,kind==='ADMIN') || conflicting in req.headers) {
        return sendJson({ok:false},403);
      }
      if (assets && req.method==='GET' && Object.hasOwn(assets,req.url)) {
        const {type,body}=assets[req.url];
        res.writeHead(200,{'content-type':type+'; charset=utf-8','cache-control':'no-store',
          'content-security-policy':"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src blob:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
          'x-frame-options':'DENY','x-content-type-options':'nosniff','referrer-policy':'no-referrer',
          'cross-origin-resource-policy':'same-origin',connection:'close'});
        return res.end(body);
      }
      const supplied=Buffer.from(req.headers[credential]??'');
      if (supplied.length!==expected.length || !timingSafeEqual(expected,supplied) || req.headersDistinct[credential]?.length!==1) {
        return sendJson({ok:false,code:'UNAUTHORIZED'},kind==='APP'?401:403);
      }
      await handle({req,res,sendJson,signal:cancel.signal});
      if (!res.writableEnded) sendJson({ok:false},404);
    } catch {sendJson({ok:false},500);}
  });
  server.maxConnections=32;
  server.listen(port,'127.0.0.1');
  await once(server,'listening');
  let closing;
  return Object.freeze({
    port:server.address().port,
    close:()=>closing??=new Promise(resolve=>{
      server.close(resolve);
      server.closeAllConnections();
    }),
  });
}
