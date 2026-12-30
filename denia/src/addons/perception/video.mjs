import {wav} from '../../io/pcm.mjs';
import {convert,ffmpeg,inputArgs} from './process.mjs';
import {safeText} from '../../sensitive.js';

const check=ok=>{if (!ok) throw Error('INVALID_CLIP');};
const round=n=>Math.round(n*1000)/1000;
const span=(n,lo,hi)=>Number.isFinite(n)&&n>=lo&&n<=hi;
const choose=(n,lo,hi)=>Number.isInteger(n)&&span(n,lo,hi);
const probe=async(buffer,signal,fields,extra=[])=>JSON.parse((await convert('ffprobe',[
  '-v','error','-of','json','-show_entries',fields,...extra,...inputArgs],buffer,signal,2097152)).toString());
const decode=(buffer,signal,args,limit)=>convert('ffmpeg',[...ffmpeg,...args,'pipe:1'],buffer,signal,limit);

export const manual={
  input:'工作区 inbox 的 MP4、WebM、GIF、WebP 或音频文件，最多 2 MiB。只读。视频最多 120 秒或 7200 帧。',
  order:'先用 probe 查看切点、停顿和声轨，再用 plan 或 sheet 定位。grid 取时间范围，seq 默认从视频中点附近按时间顺序展示连续动作，read 在给定时刻裁剪读字。',
  units:'时间为秒，坐标按原始编码尺寸 x,y,w,h。每张图都附实际帧号和起始时间。动画用帧时间戳采样。',
  audio:'先检查 audio_probe。声学活动无法判定说话内容，静音不转写。ASR 需要独立启用转写服务，重复片段会标记。'
};
async function info(buffer,signal) {
  const record=await probe(buffer,signal,'format=duration:stream=codec_type,codec_name,width,height,duration,channels,sample_rate');
  const video=record.streams?.find(v=>v.codec_type==='video');
  const audio=record.streams?.find(v=>v.codec_type==='audio');
  check(video||audio);
  const duration=Number(record.format?.duration)||0;
  if (video) check(span(duration,0,120.01)&&choose(video.width,1,8192)&&choose(video.height,1,8192)&&video.width*video.height<=12000000);
  return {video,audio,duration};
}

async function frames(buffer,signal,metadata) {
  check(metadata.video);
  const data=await probe(buffer,signal,'frame=best_effort_timestamp_time,duration_time,pkt_duration_time',['-select_streams','v:0']);
  const rows=data.frames??[];
  check(rows.length>=1 && rows.length<=7200);
  const base=Number(rows[0].best_effort_timestamp_time),at=[];
  for (const row of rows) {
    const t=Number(row.best_effort_timestamp_time)-base;
    check(span(t,0,120) && (!at.length||t>=at.at(-1)));
    at.push(t);
  }
  const end=rows.at(-1);
  const tail=Number(end.duration_time??end.pkt_duration_time)||at.at(-1)-at.at(-2)||0.1;
  const duration=at.at(-1)+tail;
  check(span(duration,0.001,120.01));
  const {width,height,codec_name}=metadata.video;
  return {width,height,codec:codec_name,frames:at.length,frameRate:round(at.length/duration),duration:round(duration),at};
}

// Five small luma samples/second. Detect sustained stillness separately
// from jumps. These are estimates, never substituted for source timestamps.
async function changes(buffer,signal,video) {
  const bytes=64*36;
  const raw=await decode(buffer,signal,['-an','-t','120','-vf','fps=5:round=up,scale=64:36,format=gray',
    '-threads','1','-f','rawvideo'],bytes*602);
  const cuts=[],frozen=[],motion=[];
  let still=0;
  const finish=to=>{if (to-still>=4) frozen.push({start:still/5,end:to/5});};
  for (let i=1;i<raw.length/bytes;i++) {
    let delta=0;
    for (let j=i*bytes;j<(i+1)*bytes;j++) delta+=Math.abs(raw[j]-raw[j-bytes]);
    const score=delta/(255*bytes);
    if (score>.16) {
      const previous=video.at.findLast(t=>t<=i/5+.00001);
      if (previous!==undefined) cuts.push(round(previous));
    }
    if (score>.006) {finish(i);still=i;}
    motion.push(round(score));
  }
  finish(raw.length/bytes);
  return {sampleRate:5,cuts,frozen,motion};
}

