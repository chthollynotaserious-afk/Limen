// Invoked by scripts/check-isolation.sh inside a new mount, PID and network
// namespace. The only service in the initial namespace is the test's model.
import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {fullProfile,allModules} from './full-profile.mjs';
import {createDenia} from '../src/core.mjs';
import {openEndpoints} from '../src/channels/endpoints.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';

assert.equal(process.cwd(),'/package/denia');
assert.equal(process.env.DENIA_HOME,'/data/home');
assert.deepEqual(Object.keys(os.networkInterfaces()),['lo']);
// Node 22's --permission disables fsync even on granted files. The
// read-only mount, empty root and isolated interfaces enforce this test.
assert.throws(()=>fs.writeFileSync('/package/denia/write-probe','',{flag:'wx'}),{code:'EROFS'});
for (const dir of ['/bin','/etc','/home','/srv','/opt','/usr/bin']) assert.ok(!fs.existsSync(dir),dir);
const profile=process.argv[2];
const expected=profile==='bare'?[]:allModules();
if (profile==='bare') for (const dir of ['src/plugins','src/addons','node_modules']) assert.equal(fs.existsSync(dir),false);
assert.equal(expected.length,profile==='bare'?0:30);
const report={profile,interfaces:Object.keys(os.networkInterfaces()),modules:expected.length};
for (const kind of ['ADMIN','CONSOLE','APP','TOOLS','VISUAL','CALL','WAKE']) {
  process.env['DENIA_'+kind+'_TOKEN']=randomUUID();
}
const served=[];
const server=createServer(async(req,res)=>{
  let raw='';
  for await(const chunk of req) raw+=chunk;
  const body=JSON.parse(raw);
  served.push(req.url);
  assert.equal(req.url,'/model');
  assert.ok(body.messages.length>=2);
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({choices:[{message:{content:'独立模型回执'}}],usage:{total_tokens:50}}));
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
const config={...(profile==='bare'?{}:fullProfile(base)),model:{endpoint:base+'/model',name:'fixture'}};
if (profile!=='bare') {
  const {plugins}=config;
  Object.assign(config,{consolePort:0,adminPort:0,appPort:0,toolsPort:0});
  plugins.voice.callPort=0;
  plugins['wake-call'].wakePort=0;
  plugins['wake-call'].generation={endpoint:base+'/speech'};
  plugins.selfie.generation={protocol:'worker',workerPort:0};
}
const output=[];
const log=[];
try {
  for (let run=1;run<=2;run++) {
    const core=await createDenia(config,(_,text)=>output.push(text),s=>log.push(s),{channel:()=>({status:()=>({connected:false})})});
    let api,rpc;
    try {
      assert.equal(core.host.status().activeCount,expected.length);
      if (expected.length) {
        api=await openEndpoints(core,config);
        const ports={...core.host.listeners(),...api.ports};
        assert.equal(new Set(Object.values(ports)).size,7);
        report.listeners=Object.keys(ports).sort();
        for (const [name,port] of Object.entries(ports)) {
          const res=await fetch('http://127.0.0.1:'+port+'/denied');
          assert.ok([401,403].includes(res.status),name+' '+res.status);
          await res.body.cancel();
        }
        rpc=mcpServer(core,config.tools);
        const tools=async()=> (await rpc.handle({id:1,jsonrpc:'2.0',method:'tools/list'})).result.tools;
        report.tools=(await tools()).length;
        assert.ok(report.tools>=190);
        if (run===1) for (const id of expected) {
          assert.equal((await core.host.disable(id)).ok,true,id);
          assert.equal((await core.host.enable(id)).ok,true,id);
        }
        assert.equal((await tools()).length,report.tools);
      }
      const id='unique-'+run;
      await core.receive('独立工作测试',id);
      await core.receive('不可重放',id);
      if (run===2) await core.receive('重启后不可重放','unique-1');
      assert.equal(output.length,run);
      assert.match(output.at(-1),/独立模型回执/);
      assert.equal(served.length,run);
    } finally {rpc?.close();await api?.close();await core.close();}
  }
  report.boots=2;report.delivered=output.length;report.modelCalls=served.length;
  report.stateCreated=fs.readdirSync('/data/home').length>0;
  assert.ok(report.stateCreated);
  console.log(JSON.stringify(report));
} catch(error) {
  console.error(log.slice(-18));throw error;
} finally {server.close();server.closeAllConnections();}
