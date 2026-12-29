import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {endpoint} from '../../io/local-client.mjs';
import {GEN_ID_RE,verifyStagedArtifact} from './train-pipeline.js';
import {safeText} from '../../sensitive.js';

export function localTraining(ctx) {
  const ports=ctx.service,cfg=ctx.config;
  const worker=cfg.trainer && endpoint(cfg.trainer);
  const file='approved-samples.json',folder='owner-queue';
  let consent=false;
  const scope=()=>ports.memoryScope();
  const rows=()=>{
    const data=ctx.state.readJson(file);
    return data?.scope===scope()?data.samples:[];
  };
  function save(samples) {ctx.state.writeJsonAtomic(file,{scope:scope(),samples});}
  function reset() {
    consent=false;
    save([]);
    for (const name of ['manifest.json','train.jsonl','val.jsonl']) {
      fs.rmSync(ctx.state.resolvePath(folder+'/'+name),{force:true});
    }
  }
  if (cfg.collectOwner) ctx.registerSessionHook('confirmed',item=>{
    if (!consent || item.inline || ![item.text,item.reply].every(x=>x && x.length<=1500 && x===safeText(x) &&
        !/\*\*\*|隐私|私密|不要记|别记|不记录|私聊|手机号|住址|\d{7,}/.test(x))) return;
    const samples=rows();
    samples.push({input:item.text,output:item.reply,at:ctx.now()});
    save(samples.slice(-cfg.sampleLimit));
  });
  ctx.registerSessionHook('forgotten',reset);
  ctx.onDispose(()=>{consent=false;});
  function exportSamples() {
    if (!cfg.collectOwner || !consent) return '本次运行未授权导出。';
    const samples=rows();
    if (!samples.length) return '未积累可用样本。';
    const split=Math.floor(samples.length/10);
    const lines=samples.map(x=>JSON.stringify({messages:[{role:'user',content:x.input},{role:'assistant',content:x.output}]})+'\n');
    const digest=createHash('sha256').update(lines.join('')).digest('hex');
    const write=(name,items)=>{
      const file=ctx.state.resolvePath(folder+'/'+name);
      const tmp=ctx.state.resolvePath(folder+'/'+name+'.tmp');
      fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
      fs.writeFileSync(tmp,items.join(''),{mode:0o600,flush:true});
      fs.renameSync(tmp,file);
    };
    write('train.jsonl',lines.slice(split));
    write('val.jsonl',lines.slice(0,split));
    ctx.state.writeJsonAtomic(folder+'/manifest.json',{scope:scope(),digest,trainRows:lines.length-split,valRows:split,localOnly:true});
    return '已导出本地授权样本，训练 '+(lines.length-split)+' 条，验证 '+split+' 条。';
  }
  async function register(id,service,stagingDir,signal) {
    if (!GEN_ID_RE.test(id??'')) return '请指定有效候选编号。';
    if (service.getState().candidates.some(x=>x.id===id)) return '候选编号已登记。';
    try {
      const file=path.resolve(stagingDir,id,'artifact-manifest.json');
      if (fs.realpathSync(file)!==file || fs.statSync(file).size>16384) throw Error('MANIFEST');
      const manifest=JSON.parse(fs.readFileSync(file,'utf8'));
      if (!/^[a-z0-9][\w.-]{0,122}\.gguf$/i.test(manifest.file)) throw Error('MODEL_NAME');
      const modelPath=path.join(path.dirname(file),manifest.file);
      const artifactSha256=await verifyStagedArtifact({genId:id,modelPath,stagingDir});
      signal.throwIfAborted();
      const report=manifest.report && typeof manifest.report==='object'?manifest.report:{};
      return service.registerCandidate({id,modelPath,artifactSha256,report}).reportText;
    } catch {return '暂存产物验收失败，未登记。';}
  }
  async function handle(args,service,{stagingDir,queueDir,signal}) {
    const [action,id,source]=args;
    if (['collect','采集'].includes(action)) {
      consent=cfg.collectOwner===true && id==='on';
      return consent?'本次运行开始采集本人已确认的普通对话，重启后关闭。':'已停止采集。';
    }
    if (['export','导出'].includes(action)) return exportSamples();
    if (['clear','清空样本'].includes(action)) {reset();return '已清空本地采集样本和该批导出文件。';}
    if (['register','登记'].includes(action)) return register(id,service,stagingDir,signal);
    if (['rollback','回滚'].includes(action)) {
      if (!ports.rollback) return '未接入独立模型切换。';
      const result=await ports.rollback();
      return result.ok?'已验证并切换到上一版本。':'未切换。请检查当前版本和回退文件。';
    }
    if (['run','启动'].includes(action)) {
      if (!worker || !GEN_ID_RE.test(id??'')) return '请配置本机训练器并指定任务编号。';
      const jobs=ctx.state.readJson('jobs.json')??{};
      if (Object.hasOwn(jobs,id)) return '此编号已提交过，请核对本地任务。';
      if (source==='owner') {
        if (!consent) return '本次运行未授权使用私人样本。';
        queueDir=ctx.state.resolvePath(folder);
      }
      const manifest=path.join(queueDir,'manifest.json');
      if (!fs.existsSync(manifest) || fs.realpathSync(manifest)!==manifest || fs.statSync(manifest).size>65536) return '缺少队列清单。';
      const meta=JSON.parse(fs.readFileSync(manifest,'utf8'));
      if (!(meta.trainRows>0) || (source==='owner' && meta.scope!==scope())) return '请先检查训练队列并准备训练样本。';
      jobs[id]={at:ctx.now(),state:'pending'};
      ctx.state.writeJsonAtomic('jobs.json',jobs);
      try {
        const reply=await worker({action:'train',id,queueDir,stagingDir},{signal});
        signal.throwIfAborted();
        if (reply?.ok && reply.id===id) jobs[id].state='accepted';
      } catch { /* a lost receipt is never retried */ }
      ctx.state.writeJsonAtomic('jobs.json',jobs);
      return jobs[id].state==='accepted'?'本机训练器已接收 '+id:'结果未知，未自动重试。';
    }
  }
  ctx.registerStatusHook('training',()=>({collecting:consent,samples:rows().length,
    switchAvailable:!!ports.deployModel,trainer:!!worker,selection:ports.selection?.()}));
  return {handle};
}
