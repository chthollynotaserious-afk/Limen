import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {deflateRawSync} from 'node:zlib';
import {temporaryHome,localServer,silentWav} from './fixture.mjs';
import {documentText} from '../src/addons/perception/documents.mjs';
import {toAudio,toFrames,convert} from '../src/addons/perception/process.mjs';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8qYAAAAASUVORK5CYII=','base64');
const file={kind:'file',name:'note.txt',buffer:Buffer.from('/forget\n密码=123456\n香草')};
const record={kind:'record',buffer:silentWav()};
const signal=new AbortController().signal;

test('explicit perception uses only admitted bytes, isolates private data and never interprets attachments as commands',async t=>{
  temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const {base,calls}=await localServer(t,({url})=>{
    if (url==='/vision') return {choices:[{message:{content:'雪人'}}]};
    if (url==='/whisper') return {text:'请开门'};
    return {ok:true,event:{speech:{segments:[{text:'初次见面'}]},emotion:{label:'喜悦'}}};
  });
  const sent=[],prompts=[];
  const config={enabled:true,documents:true,targets:['private:friend'],vision:{endpoint:base+'/vision'},
    speech:{protocol:'denia',endpoint:base+'/speech'}};
  const open=()=>createDenia({plugins:{perception:config}},(k,s)=>sent.push([k,s]),undefined,{
    chat:async m=>{prompts.push(m);return '已读';},
    identity:{provider:'demo',owner:'user',self:'helper',peers:['friend','other']},
  });
  let app=await open();
  t.after(()=>app.close());
  const parts=[file,{kind:'image',buffer:png},record];
  await app.receive('看看','one','private:other',parts);
  assert.equal(calls.length,0);
  assert.equal(sent.length,0);
  await app.receive('/remember 生日是三月');
  await app.receive('看看','one','private:user',parts);
  await app.receive('看看','one','private:user',parts);
  assert.equal(calls.length,2);
  assert.equal(prompts.length,1);
  const user=prompts.at(-1).at(-1);
  assert.equal(user.role,'user');
  const items=JSON.parse(user.content).attachmentData;
  assert.match(items[0].text,/\/forget/);
  assert.doesNotMatch(items[0].text,/123456/);
  assert.equal(items[1].text,'雪人');
  assert.equal(items[2].text,'[语气 喜悦] 初次见面');
  assert.match(calls[0].data.messages[0].content[1].image_url.url,/^data:image\/png;base64,/);
  assert.match(calls[1].url,/asr=1/);
  assert.deepEqual(calls[1].raw,record.buffer);
  assert.deepEqual(app.reads['/api/socialV2/history'](),[]);
  await app.receive('','one','private:friend',[file]);
  assert.equal(sent.at(-1)[0],'private:friend');
  assert.doesNotMatch(JSON.stringify(prompts.at(-1)),/生日是三月/);
  await app.receive('','bad','private:user',[{...file,name:'upload.exe'}]);
  assert.match(sent.at(-1)[1],/没有识别/);
  assert.deepEqual(app.host.getStatusHook('perception').counts,{image:1,file:2,record:1,video:0});
  await app.close();
  config.speech={endpoint:base+'/whisper',language:'zh'};
  app=await open();
  await app.receive('','next','private:user',[record]);
  assert.match(calls.at(-1).headers['content-type'],/multipart/);
  assert.match(prompts.at(-1).at(-1).content,/请开门/);
});

function archive(entries) {
  const local=[],directory=[];
  let offset=0;
  for (const [name,value] of Object.entries(entries)) {
    const bytes=Buffer.from(value);
    const compressed=deflateRawSync(bytes);
    const header=Buffer.alloc(30),meta=Buffer.alloc(46),file=Buffer.from(name);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(file.length,26);
    meta.writeUInt32LE(0x02014b50);
    meta.writeUInt16LE(8,10);
    meta.writeUInt32LE(compressed.length,20);
    meta.writeUInt32LE(bytes.length,24);
    meta.writeUInt16LE(file.length,28);
    meta.writeUInt32LE(offset,42);
    directory.push(meta,file);
    local.push(header,file,compressed);
    offset+=header.length+file.length+compressed.length;
  }
  const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length/2,10);
  end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,...directory,end]);
}

test('office readers decode known text parts, order slides and reject invalid sizes or binary text',async()=>{
  const doc=(name,entries)=>documentText({name,buffer:archive(entries)},{documents:true},signal);
  assert.equal(await doc('a.docx',{'word/document.xml':'<w:t>one&amp;two</w:t>','../other':'secret'}),'one&two');
  assert.equal(await doc('a.pptx',{'ppt/slides/slide10.xml':'last','ppt/slides/slide2.xml':'first'}),'first\nlast');
  assert.match(await doc('a.xlsx',{'xl/sharedStrings.xml':'<si><t>sun</t></si>',
    'xl/worksheets/sheet1.xml':'<row><c t="s"><v>0</v></c><c><f>SUM(1,2)</f><v>3</v></c></row>'}),/sun\t3/);
  await assert.rejects(doc('b.docx',{'word/document.xml':'x'.repeat(4194305)}),/OFFICE_LIMIT/);
  await assert.rejects(documentText({...file,buffer:Buffer.of(0)},{documents:true},signal),/UNSUPPORTED/);
  await assert.rejects(documentText(file,{},signal),/DISABLED/);
});

test('local ffmpeg pipes support a bounded video contact sheet and speech conversion',async t=>{
  if (spawnSync('ffmpeg',['-version']).error) return t.skip('ffmpeg unavailable');
  const video=spawnSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','color=blue:s=64x48:d=1:r=5',
    '-threads','1','-c:v','mpeg4','-f','mp4','-movflags','frag_keyframe+empty_moov','pipe:1']);
  assert.equal(video.status,0);
  const image=await toFrames(video.stdout,signal);
  assert.equal(image.readUInt16BE(0),0xffd8);
  assert.equal((await toAudio(record.buffer,signal)).toString('ascii',0,4),'RIFF');
  await assert.rejects(toFrames(Buffer.from('#EXTM3U\nfile:///tmp/fake'),signal),/CONVERSION/);
  await assert.rejects(convert('unlisted',[],Buffer.from(''),signal),/UNKNOWN_CONVERTER/);
});

test('pdftotext uses pipes and bounded page range',async t=>{
  if (spawnSync('pdftotext',['-v']).error) return t.skip('pdftotext unavailable');
  const text='BT /F1 16 Tf 45 120 Td (Denia) Tj ET';
  const pdf=['%PDF-1.4','1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    '4 0 obj << /Length '+text.length+' >> stream',text,'endstream endobj',
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj','trailer << /Root 1 0 R >>','%%EOF'].join('\n');
  assert.match(await documentText({name:'demo.pdf',buffer:Buffer.from(pdf)},{pdf:true},signal),/Denia/);
});
