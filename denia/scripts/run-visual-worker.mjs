// One authenticated claim only. No launcher retries an uncertain render.
import {processVisualJob} from './visual-worker.mjs';
const {DENIA_VISUAL_PORT,DENIA_VISUAL_TOKEN,DENIA_DRAW_ENDPOINT,DENIA_DRAW_PROTOCOL}=process.env;
const controller=new AbortController();
for (const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>controller.abort());
try {
  const result=await processVisualJob({port:Number(DENIA_VISUAL_PORT),token:DENIA_VISUAL_TOKEN,
    provider:{endpoint:DENIA_DRAW_ENDPOINT,timeoutMs:180000,
      ...(process.env.DENIA_SERVICE_DRAW?{tokenEnv:'DENIA_SERVICE_DRAW'}:{})},
    protocol:DENIA_DRAW_PROTOCOL,signal:controller.signal});
  console.log(JSON.stringify(result));
} catch {console.error('绘图任务未确认。请检查本地配置和主程序任务状态。');process.exitCode=1;}
