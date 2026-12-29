// Serialize turns, including manual relay and synchronous voice replies, so
// duplicate event IDs never interleave across a read, a write and a send.
export function createTurnQueue(limit=32) {
  let tail=Promise.resolve(),size=0;
  const lifetime=new AbortController();
  return {
    busy:()=>size>0,depth:()=>size,
    closed:()=>lifetime.signal.aborted,
    enqueue(work,signal) {
      if (size>=limit || lifetime.signal.aborted) return Promise.reject(new Error('TURN_REJECTED'));
      const live=signal ? AbortSignal.any([signal,lifetime.signal]) : lifetime.signal;
      size++;
      const task=tail.then(()=>{live.throwIfAborted();return work(live);}).finally(()=>{size--;});
      tail=task.catch(()=>{});
      return task;
    },
    stop(){lifetime.abort(new Error('TURN_STOPPED'));return tail;},
  };
}
