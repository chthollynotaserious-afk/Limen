import {randomBytes} from 'node:crypto';
import {createInterface} from 'node:readline/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

// Interactive Windows only. The caller cannot supply a command, path, flags,
// message, authorization code, delay, or a credential for local consent.
function windowsTerminal() {
  if(process.platform!=='win32'||!process.stdin.isTTY||!process.stderr.isTTY)
    throw Error('LOCAL_POWER_REQUIRES_INTERACTIVE_WINDOWS');
  const root=process.env.SystemRoot;
  if(!root||!/^[A-Za-z]:\\Windows$/i.test(root)) throw Error('LOCAL_POWER_DIRECTORY');
  const file=path.join(root,'System32','shutdown.exe');
  if(fs.realpathSync.native(file).toLowerCase()!==file.toLowerCase()) throw Error('LOCAL_POWER_DIRECTORY');
  return {
    async authorize({label,challenge,signal}) {
      const rl=createInterface({input:process.stdin,output:process.stderr,terminal:true,historySize:0});
      try {
        const answer=await rl.question('\nDenia 请求'+label+'这台 Windows 电脑。请先保存工作。仅在本人同意时输入 '+challenge+
          ' 并回车。直接回车拒绝。\n> ',{signal});
        return answer===challenge;
      } finally {rl.close();}
    },
    async operate(action) {
      if (action!=='shutdown'&&action!=='restart') throw Error('POWER_ACTION');
      await promisify(execFile)(file,[action==='restart'?'/r':'/s','/t','0'],{
        shell:false,timeout:5000,windowsHide:true,env:{SystemRoot:root,WINDIR:root}});
    },
  };
}

export function localPower(enabled,terminal) {
  if (enabled===false || enabled===undefined) return;
  if (enabled!==true) throw Error('POWER_CONFIG');
  const device=terminal??windowsTerminal();
  return async({params,expiresAt},external)=>{
    const action=params?.action;
    const left=expiresAt-Date.now();
    if (!['shutdown','restart'].includes(action) || Object.keys(params).length!==1 || left<1000)
      throw Error('POWER_ACTION');
    const signal=AbortSignal.any([external,AbortSignal.timeout(Math.min(left,45000))]);
    signal.throwIfAborted();
    const challenge=action.toUpperCase()+' '+randomBytes(4).toString('hex');
    const granted=await device.authorize({label:action==='restart'?'重启':'关闭',challenge,signal});
    if (granted!==true || signal.aborted || Date.now()>=expiresAt) return {approved:false};
    await device.operate(action);
    return {approved:true};
  };
}
