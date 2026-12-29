import {test} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {temporaryHome} from './fixture.mjs';

test('completed journeys reach the authorized owner only, as simulated references with a live lifecycle',async t=>{
  const home=temporaryHome(t);
  const {createDenia}=await import('../src/core.mjs');
  const identity={provider:'fixture',owner:'user',self:'bot',peers:['friend'],groups:['club']};
  const prompts=[];
  const start=factMemory=>createDenia({evolution:true,life:true,pluginCommands:true,pluginControl:true,
    plugins:{world:{enabled:true,...(factMemory?{factMemory}:{})}}},()=>{},undefined,{
      identity,chat:async messages=>{prompts.push(messages);return '嗯嗯';},
    });
  let app=await start();
  t.after(()=>app.close());
  const db=new DatabaseSync(path.join(home,'life.sqlite'));
  const at=Date.now();
  const insert=db.prepare('INSERT INTO life_events(event_id,event_type,payload_json,occurred_at) VALUES (?,?,?,?)');
  try {
    for (const [tripId,name] of [['ok','星海码头'],['stop','撤销地点'],['missing','缺失地点'],['later','未来地点']]) {
      const body=JSON.stringify({tripId,toCity:{name}});
      if (tripId!=='missing') insert.run('evt_start_'+tripId,'intercity_departed',body,new Date(at-90000).toISOString());
      if (tripId==='stop') insert.run('evt_stop_'+tripId,'intercity_cancelled',body,new Date(at-75000).toISOString());
      insert.run('evt_end_'+tripId,'intercity_completed',body,new Date(at+(tripId==='later'?60000:-60000)).toISOString());
    }
  } finally {db.close();}
  const seen=()=>JSON.stringify(prompts.at(-1));
  const facts=async()=>(await app.owner.command('/world facts')).reply;
  const ask=()=>app.respond('你上次旅行去了哪里？');
  assert.match(await facts(),/关闭/);
  await ask();
  assert.doesNotMatch(seen(),/星海码头/);
  await app.close();app=await start('shadow');
  assert.match(await facts(),/当前 1 条/);
  await ask();assert.doesNotMatch(seen(),/星海码头/);
  await app.close();app=await start('live');
  assert.match(await facts(),/星海码头/);
  await app.respond('打个招呼');
  assert.doesNotMatch(seen(),/星海码头/);
  await ask();
  assert.match(seen(),/历史|historicalReferenceOnly/);
  assert.match(seen(),/模拟生活·已完成[^]*星海码头/);
  assert.doesNotMatch(seen(),/撤销地点|缺失地点|未来地点/);
  assert.ok(prompts.at(-1).filter(m=>m.content.includes('星海码头')).every(m=>m.role==='user'));
  for (const target of ['private:friend','group:club']) {
    const count=prompts.length;
    await app.receive('你上次旅行去了哪里？','guest-'+count,target);
    assert.equal(prompts.length,count+1);
    assert.doesNotMatch(seen(),/星海码头/);
  }
  await app.host.disable('world');
  await ask();assert.doesNotMatch(seen(),/星海码头/);
  await app.close();app=await start('live');
  await app.receive('/forget');
  assert.match(await facts(),/暂无可用/);
  await app.close();app=await start('live');
  await ask();assert.doesNotMatch(seen(),/星海码头/);
});
