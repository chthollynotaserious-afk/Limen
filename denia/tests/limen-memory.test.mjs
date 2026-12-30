import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'limen-notes-'));
process.env.DENIA_HOME=home;
test.after(()=>fs.rmSync(home,{recursive:true,force:true}));
const {openStore}=await import('../src/store.mjs');
const {createDenia}=await import('../src/core.mjs');

function fixture(t,room=randomUUID(),role='星空') {
  let store=openStore(room,role);
  t.after(()=>store.close());
  return {
    role,room,get store(){return store;},
    get memory(){return store.limen;},
    add(text,requestId=randomUUID()){return store.limen.add({role,text,requestId});},
    restart(){store.close();store=openStore(room,role);}
  };
}

test('Limen keeps identical notes distinct across a deletion before the edited row and multiple undos',t=>{
  const f=fixture(t),{role,room}=f;
  const text=randomUUID();
  f.store.remember(room,text);
  f.store.remember(room,text);
  assert.deepEqual(f.store.notes(room),[text,text]);
  assert.equal(f.store.dropNote(room,text),false);
  const [a,b]=f.memory.list();
  assert.notEqual(a.id,b.id);
  assert.equal(b.role,role);
  assert.match(b.source,/记住|remember/);
  assert.ok(b.createdAt>0);
  const tombA=f.memory.remove(a);
  const corrected=randomUUID();
  const edited=f.memory.edit({...b,text:corrected});
  assert.equal(edited.id,b.id);
  assert.equal(edited.source,b.source);
  assert.equal(edited.createdAt,b.createdAt);
  assert.equal(edited.revision,b.revision+1);
  const extra=f.add(randomUUID());
  const tombB=f.memory.remove(edited);
  const tombExtra=f.memory.remove(extra);
  assert.deepEqual(f.memory.list(),[]);
  const latest=f.add(randomUUID());
  f.restart();
  const backB=f.memory.undo(tombB);
  const backA=f.memory.undo(tombA);
  const backExtra=f.memory.undo(tombExtra);
  assert.deepEqual(f.memory.list(),[latest,backExtra,backA,backB]);
  assert.equal(backB.id,b.id);
  assert.equal(backB.text,corrected);
  assert.equal(backB.source,b.source);
  assert.throws(()=>f.memory.edit({...edited,text:randomUUID()}),/MEMORY_STALE/);
  assert.throws(()=>f.memory.undo(tombB),/MEMORY_STALE/);
  f.restart();
  assert.deepEqual(f.memory.list(),[latest,backExtra,backA,backB]);
});

test('Limen rejects edits of another role, a changed or deleted record and expired undo',t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const f=fixture(t),g=fixture(t,randomUUID(),'云朵');
  const original=f.add(randomUUID());
  const second=g.add(original.text);
  const edit={...original,text:randomUUID()};
  assert.throws(()=>g.memory.edit(edit),/MEMORY_ROLE_MISMATCH/);
  assert.throws(()=>g.memory.edit({...edit,role:g.role}),/MEMORY_DELETED/);
  assert.throws(()=>f.memory.remove({...original,role:g.role}),/MEMORY_ROLE_MISMATCH/);
  const otherWindow=fixture(t,f.room,f.role);
  const changed=otherWindow.memory.edit(edit);
  for (const op of ['edit','remove']) assert.throws(()=>f.memory[op](original),/MEMORY_STALE/);
  const tomb=f.memory.remove(changed);
  assert.equal(tomb.undoUntil,now+30000);
  assert.equal(tomb.text,undefined);
  assert.throws(()=>f.memory.edit(changed),/MEMORY_DELETED/);
  assert.throws(()=>g.memory.undo(tomb),/MEMORY_ROLE_MISMATCH/);
  now=tomb.undoUntil;
  f.restart();
  assert.throws(()=>f.memory.undo(tomb),/MEMORY_UNDO_EXPIRED/);
  assert.deepEqual(f.memory.list(),[]);
  assert.deepEqual(g.memory.list(),[second]);
});

