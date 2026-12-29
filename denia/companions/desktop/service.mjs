import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {listenPrivate} from '../../src/channels/local-http.mjs';
import {readJsonBody} from '../../src/io/body.mjs';
import {localPower} from './power.mjs';
import {windowsSession} from './windows.mjs';
import {browserSession} from './browser.mjs';

const valid=value=>typeof value==='string' && /^[a-f0-9]{12}$/.test(value);
export async function serve({home,port=0,token,headless=true,pages=[],windows,allowLocalPower},deps) {
  if (!home || !path.isAbsolute(home)) throw Error('DESKTOP_HOME');
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  const file=path.join(home,'browser.sqlite'),state=fs.lstatSync(file,{throwIfNoEntry:false});
  if (fs.realpathSync(home)!==home || state && (!state.isFile() || state.nlink!==1)) throw Error('DESKTOP_HOME');
  const db=new DatabaseSync(file);
  let browser,server,busy,timer,closing=false;
  try {
    fs.chmodSync(file,0o600);
    db.exec('CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY,title TEXT,body TEXT,at INTEGER);'+
      'CREATE TABLE IF NOT EXISTS actions (id TEXT PRIMARY KEY,expires INTEGER);');
    const claim=db.prepare('INSERT OR IGNORE INTO actions VALUES(?,?)');
    const clear=db.prepare('DELETE FROM actions WHERE expires<?');
    const power=localPower(allowLocalPower,deps?.terminal);
    const native=windowsSession(windows,deps);
    browser=browserSession(db,{headless,pages});
    const expire=()=>{
      busy=browser.closeWindows().catch(()=>{}).finally(()=>{busy=null;});
    };
    async function handle({req,signal,sendJson}) {
      if (req.method!=='POST' || req.url!=='/action') return sendJson({ok:false},404);
      let body;
      try {body=await readJsonBody(req,6000);} catch {return sendJson({ok:false},400);}
      const {task,id,type,expiresAt}=body,now=Date.now();
      if (!valid(task)||!valid(id)||typeof type!=='string'||!Number.isSafeInteger(expiresAt)||
          expiresAt<=now||expiresAt>now+60000||Object.keys(body).length!==5)
        return sendJson({ok:false},400);
      if (busy||closing) return sendJson({ok:false},409);
      signal.throwIfAborted();
      clear.run(now-86400000);
      if (!claim.run(id,expiresAt).changes) return sendJson({ok:false},409);
      if (type==='power' && (!power||!claim.run('power:'+task,expiresAt).changes)) return sendJson({ok:false},409);
      if (type==='arknights_daily' && !claim.run('daily:'+task,expiresAt).changes) return sendJson({ok:false},409);
      clearTimeout(timer);
      try {
        busy=type==='power'?power(body,signal):native?.handles(body.params?.app)?native.run(body,signal):browser.run(body);
        const value=await busy;
        if (signal.aborted||Date.now()>=expiresAt) throw Error('EXPIRED');
        sendJson({ok:true,task,id,...value});
      } catch {sendJson({ok:false},409);}
      finally {
        busy=null;
        if (!closing) timer=setTimeout(expire,300000).unref();
      }
    }
    server=await listenPrivate({port,token,kind:'DESKTOP'},handle);
    return {port:server.port,async close(){
      if (closing) return;
      closing=true;
      clearTimeout(timer);
      await server.close();
      await busy?.catch(()=>{});
      native?.close();
      try {await browser.close();} finally {db.close();}
    }};
  } catch(error) {await browser?.close();db.close();throw error;}
}
