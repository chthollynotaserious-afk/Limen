export function videoTools({owner,core,allows,has,add,word,text,number,images},symbol) {
  if (!allows('workspace') || !allows('media') || !has('perception') || !has('workspace')) return;
  const perception=core.host.getPluginInstance('perception');
  if (!perception?.analyze) return;
  const seconds={type:'number',minimum:0,maximum:120};
  const base={path:word,sha:{...text(64),pattern:'^[a-f0-9]{64}$'}};
  const region={...text(19),pattern:'^[0-9]{1,4}(,[0-9]{1,4}){3}$'};
  const cut={region,zoom:number(1,4)},layout={...cut,count:number(1,24),cols:number(1,6)};
  const range={...layout,t0:seconds,t1:seconds};
  function register(mode,description,params={},required=[]) {
    add('vw_'+mode,description,mode==='manual'?{}:{...base,...params},mode==='manual'?[]:['path',...required],async(a,signal)=>{
      const {image,...result}=await owner.video({...a,mode},signal);
      if (!image) return result;
      const output=images([image]);
      output[symbol].unshift({type:'text',text:JSON.stringify(result)});
      return output;
    });
  }
  register('manual','查看工作区视频和动图分析说明。');
  register('probe','检查视频帧率、分辨率、运动、估计切点、静止和静音。');
  register('plan','生成带帧号的抽帧计划。',{t0:seconds,t1:seconds,count:layout.count});
  register('sheet','优先考虑切点的联络表，附时间和格位。',range);
  register('grid','按时间段均匀抽帧的网格。',range);
  register('read','读取给定秒数的原始帧，支持局部裁剪与放大。',{time:seconds,...cut},['time']);
  register('seq','按中心时刻、间隔或 times 秒数组查看区域连续动作。默认中心为视频中点。',{...layout,center:seconds,
    step:{type:'number',minimum:.02,maximum:5},times:{type:'array',minItems:1,maxItems:24,items:seconds}});
  register('gif','按动画时长生成 GIF 或 WebP 的时间网格。',layout);
  register('audio_probe','测量声道活动、峰值、平均音量和静音时段。');
  if (perception.canTranscribe) register('asr','检测静音并分段识别音频，标出重复转写。');
}
