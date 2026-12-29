import test from 'node:test';
import assert from 'node:assert/strict';
import {temporaryHome} from './fixture.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII=','base64');
test('sticker capture, manual semantic matching, supplementary delivery cooldown and owner isolation',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const sent=[],media=[];
  const app=await createDenia({pluginCommands:true,plugins:{stickers:{enabled:true,automatic:true}}},
    (k,s)=>sent.push(s),undefined,{identity:{owner:'me',self:'bot',provider:'test',peers:['guest']},
    chat:async()=> '真棒！',sendMedia:async(k,item)=>media.push([k,item])});
  t.after(()=>app.close());
  const ask=async s=>{await app.receive(s);return sent.at(-1);};
  const picture=[{kind:'image',buffer:png}];
  await ask('/sticker save 厉害');
  await app.receive('','test1','private:guest',picture);
  assert.equal(app.host.getStatusHook('stickers').count,0);
  await app.receive('','test2','private:me',picture);
  assert.equal(app.host.getStatusHook('stickers').count,1);
  assert.match(await ask('/sticker list'),/厉害/);
  await ask('/sticker send 太好了');
  assert.deepEqual(media[0],['private:me',picture[0]]);
  await app.receive('讲个笑话','test3','private:guest');
  assert.equal(media.length,1);
  await ask('不要发图');
  assert.equal(media.length,1);
  await ask('挺好');
  assert.equal(sent.at(-1),'真棒！');
  assert.equal(media.length,2);
  await ask('再来');
  assert.equal(media.length,2);
  await ask('/forget');
  assert.equal(app.host.getStatusHook('stickers').count,0);
});