function plan(video,count,from,to,cuts=[]) {
  const points=[from,...cuts.filter(t=>t>from&&t<to).slice(0,count-1)];
  for (let i=0;points.length<count && i<count;i++) {
    const sorted=[...points,to].sort((a,b)=>a-b);
    const gaps=sorted.slice(1).map((t,i)=>({length:t-sorted[i],at:(t+sorted[i])/2}));
    points.push(gaps.sort((a,b)=>b.length-a.length)[0].at);
  }
  return positions(video,points);
}
function positions({duration,at},times) {
  const found=new Set();
  for (const time of times) {
    check(span(time,0,duration)&&time<duration);
    found.add(at.findLastIndex(t=>t<=time+.00051));
  }
  return [...found].sort((a,b)=>a-b).map(frame=>({frame,time:round(at[frame])}));
}
function crop(video,region) {
  if (region===undefined) return {width:video.width,height:video.height,arg:''};
  check(typeof region==='string'&&/^\d{1,4}(,\d{1,4}){3}$/.test(region));
  const [x,y,width,height]=region.split(',').map(Number);
  check(width>0&&height>0&&x+width<=video.width&&y+height<=video.height);
  return {width,height,arg:`crop=${width}:${height}:${x}:${y}:exact=1,`};
}
async function render(buffer,signal,video,shots,params) {
  const single=params.mode==='read';
  const {width,height,arg}=crop(video,params.region);
  const zoom=params.zoom??(single?2:1);
  check(choose(zoom,1,4)&&choose(shots.length,1,24));
  const cols=Math.min(shots.length,params.cols??(single?1:4)),rows=Math.ceil(shots.length/cols);
  check(choose(cols,1,6));
  const bound=single?1920:384;
  const scale=Math.min(zoom,bound/width,bound/height);
  const w=Math.max(2,Math.floor(width*scale/2)*2),h=Math.max(2,Math.floor(height*scale/2)*2);
  const select=shots.map(s=>`eq(n\\,${s.frame})`).join('+');
  const vf=`select=${select},${arg}scale=${w}:${h},tile=${cols}x${rows}:nb_frames=${shots.length}`;
  const image=await decode(buffer,signal,['-an','-vf',vf,'-frames:v','1','-threads','1','-q:v','2',
    '-c:v','mjpeg','-f','image2pipe'],4194304);
  return {image,mapping:{cols,rows,width:w,height:h,region:params.region,
    shots:shots.map((s,i)=>({...s,row:1+Math.floor(i/cols),col:1+i%cols}))}};
}

export function soundProfile(samples) {
  const size=3200;
  const silence=[];
  let power=0,peak=0,active=0,from=null,blocks=0;
  const finish=end=>{if (from!==null && end-from>=.39) silence.push({start:round(from),end:round(end)});from=null;};
  for (let start=0;start<samples.length;start+=size*2) {
    const count=Math.min(size,(samples.length-start)/2);
    let sum=0;
    for (let n=0;n<count;n++) {
      const v=samples.readInt16LE(start+2*n)/32768;
      sum+=v*v;peak=Math.max(peak,Math.abs(v));
    }
    if (Math.sqrt(sum/count)<.004) from??=start/32000;
    else {active++;finish(start/32000);}
    power+=sum;blocks++;
  }
  const duration=samples.length/32000;
  finish(duration);
  const rms=Math.sqrt(power/Math.max(1,samples.length/2));
  return {duration:round(duration),rmsDb:round(20*Math.log10(Math.max(.000001,rms))),peak:round(peak),
    activity:round(active/Math.max(1,blocks)),classification:active?'audible':'silent',silence};
}
async function sound(buffer,signal,info,hear) {
  if (!info.audio) return {classification:'no-track'};
  const samples=await decode(buffer,signal,['-vn','-t','120','-ac','1','-ar','16000','-threads','1','-f','s16le'],3840000);
  const profile=soundProfile(samples);
  if (!hear || profile.classification==='silent') return profile;
  const segments=[];
  let length=0;
  for (let pos=0;pos<samples.length;pos+=640000) {
    signal.throwIfAborted();
    const clip=samples.subarray(pos,pos+640000);
    if (soundProfile(clip).classification==='silent') continue;
    const text=safeText(String(await hear(wav(clip),signal)??'').trim()).slice(0,2400);
    if (!text) continue;
    const repeated=/(.{2,32})\1{3}/u.test(text)||segments.some(s=>s.text===text);
    segments.push({start:pos/32000,end:round((pos+clip.length)/32000),text,repeated});
    length+=text.length;
    if (length>12000) break;
  }
  return {...profile,segments,reviewRequired:!segments.length||segments.some(s=>s.repeated)};
}

export async function analyzeVideo(buffer,params,signal,hear) {
  check(Buffer.isBuffer(buffer)&&buffer.length<=2097152);
  const {mode}=params;
  const metadata=await info(buffer,signal);
  if (mode==='audio_probe'||mode==='asr') return sound(buffer,signal,metadata,mode==='asr'?hear:null);
  const video=await frames(buffer,signal,metadata);
  const {at,...details}=video;
  const count=params.count??12,from=params.t0??0,to=params.t1??video.duration;
  check(choose(count,1,24)&&span(from,0,video.duration)&&span(to,from,video.duration)&&to>from);
  if (mode==='probe') return {...details,...await changes(buffer,signal,video),audio:await sound(buffer,signal,metadata)};
  if (mode==='gif') check(['gif','webp'].includes(video.codec));
  let shots;
  if (mode==='read') shots=positions(video,[params.time]);
  else if (mode==='seq') {
    const step=params.step??.1;
    check(span(step,.02,5));
    if (params.times) {
      check(Array.isArray(params.times)&&choose(params.times.length,1,24));
      shots=positions(video,params.times);
    } else {
      const center=params.center??video.duration/2;
      check(span(center,0,video.duration));
      const times=Array.from({length:count},(_,i)=>center+(i-(count-1)/2)*step)
        .filter(t=>t>=0&&t<video.duration);
      shots=positions(video,times.length?times:[Math.min(center,at.at(-1))]);
    }
  } else if (mode==='grid'||mode==='gif') {
    shots=positions(video,Array.from({length:count},(_,i)=>from+(to-from)*i/count));
  } else {
    check(mode==='plan'||mode==='sheet');
    shots=plan(video,count,from,to,(await changes(buffer,signal,video)).cuts);
  }
  if (mode==='plan') return {...details,shots};
  return render(buffer,signal,video,shots,params);
}
