import assert from 'node:assert/strict';
import {createDenia} from '../src/core.mjs';
import fs from 'node:fs';
import path from 'node:path';
assert.match(process.env.HOME??'',/^\/tmp\/denia-tools\.[A-Za-z0-9]{8}$/);
assert.equal(process.env.DENIA_HOME,path.join(process.env.HOME,'data'));
assert.deepEqual(fs.readdirSync(process.env.DENIA_HOME),['models']);
const executable=process.argv[2];
const config={managedModel:{executable,modelFile:'test.gguf',compatibility:process.argv[3],temperature:0,
  timeoutMs:175000,startTimeoutMs:60000,maxTokens:256,threads:1,context:4096},pluginCommands:true,plugins:{
    agent:{enabled:true,tools:['fs_read','denia_task_add','qq_owner_task_status'],prefix:'请帮我',proposals:true,maxReads:1},
    tasks:{enabled:true},workspace:{enabled:true,create:true}
  }};
let start=Date.now();
const core=await createDenia(config,()=>assert.fail('outside'));
let failed=false;
try {
  console.log(JSON.stringify({loadMs:Date.now()-start}));
  await core.owner.change('files',{action:'create',path:'notes/test.txt',content:'展览地点为海棠馆，吉祥物是小松鼠。'});
  const checks=[['请帮我读取文件 notes/test.txt，告诉我展览地点。',/海棠馆/],
    ['请帮我新增待办，标题为取快递。',/review approve/]];
  for (const [input,pattern] of checks) {
    start=Date.now();
    const reply=await core.respond(input,{surface:'web'});
    console.log(JSON.stringify({ms:Date.now()-start,input,reply}));
    if (!pattern.test(reply)) failed=true;
    assert.equal(core.owner.view('tasks').length,0);
  }
  const pending=core.owner.view('reviews');
  if (pending.length===1) {
    assert.match(pending[0].text,/^\/task add .*取快递/);
    await core.owner.command('/review approve '+pending[0].id,{confirm:true});
    assert.equal(core.owner.view('tasks').length,1);
  } else failed=true;
  console.log(JSON.stringify(core.host.getPluginInstance('agent').log()));
  console.log(JSON.stringify(core.reads['/api/providers/status']()));
  assert.equal(failed,false);
} finally {await core.close();}
