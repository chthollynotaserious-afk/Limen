// Debounce outside the turn queue. An operator or another conversation must
// never wait behind a room's idle window. Only same-speaker text is bundled.
export function roomBatches(app,turn) {
  const batches=new Map();
  let count=0;
  function queue(policy,input) {
    const {destination,metadata={}}=input;
    const key=JSON.stringify([destination,metadata.userId,metadata.mentioned,metadata.addressed]);
    let batch=batches.get(key);
    if (batch?.messages.some(m=>m.event===input.event)) return batch.result;
    if (count>=32) return Promise.reject(Error('TURN_REJECTED'));
    if (!batch) {
      const {signal,ms}=policy;
      const messages=[];
      const {promise:result,resolve,reject}=Promise.withResolvers();
      let timer;
      const remove=()=>{
        batches.delete(key);
        clearTimeout(timer);
        signal.removeEventListener('abort',abort);
        input.socialSignal?.removeEventListener('abort',flush);
        count-=messages.length;
      };
      const abort=()=>{remove();resolve();};
      const flush=()=>{
        remove();
        app.queue.enqueue(async live=>{
          const scope=app.identity.scope(destination);
          const pending=messages.filter(m=>!app.store.seen(scope,m.event));
          const last=pending.pop();
          if (!last) return;
          // Each inbound event is recorded once, using its own id and sender.
          // Earlier entries become context only. The last one owns the reply.
          for (const msg of pending) {
            live.throwIfAborted();
            await turn({...msg,metadata:{...msg.metadata,observe:true},signal:live});
          }
          live.throwIfAborted();
          return turn({...last,metadata:{...last.metadata,batch:pending.map(m=>m.text.slice(0,1200))},signal:live});
        },signal).then(resolve,reject);
      };
      batch={messages,result,flush};
      batches.set(key,batch);
      signal.addEventListener('abort',abort,{once:true});
      input.socialSignal?.addEventListener('abort',flush,{once:true});
      timer=setTimeout(flush,ms);
    }
    count++;
    batch.messages.push(input);
    if (batch.messages.length>=10) batch.flush();
    return batch.result;
  }
  return queue;
}
