// A manual clip stays local until submitted. Continuous mode segments speech on device. All browser
// resources belong to the current page and are released on cancellation.
function encode(samples) {
  if (samples.length<1600) throw Error('NO_SPEECH');
  const buffer=new ArrayBuffer(44+samples.length*2);
  const view=new DataView(buffer),bytes=new Uint8Array(buffer);
  const tag=(at,text)=>bytes.set(new TextEncoder().encode(text),at);
  const u32=(at,value)=>view.setUint32(at,value,true);
  const u16=(at,value)=>view.setUint16(at,value,true);
  tag(0,'RIFF');u32(4,buffer.byteLength-8);tag(8,'WAVEfmt ');u32(16,16);
  u16(20,1);u16(22,1);u32(24,16000);u32(28,32000);u16(32,2);u16(34,16);
  tag(36,'data');u32(40,buffer.byteLength-44);
  for (let i=0;i<samples.length;i++) {
    const value=Math.max(-1,Math.min(1,samples[i]));
    view.setInt16(44+i*2,Math.round(value*(value<0?32768:32767)),true);
  }
  return new Blob([buffer],{type:'audio/wav'});
}

async function openInput(signal,onChunk,ended) {
  if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioWorkletNode) throw Error('MIC_UNAVAILABLE');
  signal.throwIfAborted();
  let context,source,stream,processor,timer,stopped=false;
  function release() {
    clearTimeout(timer);
    stream?.getAudioTracks().forEach(track=>track.removeEventListener('ended',ended));
    if (processor) {processor.port.onmessage=null;processor.port.close();processor.disconnect();}
    source?.disconnect();
    stream?.getTracks().forEach(track=>track.stop());
    if (context && context.state!=='closed') context.close().catch(()=>{});
    stopped=true;
    signal.removeEventListener('abort',release);
  }
  try {
    context=new AudioContext({sampleRate:16000});
    signal.addEventListener('abort',release,{once:true});
    if (context.sampleRate!==16000 || !context.audioWorklet) throw Error('MIC_UNAVAILABLE');
    await context.resume();
    signal.throwIfAborted();
    await context.audioWorklet.addModule('./pcm-worklet.mjs');
    signal.throwIfAborted();
    stream=await navigator.mediaDevices.getUserMedia({video:false,audio:{channelCount:1,echoCancellation:true}});
    signal.throwIfAborted();
    stream.getAudioTracks().forEach(track=>track.addEventListener('ended',ended,{once:true}));
    source=context.createMediaStreamSource(stream);
    processor=new AudioWorkletNode(context,'denia-input',{channelCount:1,channelCountMode:'explicit'});
    processor.port.onmessage=({data:chunk})=>{
      if (stopped || signal.aborted) return;
      onChunk(chunk);
    };
    source.connect(processor).connect(context.destination);
    return {release,timeout:ms=>{timer=setTimeout(ended,ms);}};
  } catch(error) {
    release();
    signal.throwIfAborted();
    throw Error(error.name==='NotAllowedError'?'MIC_DENIED':'MIC_UNAVAILABLE');
  }
}

export async function microphone(signal,update,finish) {
  const data=new Float32Array(60*16000);
  let size=0,last=0,done=false;
  const input=await openInput(signal,chunk=>{
    const copy=chunk.subarray(0,data.length-size);
    data.set(copy,size);size+=copy.length;
    const seconds=Math.floor(size/16000);
    if (seconds!==last) {last=seconds;update(seconds);}
    if (size===data.length) finish();
  },finish);
  signal.throwIfAborted();
  input.timeout(60000);
  return ()=>{
    if (done||signal.aborted) return;
    done=true;
    input.release();
    return encode(data.subarray(0,size));
  };
}

// 20 ms energy windows, 320 ms pre-roll. A sustained onset is needed to
// interrupt playback. Never send idle audio, partial clips on hangup or a
// continuous stream. The service still validates every clip as ordinary WAV.
export function speechSegments({start,finish,playing=()=>false}) {
  const frame=new Float32Array(320),pre=[],clip=new Float32Array(16000*45);
  let offset=0,size=0,loud=0,quiet=0,noise=0.002,active=false,hold=false;
  const reset=()=>{pre.length=0;offset=size=loud=quiet=0;active=false;};
  const discard=()=>{reset();hold=true;};
  function processFrame() {
    let power=0;
    for(const x of frame) power+=x*x;
    const rms=Math.sqrt(power/frame.length);
    if (hold) {
      quiet=rms<Math.max(0.007,noise*1.8)?quiet+1:0;
      if (quiet>=15) {hold=false;quiet=0;}
      return;
    }
    const playback=playing();
    const threshold=Math.max(playback?0.055:0.012,noise*(playback?6:3));
    if (!active) {
      pre.push(frame.slice());
      if (pre.length>16) pre.shift();
      if (rms>=threshold) loud++;
      else {
        loud=0;
        if (!playback && Number.isFinite(rms)) noise=Math.max(0.001,Math.min(0.02,noise*0.95+rms*0.05));
      }
      if (loud<(playback?12:10)) return;
      active=true;
      for(const chunk of pre) {clip.set(chunk,size);size+=chunk.length;}
      pre.length=0;
      start();
      return;
    }
    clip.set(frame,size);size+=frame.length;
    if (rms>=Math.max(0.007,noise*1.8)) {quiet=0;loud++;}
    else quiet++;
    if (quiet>=35 || size>=clip.length) {
      const audio=loud>=10?encode(clip.subarray(0,size)):null;
      if (size===clip.length) discard();else reset();
      finish(audio);
    }
  }
  function push(chunk) {
    for (let i=0;i<chunk.length;) {
      const n=Math.min(chunk.length-i,frame.length-offset);
      frame.set(chunk.subarray(i,i+n),offset);i+=n;offset+=n;
      if (offset===frame.length) {offset=0;processFrame();}
    }
  }
  return {push,reset:discard};
}

export async function continuousInput(signal,events) {
  const segments=speechSegments(events);
  const capture=await openInput(signal,segments.push,events.end);
  signal.throwIfAborted();
  capture.timeout(15*60000);
  signal.addEventListener('abort',segments.reset,{once:true});
  return segments.reset;
}
