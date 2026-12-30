import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {listenLocal} from '../src/console.mjs';

const cwd=fileURLToPath(new URL('../',import.meta.url));
const auth=secret=>({authorization:'Bearer '+secret});
test('service stays available without stdin, never echoes a voice reply, and releases sockets on SIGTERM',
  {timeout:15000},async t=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-service-'));
    const model=http.createServer(async(req,res)=>{
      let input='';
      for await(const chunk of req) input+=chunk;
      assert.equal(JSON.parse(input).messages.at(-1).content,'gateway-test');
      res.end(JSON.stringify({choices:[{message:{content:'voice-answer'}}]}));
    });
    model.listen(0,'127.0.0.1');await once(model,'listening');
    const token=randomUUID(),consoleToken=randomUUID();
    const env={HOME:home,DENIA_HOME:home,PATH:process.env.PATH,
      DENIA_CALL_TOKEN:token,DENIA_CONSOLE_TOKEN:consoleToken};
    let app;
    t.after(async()=>{
      if (app && app.exitCode===null && !app.signalCode) app.kill('SIGKILL');
      model.closeAllConnections();await new Promise(resolve=>model.close(resolve));
      fs.rmSync(home,{recursive:true,force:true});
    });
    const invalid=spawnSync(process.execPath,['main.mjs','--serve'],{cwd,env,encoding:'utf8',timeout:4000});
    assert.equal(invalid.status,1);
    assert.match(invalid.stderr,/SERVICE_LISTENER_REQUIRED/);
    fs.writeFileSync(path.join(home,'config.json'),JSON.stringify({
      consolePort:0,plugins:{voice:{enabled:true,callPort:0}},
      model:{name:'fixture',endpoint:'http://127.0.0.1:'+model.address().port+'/v1/chat/completions'},
    }));
    app=spawn(process.execPath,['main.mjs','--serve'],{cwd,env,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='',endpoints;
    app.stdout.on('data',chunk=>{stdout+=chunk;});
    const exited=once(app,'exit');
    const lines=createInterface({input:app.stderr});
    for await(const line of lines) {
      stderr+=line;
      if (line.startsWith('DENIA_ENDPOINTS ')) endpoints=JSON.parse(line.slice('DENIA_ENDPOINTS '.length));
      if (line==='DENIA_READY') break;
    }
    assert.ok(endpoints?.voice && endpoints.console,stderr);
    const url='http://127.0.0.1:'+endpoints.voice+'/internal/chat';
    const result=await fetch(url,{method:'POST',headers:{...auth(token),'content-type':'application/json'},
      body:JSON.stringify({via:'voice',text:'gateway-test',requestId:'check-served'})});
    assert.equal((await result.json()).reply,'voice-answer');
    const status='http://127.0.0.1:'+endpoints.console+'/api/status';
    assert.equal((await fetch(status,{headers:auth(token)})).status,403);
    const authorized=await fetch(status,{headers:auth(consoleToken)});
    assert.equal((await authorized.json()).data.activeCount,1);
    app.kill('SIGTERM');
    const [code,signal]=await exited;
    assert.deepEqual([code,signal],[0,null]);
    assert.equal(stdout,'');
    assert.ok(!stderr.includes(token) && !stderr.includes(consoleToken));
    await assert.rejects(fetch(url));
    await assert.rejects(fetch(status));
  });

test('a read endpoint is visible only for its approved plugin and receives no HTTP credentials',async t=>{
  const token=randomUUID(),route='/api/bili/status';
  let id='other',seen;
  const core={reads:{},host:{
    listRoutes:()=>[{method:'GET',path:route,pluginId:id}],
    handleHttpRoute:({req,sendJson})=>{seen=req;sendJson({ok:true});},
  }};
  const server=await listenLocal(core,0,token);
  t.after(()=>server.close());
  const read=()=>fetch('http://127.0.0.1:'+server.port+route,{headers:auth(token)});
  assert.equal((await read()).status,404);
  assert.equal(seen,undefined);
  id='bili';
  assert.equal((await read()).status,200);
  assert.deepEqual(seen,{method:'GET',headers:{}});
});
