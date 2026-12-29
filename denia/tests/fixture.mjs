import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {once} from 'node:events';
import {createServer} from 'node:http';

export function temporaryHome(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-local-'));
  process.env.DENIA_HOME=home;
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:2}));
  return home;
}

export async function localServer(t,handle) {
  const calls=[];
  const server=createServer(async(req,res)=>{
    try {
      const parts=[];
      for await (const part of req) parts.push(part);
      const raw=Buffer.concat(parts);
      const item={headers:req.headers,url:req.url,method:req.method,raw,
        data:raw.length && req.headers['content-type']?.includes('json')?JSON.parse(raw):undefined};
      calls.push(item);
      const value=await handle(item,res);
      if (!res.writableEnded && value!==undefined) res.end(Buffer.isBuffer(value)?value:JSON.stringify(value));
    } catch {res.writeHead(500);res.end();}
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(done=>{server.close(done);server.closeAllConnections();}));
  return {base:'http://127.0.0.1:'+server.address().port,calls};
}

export function silentWav() {
  const wav=Buffer.alloc(364);
  wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);
  wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);
  wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);
  wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
  wav.write('data',36);wav.writeUInt32LE(320,40);
  return wav;
}
