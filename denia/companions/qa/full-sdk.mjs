import {save} from './profile.mjs';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import path from 'node:path';
const token=process.env.DENIA_TOOLS_TOKEN=randomUUID();
const {createDenia}=await import(path.resolve('src/core.mjs'));
const {listenTools}=await import(path.resolve('src/channels/mcp.mjs'));
import http from 'node:http';
import {once} from 'node:events';
import fs from 'node:fs';
const {fullProfile}=await import(path.resolve('tests/full-profile.mjs'));
const local=http.createServer((req,res)=>{res.writeHead(500);res.end();throw Error('Unexpected call')});
local.listen(0,'127.0.0.1');await once(local,'listening');
const config=fullProfile('http://127.0.0.1:'+local.address().port);
const core=await createDenia(config,()=>assert.fail('transport'),()=>{},
  {chat:async()=> '回复',channel:()=>({status:()=>({connected:false})})});
const listener=await listenTools(core,{toolsPort:0,tools:config.tools});
const url=new URL('http://127.0.0.1:'+listener.port+'/mcp');
try {
  for(const protocol of ['http','stdio']) {
    const transport=protocol==='http'?
      new StreamableHTTPClientTransport(url,{requestInit:{headers:{authorization:'Bearer '+token}}}):
      new StdioClientTransport({command:process.execPath,args:[path.resolve('src/mcp-stdio.mjs')],
        env:{HOME:process.env.HOME,PATH:process.env.PATH,DENIA_TOOLS_PORT:String(listener.port),DENIA_TOOLS_TOKEN:token}});
    const client=new Client({name:'independent-test',version:'1.0'});
    try {
      await client.connect(transport);
      const {tools}=await client.listTools();
      fs.writeFileSync(path.join(save,'sdk-'+protocol+'.json'),JSON.stringify(tools,null,2));
      const cases=JSON.parse(fs.readFileSync('tests/contracts/tool-requests.json','utf8'));
      assert.deepEqual(tools.map(t=>t.name).sort(),Object.keys(cases).sort());
      const {content}=await client.callTool({name:'denia_status',arguments:{}});
      assert.equal(JSON.parse(content[0].text).active,Object.keys(config.plugins).length);
      const trial=await client.callTool({name:'qq_send_burst',arguments:{key:'owner',messages:['第一条','第二条']}});
      assert.equal(JSON.parse(trial.content[0].text).executed,false);
      assert.ok(core.owner.view('reviews').length===1);
      console.log('PASS',protocol,tools.length,'tools, proposal only');
    } finally {await client.close();}
  }
} finally {await listener.close();await core.close();local.close();}
