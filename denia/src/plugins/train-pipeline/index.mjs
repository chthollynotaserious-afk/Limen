import {localTraining} from './local.mjs';
import { dataPath } from '../../paths.mjs';
/**
 * 离线训练与模型审批流水线（train-pipeline）标准 Bridge 插件入口。
 *
 * 规矩：
 *   - 仅在配置显式启用（plugins['train-pipeline'].enabled === true 或 legacy trainPipeline.enabled === true）时实例化；
 *   - 状态文件落盘在插件专属目录 ctx.state（<stateDir>/train-pipeline/train-pipeline.json）；
 *   - 仅允许主人私聊触发 /训练 / /train / /模型审批，崩溃由 pluginHost 完全隔离；
 *   - 关闭或移除插件时零命令、零帮助项、零后台任务、零写盘。
 */
import { createTrainPipelineService } from './train-pipeline.js';

const TRAIN_COMMANDS = new Set(['训练', 'train', '模型审批']);

function resolveService(rawService) {
  if (typeof rawService === 'function') return rawService() || {};
  return rawService && typeof rawService === 'object' ? rawService : {};
}

function parseOwnerCommand(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith('/')) return null;
  const parts = trimmed.slice(1).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  return { cmd: parts[0].toLowerCase(), args: parts.slice(1) };
}

function isOwnerPrivateContext(cmdCtx) {
  if (!cmdCtx?.isOwner) return false;
  if (cmdCtx.kind && cmdCtx.kind !== 'private') return false;
  return true;
}

async function sendOwnerReply(cmdCtx, svc, text) {
  if (typeof cmdCtx?.sendOwner === 'function') {
    await cmdCtx.sendOwner(text);
    return;
  }
  if (typeof cmdCtx?.sendToQQ === 'function' && cmdCtx?.key) {
    await cmdCtx.sendToQQ(cmdCtx.key, text);
    return;
  }
  if (typeof svc?.sendOwner === 'function') {
    await svc.sendOwner(text);
  }
}

function recordAudit(cmdCtx, event, ref) {
  if (typeof cmdCtx?.audit === 'function') {
    cmdCtx.audit(event, ref || {});
    return;
  }
  if (typeof cmdCtx?.auditOwner === 'function') {
    cmdCtx.auditOwner(event, {
      actor: cmdCtx.auditActor?.(cmdCtx.event?.user_id, true),
      rule: 'owner-plugin.train-pipeline',
      decision: 'allow',
      ok: true,
      ref: ref || {},
    });
  }
}

async function defaultCheckQueue(options) {
  const { runCheckQueue } = await import('./train-pipeline-cli.mjs');
  return runCheckQueue(options);
}

export function createPlugin(ctx, testDeps = {}) {
  const getSvc = () => resolveService(ctx.service);
  const stateFile = ctx.state.resolvePath(ctx.config.stateFileName || 'train-pipeline.json');
  const stagingDir = ctx.config.stagingDir || dataPath('models/staging');
  const queueDir = ctx.config.queueDir || dataPath('training-queue/latest');

  const local=localTraining(ctx);
  const serviceFactory = testDeps.createTrainPipelineService ?? createTrainPipelineService;
  const service = testDeps.service ?? serviceFactory({
    stateFile,
    stagingDir,
    queueDir,
    checkQueue: async () => {
      const svc = getSvc();
      if (typeof testDeps.checkQueue === 'function') return testDeps.checkQueue();
      if (typeof svc.checkQueue === 'function') return svc.checkQueue();
      return defaultCheckQueue({ stateFile, queueDir, ownerQQ: svc.getOwnerQQ?.() });
    },
    deployModel:testDeps.deployModel ?? testDeps.switchModel ?? getSvc().deployModel,
    log: (...args) => ctx.log(...args),
  });

  let active = false;

  function start() {
    if (active) return;
    active = true;
    ctx.log('训练审批流水线插件已启动');
  }

  function stop() {
    active = false;
    ctx.log('训练审批流水线插件已停止');
  }

  ctx.registerOwnerCommand({
    name: 'train-pipeline:command',
    match: (text, cmdCtx) => {
      if (!isOwnerPrivateContext(cmdCtx)) return false;
      const parsed = parseOwnerCommand(text);
      return Boolean(parsed && TRAIN_COMMANDS.has(parsed.cmd));
    },
    handler: async (cmdCtx) => {
      if (!isOwnerPrivateContext(cmdCtx)) return { handled: false };
      const parsed = parseOwnerCommand(cmdCtx.text);
      if (!parsed || !TRAIN_COMMANDS.has(parsed.cmd)) return { handled: false };
      const svc = getSvc();
      const result=await local.handle(parsed.args,service,{stagingDir,queueDir,signal:cmdCtx.signal});
      if (result!==undefined) {
        await sendOwnerReply(cmdCtx,svc,result);
        return {handled:true};
      }
      const res = await service.handle(parsed.args);
      await sendOwnerReply(cmdCtx, svc, res?.text ?? '训练流水线没有返回内容。');
      if (res?.ok) {
        recordAudit(cmdCtx, `train.${res.action || 'command'}`, { candidateId: res.candidateId || '' });
      }
      return { handled: true, ...res };
    },
  });

  ctx.registerHelpSection({
    title: '离线训练与模型审批',
    lines: ['/train collect on|off · export · clear · run <id> [owner] · register <id> · rollback','- 训练审批：/训练 [状态|检查|链接 <url>|阈值 <条数>|通过 [代号]|拒绝 [代号]]。'],
  });

  return {
    stateFile,
    stagingDir,
    queueDir,
    service,
    isActive: () => active,
    start,
    stop,
    handle: (args) => service.handle(args),
  };
}

export default createPlugin;
