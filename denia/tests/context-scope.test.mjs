import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {temporaryHome} from './fixture.mjs';
import {mcpServer} from '../src/channels/mcp.mjs';
import {qqActions} from '../src/channels/qq-actions.mjs';

const root=temporaryHome({after});
const {createDenia}=await import('../src/core.mjs');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII=','base64');
const identity={provider:'scope',owner:'me',self:'denia',groups:['club','other']};
const client=(app,scopes)=>{
  const server=mcpServer(app,{ownerData:true,scopes});
  return async(name,args={})=>server.handle({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
};
const value=r=>{
  assert.equal(r.result?.isError,false,JSON.stringify(r));
  return JSON.parse(r.result.content[0].text);
};

test('prompt sections show only the chosen conversation, role and explicitly granted private data',async t=>{
  const app=await createDenia({publicPersona:'访客角色',pluginCommands:true,plugins:{
    social:{enabled:true,targets:['group:club','group:other']},stickers:{enabled:true},personality:{enabled:true},
  }},()=>{},undefined,{identity,chat:async()=>'好的'});
  t.after(()=>app.close());
  await app.receive('/role save test 专属角色');
  await app.receive('/role use test');
  await app.receive('/remember 种一棵松树');
  await app.receive('春江水暖','g','group:club',[],{observe:true,userId:'12345'});
  await app.receive('其他群','g','group:other',[],{observe:true,userId:'12345'});
  const name='qq_get_prompt',sections=['role','memory','wake','slang','closure','stickers','voices'];
  const read=client(app,['messages','memory','media']);
  const limited=value(await client(app,['messages'])(name,{mode:'full',sections}));
  assert.ok(limited.unavailable.includes('memory'));
  assert.doesNotMatch(JSON.stringify(limited),/专属角色|松树/);
  const home=value(await read(name,{sections}));
  assert.match(home.sections.role.prompt,/专属角色/);
  assert.match(JSON.stringify(home.sections.memory),/松树/);
  assert.deepEqual(home.sections.stickers,[]);
  const guest=value(await read(name,{key:'group:club',mode:'full',sections}));
  assert.match(guest.sections.role.prompt,/访客角色/);
  assert.match(JSON.stringify(guest),/春江水暖/);
  assert.doesNotMatch(JSON.stringify(guest),/专属角色|松树|其他群|12345/);
  assert.deepEqual(guest.unavailable.sort(),['slang','stickers','voices']);
  assert.equal(value(await read(name,{key:'group:unknown'})).available,false);
  assert.equal((await read(name,{sections:['secret']})).error.code,-32602);
});

test('standalone avatar uses a private regular file and descriptions bind to its exact digest',async t=>{
  const file=path.join(root,'private','avatar.png');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,png);
  const app=await createDenia({pluginCommands:true,plugins:{perception:{enabled:true}}},()=>{},undefined,{
    adapters:{perception:{vision:({buffer})=>{assert.deepEqual(buffer,png);return '合成像素';}}},
  });
  t.after(()=>app.close());
  const read=client(app,['media']),name='qq_get_self_image';
  const info=value(await read(name,{format:'description'}));
  assert.equal(info.text,'合成像素');
  assert.equal(info.source,'local-profile');
  assert.equal(info.sha256,createHash('sha256').update(png).digest('hex'));
  assert.equal((await read(name)).result.content[0].data,png.toString('base64'));
  assert.equal((await read(name,{id:'unrelated-album-item'})).error.code,-32602);
  fs.renameSync(file,file+'.old');fs.symlinkSync(file+'.old',file);
  assert.equal((await read(name)).result.isError,true);
  fs.unlinkSync(file);fs.renameSync(file+'.old',file);
});

test('a QQ avatar requires the current account, explicit network permission and separate scopes, with no profile fallback',async t=>{
  const onebot={owner:'11111',self:'22222',avatar:true};
  let user_id=22222,calls=0,gets=0;
  const request=async action=>{assert.equal(action,'get_login_info');calls++;return {user_id};};
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    gets++;
    assert.equal(String(url),'https://q1.qlogo.cn/g?b=qq&nk=22222&s=640');
    assert.equal(options.redirect,'error');
    assert.equal(options.method,'GET');
    assert.ok(!options.headers.authorization);
    return new Response(png);
  });
  const connection=qqActions({config:onebot,request});
  await assert.rejects(qqActions({config:{...onebot,avatar:false},request}).avatar(),/DENIED/);
  const app=await createDenia({onebot,pluginCommands:true,plugins:{qq:{enabled:true}}},()=>{},undefined,{channel:()=>connection});
  t.after(()=>app.close());
  const read=client(app,['media','accounts']),name='qq_get_self_image';
  assert.equal((await client(app,['media'])(name)).result.isError,true);
  assert.equal(gets,0);
  assert.equal(value(await read(name,{format:'hash'})).source,'current-qq-avatar');
  assert.equal((await read(name)).result.content[0].type,'image');
  assert.equal(gets,2);
  assert.equal(calls,4);
  user_id=33333;
  assert.equal((await read(name)).result.isError,true);
  assert.equal(gets,2);
  await app.host.disable('qq');
  assert.equal((await read(name)).result.isError,true);
  assert.equal(calls,5);
});
