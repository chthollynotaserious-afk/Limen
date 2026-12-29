import fs from 'node:fs';
import {spawn} from 'node:child_process';
import {endpoint} from '../../io/local-client.mjs';
import {pickPaymentUrl} from './billing-watch.js';

const validID=value=>typeof value==='string' && /^[A-Za-z0-9_.@+-]{3,100}$/.test(value);
const result=value=>({code:0,stdout:JSON.stringify(value),stderr:''});
const failed={code:1,stdout:'',stderr:'账单服务暂不可用'};
const denied={ok:false,error:'账户、额度或授权不匹配'};
const blocked=()=>({ok:false,platform:'qwen',error:'账单服务暂不可用'});
const live=ctx=>ctx.currentSignal?.()??ctx.signal;

export function billingProvider(ctx) {
  const spec=ctx.config.gateway,cli=ctx.config.qwenCli;
  if (!spec && !cli) return {};
  if (spec && cli || cli && ctx.config.network!==true) throw Error('AMBIGUOUS_BILLING_PROVIDER');
  const cfg=spec??cli;
  if (cfg.orders && (!validID(cfg.account) || (spec && !spec.tokenEnv))) throw Error('BILLING_CONFIG');
  const run=spec?null:privateCli(ctx);
  const request=spec?endpoint({...spec,timeoutMs:spec.timeoutMs??7000}):null;
  async function call(action,data={}) {
    const out=await request({action,platform:'qwen',...data},{signal:live(ctx),limit:65536});
    if (out?.ok!==true || (cfg.account && out.account!==cfg.account)) throw Error('BILLING_IDENTITY');
    return out;
  }
  async function runQwen(args,options) {
    try {
      if (!['auth status --format json','auth login --init-only --format json',
        'auth login --complete --timeout 285 --format json','billing balance summary --format json']
        .some(command=>JSON.stringify(command.split(' '))===JSON.stringify(args))) return failed;
      if (args[0]==='auth' && args[1]==='login' && !cfg.login) return failed;
      if (run) {
        const r=await run(args,options);
        if (args[1]==='status' && cfg.account && JSON.parse(r.stdout)?.user?.aliyunId!==cfg.account) return failed;
        return r;
      }
      if (args[1]==='status') return result({user:{aliyunId:(await call('status')).account}});
      if (args[1]==='login' && args[2]==='--init-only') {
        return result({events:[{event:'device_code',verification_url:(await call('login')).url}]});
      }
      if (args[1]==='login' && args[2]==='--complete') return result({authenticated:(await call('complete')).authenticated===true});
      if (args[0]==='billing' && args[2]==='summary') {
        const r=await call('balance');
        if (r.currency!=='CNY' || !Number.isFinite(r.available)) return failed;
        return result({availableAmount:r.available,currency:'CNY'});
      }
    } catch {}
    return failed;
  }
  async function startQwenRecharge(amount,ref) {
    if (!cfg.orders || !Number.isFinite(amount) || amount<=0 || amount>(cfg.maxAmount??200)) return denied;
    try {
      if (run) return await run(['billing','balance','recharge','--channel','alipay','--amount',amount.toFixed(2),
        '--format','text'],{order:true});
      const out=await call('request-code',{amount,account:cfg.account,ref,currency:'CNY'});
      if (out.ref===ref && out.amount===amount && out.currency==='CNY') return {ok:true,paymentUrl:out.paymentUrl};
    } catch {}
    return {ok:false,error:'未收到可核对的订单回执'};
  }
  const fetchers=spec?.deepseek?{deepseek:async()=>{
    try {
      const r=await request({action:'balance',platform:'deepseek'},{signal:live(ctx),limit:65536});
      if (r?.ok===true && r.currency==='CNY' && [r.total,r.toppedUp,r.granted].every(Number.isFinite))
        return {ok:true,platform:'deepseek',currency:'CNY',total:r.total,available:r.available===true,toppedUp:r.toppedUp,granted:r.granted};
    } catch {}
    return {...blocked(),platform:'deepseek'};
  }}:undefined;
  return {runQwen,startQwenRecharge,fetchers,ordersAllowed:cfg.orders===true, maxAmount:cfg.maxAmount??200};
}

// Opt-in private copy of the CLI. No sudo, inherited credentials, ambient
// shell commands or caller-controlled argument vectors.
function privateCli(ctx) {
  const file=ctx.state.resolvePath('qianwen'),home=ctx.state.resolvePath('cli-home');
  if (!fs.lstatSync(file).isFile() || fs.realpathSync(file)!==file) throw Error('BILLING_BINARY');
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  if (fs.realpathSync(home)!==home) throw Error('BILLING_DIRECTORY');
  const children=new Set();
  ctx.onDispose(()=>{for(const child of children) child.kill('SIGKILL');});
  return (args,{order=false,timeoutMs=7000}={})=>new Promise(resolve=>{
    const signal=live(ctx);
    signal.throwIfAborted();
    const child=spawn(file,args,{cwd:home,stdio:['ignore','pipe','ignore'],env:{HOME:home,PATH:'/usr/bin:/bin',LANG:'C.UTF-8'}});
    children.add(child);
    let buffer='',finished=false;
    const stop=()=>{if(children.has(child)) child.kill('SIGKILL');};
    const fail=()=>{stop();complete(order?{ok:false,error:'订单状态待核对'}:failed);};
    const timer=setTimeout(fail,timeoutMs);
    function complete(value) {
      if (finished) return;
      finished=true;
      clearTimeout(timer);
      signal.removeEventListener('abort',fail);
      resolve(value);
    }
    signal.addEventListener('abort',fail,{once:true});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      buffer+=chunk;
      if (buffer.length>65536) return fail();
      if (!finished && order && /[\s\r\n]/.test(buffer)) {
        const paymentUrl=pickPaymentUrl(buffer.slice(0,buffer.search(/\S*$/)));
        if (paymentUrl) complete({ok:true,stop,paymentUrl});
      }
    });
    child.once('error',fail);
    child.once('close',code=>{
      children.delete(child);
      if (code!==0) return fail();
      if (order) {
        const paymentUrl=pickPaymentUrl(buffer);
        if (!paymentUrl) return fail();
        return complete({ok:true,stop,paymentUrl});
      }
      complete({code,stdout:buffer,stderr:''});
    });
  });
}
