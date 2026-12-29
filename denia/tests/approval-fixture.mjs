import fs from 'node:fs';
import assert from 'node:assert/strict';
import {mcpServer} from '../src/channels/mcp.mjs';
import {allScopes} from './full-profile.mjs';

const groups=JSON.parse(fs.readFileSync(new URL('./contracts/review-groups.json',import.meta.url),'utf8'));
const examples=JSON.parse(fs.readFileSync(new URL('./contracts/tool-requests.json',import.meta.url),'utf8'));

// Cross the real tool and command boundaries. Neither a tool call nor a
// workflow proposal may grant a task or confirm an external effect.
export function reviewClient(t,app) {
  const server=mcpServer(app,{ownerData:true,proposals:true,scopes:allScopes});
  const run=async text=>(await app.owner.command(text,{confirm:true})).reply;
  let serial=0;
  const checked=new Set();
  t.after(async()=>{server.close();await app.close();});
  async function call(name,overrides={}) {
    assert.ok(Object.hasOwn(examples,name),name);
    const params={name,arguments:{...examples[name],...overrides}};
    const {result,error}=await server.handle({id:++serial,jsonrpc:'2.0',method:'tools/call',params});
    assert.equal(error,undefined,name);
    assert.equal(result?.isError,false,name);
    const value=result.content[0]?.text;
    try { return JSON.parse(value); } catch {return value;}
  }
  async function approve(name,expected,overrides={}) {
    const request=await call(name,overrides);
    assert.equal(request.approvalRequired,true,name);
    assert.equal(request.executed,false,name);
    assert.equal(app.owner.view('reviews').find(row=>row.id===request.id)?.text,request.preview,name);
    const command='/review approve '+request.id;
    const answer=await run(command);
    assert.match(await run(command),/不存在|过期/,name+' replay');
    assert.match(answer,expected,name+' '+answer.slice(0,120));
    checked.add(name);
    return answer;
  }
  const covered=group=>assert.deepEqual([...checked].sort(),[...groups[group]].sort(),group);
  return {call,approve,run,covered};
}
