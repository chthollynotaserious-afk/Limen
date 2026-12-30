// End the wait even for a third-party function that ignores its signal.
// Subsequent operations still check the signal before committing any effects.
export async function abortable(signal,run) {
  if (!signal) return run();
  signal.throwIfAborted();
  let aborted;
  const stop=new Promise((_,reject)=>{
    aborted=()=>reject(signal.reason);
    signal.addEventListener('abort',aborted,{once:true});
  });
  try {return await Promise.race([stop,run()]);}
  finally {signal.removeEventListener('abort',aborted);}
}