test('Limen bounds automatic injection to the latest 32 active notes and can look up an older one',t=>{
  const f=fixture(t),{room}=f;
  const rows=Array.from({length:33},()=>f.add(randomUUID())).reverse();
  assert.deepEqual(f.memory.list(),rows);
  assert.deepEqual(f.store.promptNotes(room),{
    notes:rows.slice(0,32).map(item=>item.text),noteIds:rows.slice(0,32).map(item=>item.id),
  });
  const oldest=rows.at(-1);
  assert.equal(f.store.search(room,oldest.text),oldest.text);
  f.memory.remove(rows[0]);
  assert.deepEqual(f.store.promptNotes(room).noteIds,rows.slice(1).map(item=>item.id));
});

test('Limen request identity survives retries and cannot create a replacement for a deleted memory',t=>{
  const f=fixture(t);
  const request=randomUUID(),text=randomUUID();
  const created=f.add(text,request);
  f.restart();
  assert.deepEqual(f.add(text,request),created);
  assert.throws(()=>f.add(randomUUID(),request),/MEMORY_REQUEST_CONFLICT/);
  const duplicate=f.add(text);
  assert.notEqual(created.id,duplicate.id);
  f.memory.remove(created);
  assert.throws(()=>f.add(text,request),/MEMORY_DELETED/);
  assert.deepEqual(f.memory.list(),[duplicate]);
  for (const value of ['',null,'  ','a'.repeat(501)]) assert.throws(()=>f.add(value),/MEMORY_INVALID/);
  assert.throws(()=>f.memory.edit({...duplicate,text:''}),/MEMORY_INVALID/);
  assert.throws(()=>f.memory.setRecall(0),/MEMORY_INVALID/);
  f.store.forget(f.room);
  f.restart();
  assert.throws(()=>f.add(text,request),/MEMORY_DELETED/);
  assert.deepEqual(f.memory.list(),[]);
});

test('Limen upgrades only its own existing notes once and never reimports corrected or forgotten text',t=>{
  const room=randomUUID(),other=randomUUID(),muted=randomUUID();
  const first=randomUUID(),last=randomUUID();
  const old=openStore();
  try {
    assert.equal(old.limen,undefined);
    old.remember(other,randomUUID());
    old.record(other,randomUUID(),randomUUID(),randomUUID());
    old.forget(muted);
    old.remember(muted,randomUUID());
    old.remember(room,first);
    old.remember(room,last);
    old.remember(room,last);
    assert.deepEqual(old.notes(room),[last,first]);
  } finally {old.close();}
  const f=fixture(t,room);
  assert.throws(()=>openStore(room,'月光'),/MEMORY_ROLE_MISMATCH/);
  assert.throws(()=>f.store.remember(other,randomUUID()),/MEMORY_ROLE_MISMATCH/);
  assert.deepEqual(f.store.notes(other),[]);
  assert.deepEqual(f.store.messages(other),[]);
  assert.deepEqual(f.store.promptNotes(other),{notes:[],noteIds:[]});
  const silent=fixture(t,muted);
  assert.equal(silent.memory.list().length,1);
  assert.equal(silent.memory.recall(),false);
  assert.deepEqual(silent.store.promptNotes(muted),{notes:[],noteIds:[]});
  const [a,b]=f.memory.list();
  assert.match(a.source,/旧版/);
  assert.deepEqual(f.memory.list().map(row=>row.text),[last,first]);
  const updated=f.memory.edit({...a,text:randomUUID()});
  const removed=f.memory.remove(b);
  f.restart();
  assert.deepEqual(f.memory.list(),[updated]);
  assert.equal(f.store.search(room,last),'');
  assert.equal(f.store.search(room,first),'');
  f.store.forget(room);
  f.restart();
  assert.deepEqual(f.memory.list(),[]);
  assert.throws(()=>f.memory.undo(removed),/MEMORY_DELETED/);
  const untouched=openStore();
  try {assert.equal(untouched.notes(other).length,1);} finally {untouched.close();}
});

