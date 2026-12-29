import {test} from 'node:test';
import assert from 'node:assert/strict';
import {reviewedActions} from '../src/io/reviewed.mjs';

test('owner approvals bind immutable data, fail closed when stale or after account change and reserve before I/O',async()=>{
  let at=10,state,sent;
  const signal=new AbortController().signal;
  const ctx={state:{readJson:()=>structuredClone(state),writeJsonAtomic:(_,x)=>{state=structuredClone(x);}},
    onDispose:()=>{},now:()=>at};
  const deliver=async payload=>{
    assert.equal(Object.values(state.claims)[0].state,'reserved');
    sent=payload;
    return {ok:true};
  };
  const queue=reviewedActions(ctx,{scope:'one',deliver});
  const payload={action:'post',body:'old'};
  const draft=queue.prepare(payload,'old');
  at+=300001;
  assert.equal((await queue.confirm(draft.code,signal)).code,'EXPIRED');
  const code=queue.prepare(payload,'old').code;
  payload.body='new';
  assert.equal((await queue.confirm(code,signal)).state,'accepted');
  assert.equal(sent.body,'old');
  assert.equal(reviewedActions(ctx,{scope:'one',deliver}).prepare(sent,'preview').code,'ALREADY_ATTEMPTED');
  assert.throws(()=>reviewedActions(ctx,{scope:'two',deliver}),/SCOPE_MISMATCH/);
});
