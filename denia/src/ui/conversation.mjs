// The browser owns the microphone and playback. Only completed utterances
// are posted to the normal authenticated turn endpoint, one request at a time.
import {continuousInput} from './microphone.mjs';

export async function conversation({signal,status,submit,play,fail,stop,controls,begin=continuousInput}) {
  let active,reply,clearInput,idle;
  const alive=()=>!signal.aborted;
  const idleLimit=()=>{
    clearTimeout(idle);
    idle=setTimeout(()=>stop('连续 90 秒没有检测到说话，麦克风已关闭。'),90000);
  };
  const listening=()=>{
    if (!alive()) return;
    status('正在聆听');idleLimit();
  };
  function interrupt() {
    active?.abort();active=null;
    reply?.pause();reply=null;
    clearTimeout(idle);
  }
  function spoken() {
    if (!alive()) return;
    interrupt();status('正在收音');
  }
  async function send(audio) {
    if (!alive()) return;
    if (!audio) return listening();
    const controller=active=new AbortController();
    const current=AbortSignal.any([signal,controller.signal]);
    status('等待回复');
    try {
      const result=await submit(audio,current);
      current.throwIfAborted();
      const player=play(result,current);
      if (player) {
        reply=player;
        status('播放中，可开口打断');
        const done=()=>{if (!current.aborted && reply===player) {reply=null;listening();}};
        player.addEventListener('ended',done,{once:true,signal:current});
        player.addEventListener('pause',done,{once:true,signal:current});
        player.addEventListener('error',done,{once:true,signal:current});
        try {await player.play();} catch {done();}
        return;
      }
      listening();
    } catch(error) {
      if (current.aborted) return;
      if (error.message==='NO_SPEECH') return listening();
      fail(error);
      stop('这轮请求没有完成，已停止连续收音。');
    }
  }
  signal.addEventListener('abort',interrupt,{once:true});
  clearInput=await begin(signal,{start:spoken,finish:audio=>void send(audio),
    playing:()=>Boolean(reply),end:()=>stop('已结束通话，麦克风已关闭。')});
  signal.throwIfAborted();
  controls(()=>{interrupt();clearInput();listening();});
  listening();
}