test('Limen returns only a confirmed web turn with its original session for a retry',t=>{
  const f=fixture(t),{room}=f;
  const id=randomUUID(),question=randomUUID(),reply=randomUUID();
  const record=f.store.record(room,'web:'+id,question,reply,true,false,true,'web');
  assert.equal(f.memory.answer(id),undefined);
  f.store.confirm(record);
  const next=randomUUID();
  assert(f.store.threads.select(room,'new',next));
  const nextId=randomUUID();
  f.store.record(room,'web:'+nextId,question,reply,true,false,false,'web');
  f.restart();
  assert.deepEqual(f.memory.answer(id),{text:question,reply,session:'main'});
  assert.deepEqual(f.memory.answer(nextId),{text:question,reply,session:next});
  assert.equal(f.memory.answer(randomUUID()),undefined);
  const foreign=randomUUID();
  assert.throws(()=>f.store.record(foreign,'web:'+randomUUID(),question,reply),/MEMORY_ROLE_MISMATCH/);
  f.store.forget(room);
  assert.equal(f.memory.answer(id),undefined);
});

test('Limen model requests carry current memory IDs, omit superseded context and isolate a new session',async t=>{
  const role='星云',identity={provider:'limen',owner:'local',self:randomUUID()};
  const room='limen:'+identity.self+':private:local';
  const f=fixture(t,room,role);
  const calls=[],sent=[];
  const open=()=>createDenia({persona:'简短回答。'},(_,text)=>sent.push(text),undefined,{
    identity,isolatedRole:role,
    chat:async messages=>{calls.push(messages);return '回复 '+messages.at(-1).content;}
  });
  let app=await open();
  t.after(()=>app.close());
  assert.throws(()=>openStore(randomUUID(),role),/OWNER_BINDING_MISMATCH/);
  const marker=randomUUID(),next=randomUUID();
  const ask=async(text,expected)=>{
    await app.respond(text,{surface:'web'});
    const current=calls.at(-1);
    const context=JSON.parse(current[1].content);
    assert.deepEqual(context.notes,expected.map(x=>x.text));
    assert.deepEqual(context.noteIds,expected.map(x=>x.id));
    return current;
  };
  await app.receive('/remember '+marker);
  const [old]=f.memory.list();
  assert.equal(old.text,marker);
  const query='日落之后看星星';
  await ask(query+marker,[old]);
  await app.receive('/session new '+randomUUID());
  assert.equal((await ask(query,[old])).length,3);
  await ask(marker,[old]);
  const corrected=f.memory.edit({...old,text:next});
  assert.equal((await ask(query,[corrected])).length,3);
  await app.receive('/memory');
  assert.equal(sent.at(-1),next);
  await app.receive('/recall '+marker);
  assert(!sent.at(-1).includes(marker));
  await ask(next,[corrected]);
  const removed=f.memory.remove(corrected);
  assert.equal((await ask(query,[])).length,3);
  const restored=f.memory.undo(removed);
  await ask(next,[restored]);
  f.memory.setRecall(false);
  await app.close();
  f.restart();
  app=await open();
  assert.equal(f.memory.recall(),false);
  assert.equal((await ask(query,[])).length,3);
  assert.deepEqual(f.memory.list(),[restored]);
  f.memory.setRecall(true);
  await app.receive('/session new '+randomUUID());
  assert.equal((await ask(query,[restored])).length,3);
  await app.receive('/forget');
  assert.deepEqual(f.memory.list(),[]);
  assert.equal((await ask(query,[])).length,3);
  const fresh=randomUUID();
  await app.receive('/remember '+fresh);
  const [newNote]=f.memory.list();
  assert.equal(newNote.text,fresh);
  await ask(query,[newNote]);
  f.memory.setRecall(false);
  await app.receive('/forget');
  assert.equal(f.memory.recall(),false);
});
