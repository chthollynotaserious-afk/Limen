import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {test,after} from 'node:test';
import {WebSocketServer} from 'ws';
import {connectOneBot} from '../src/onebot.mjs';
import {validateMedia,copyMedia,inlineMedia,readLocalMedia,mediaPolicy} from '../src/channels/media.mjs';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'denia-media-'));
process.env.DENIA_HOME=home;
after(()=>fs.rmSync(home,{recursive:true,force:true}));
const {createDenia}=await import('../src/core.mjs');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII=','base64');
const media={image:true,file:true,record:true,maxBytes:1024};
const file={kind:'file',name:'清单.txt',buffer:Buffer.from('sun')};

test('media policy bounds copies, rejects oversized batches, paths, links and corrupt images',()=>{
  const policy=mediaPolicy(media);
  const snapshot=copyMedia([file],policy);
  assert.deepEqual(snapshot,[file]);
  assert.notEqual(snapshot[0].buffer,file.buffer);
  assert.throws(()=>copyMedia([file],mediaPolicy()),/MEDIA_DENIED/);
  assert.throws(()=>copyMedia(Array(5).fill(file)),/MEDIA_DENIED/);
  assert.throws(()=>copyMedia([file,file],mediaPolicy({...media,maxBytes:5})),/INVALID_MEDIA/);
  assert.throws(()=>copyMedia([{...file,name:'../../foo'}]),/FILE_NAME/);
  assert.throws(()=>validateMedia({...file,kind:'image'}),/DIMENSIONS/);
  const huge=Buffer.from(png);
  huge.writeUInt32BE(25000000,16);
  assert.throws(()=>validateMedia({kind:'image',buffer:huge}),/DIMENSIONS/);
  for(const str of ['file:///etc/passwd','http://127.0.0.1/foo','base64://!!!!','base64://ab==']) {
    assert.throws(()=>inlineMedia([{type:'record',data:{file:str}}],policy),/MEDIA/);
  }
  const target=path.join(home,'sample.png');
  fs.writeFileSync(target,png);
  assert.deepEqual(readLocalMedia(home,'sample.png','image'),{kind:'image',buffer:png});
  assert.throws(()=>readLocalMedia(home,'../sample.png','image'),/PATH/);
  fs.symlinkSync(target,path.join(home,'link.png'));
  assert.throws(()=>readLocalMedia(home,'link.png','image'),/LINK/);
  fs.linkSync(target,path.join(home,'hardlink.png'));
  assert.throws(()=>readLocalMedia(home,'hardlink.png','image'),/INVALID_MEDIA/);
});

test('authenticated loopback OneBot relays approved media once and rejects unknown destinations', {timeout:10000},async t=>{
  process.env.DENIA_ONEBOT_TOKEN=('offline-fixture-' + 'x'.repeat(16));
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  let core,channel,client,login;
  const calls=[],accepted=[],errors=[];
  t.after(async()=>{
    await core?.close();channel?.close();client?.terminate();
    await new Promise(resolve=>server.close(resolve));
    delete process.env.DENIA_ONEBOT_TOKEN;
  });
  await once(server,'listening');
  server.on('connection',(ws,req)=>{
    login=req.headers.authorization;
    client=ws;
    ws.on('message',data=>{
      const {action,params,echo}=JSON.parse(data);
      const identity=action==='get_login_info';
      if (!identity) calls.push({action,params});
      ws.send(JSON.stringify({echo,status:'ok',retcode:0,
        data:identity?{user_id:20002}:{message_id:calls.length,file_id:'fake'}}));
    });
  });
  const onebot={self:'20002',owner:'10001',peers:['30003'],groups:['40004'],media,
    endpoint:'ws://127.0.0.1:'+server.address().port};
  core=await createDenia({onebot,pluginCommands:true,plugins:{'human-handoff':{enabled:true}}},
    (...args)=>channel.send(...args),undefined,{sendMedia:(...args)=>channel.sendMedia(...args)});
  let complete;
  const barrier=new Promise(resolve=>{complete=resolve;});
  channel=await connectOneBot(onebot,(id,text,key,items)=>{
    accepted.push(id);
    core.receive(text,id,key,items).catch(e=>errors.push(e.message)).finally(()=>{if (id==='10') complete();});
  },()=>{});
  assert.equal(login,'Bearer '+process.env.DENIA_ONEBOT_TOKEN);
  const text=body=>({type:'text',data:{text:body}});
  const packet=(message_id,user_id,message,group=false)=>client.send(JSON.stringify({
    message_id,user_id,post_type:'message',self_id:20002,message_type:group?'group':'private',group_id:40004,message,
  }));
  const image={type:'image',data:{file:'base64://'+png.toString('base64')}};
  const record={type:'record',data:{base64:'aGk='}};
  const upload={type:'file',data:{name:file.name,base64:file.buffer.toString('base64')}};
  packet(1,30003,[text('/转人工')]);
  packet(2,10001,[text('/接管')]);
  packet(3,30003,[image,record,upload]);
  packet(3,30003,[image,record,upload]);
  packet(4,10001,[image]);
  packet(5,30003,[{type:'file',data:{name:'x',file:'file:///foo'}}]);
  packet(6,30003,[{type:'at',data:{qq:20002}},record],true);
  packet(7,99999,[image]);
  packet(8,10001,[text('/forget'),image]);
  packet(9,30003,[{type:'record',data:{base64:Buffer.alloc(1025).toString('base64')}}]);
  packet(10,30003,[text('secret '+process.env.DENIA_ONEBOT_TOKEN)]);
  await barrier;
  assert.deepEqual(accepted,['1','2','3','3','4','10']);
  assert.deepEqual(errors,[]);
  const delivered=calls.filter(c=>c.params.file || c.params.message?.[0]?.type!=='text');
  assert.deepEqual(delivered.map(c=>[c.action,c.params.user_id,c.params.message?.[0].type]),[
    ['send_private_msg',10001,'image'],['send_private_msg',10001,'record'],
    ['upload_private_file',10001,undefined],['send_private_msg',30003,'image']]);
  assert.equal(delivered[0].params.message[0].data.file,image.data.file);
  assert.equal(delivered[2].params.file,'base64://c3Vu');
  assert.equal(delivered[2].params.name,file.name);
  assert.doesNotMatch(JSON.stringify(calls),/onebot-test-only/);
  assert.deepEqual(core.reads['/api/socialV2/history'](),[]);
  await assert.rejects(channel.sendMedia('private:99999',file),/OUTBOUND_DENIED/);
  await assert.rejects(core.receive('/forget','x',undefined,[file]),/MEDIA_DENIED/);
  await assert.rejects(core.receive('caption','y','group:40004',[file]),/MEDIA_DENIED/);
});
