import {billingProvider} from './providers.mjs';
/**
 * 账单余额监控与充值助手（billing-watch）标准 Bridge 插件入口。
 *
 * 规矩：
 *   - 仅在配置显式启用（plugins['billing-watch'].enabled === true 或 legacy billing.enabled === true）时实例化；
 *   - 状态文件落盘在插件专属目录 ctx.state（<stateDir>/billing-watch/billing-state.json）；
 *   - 绝不向日志或回复输出任何密钥正文；
 *   - 轮询定时任务在 stop() 时彻底清零；
 *   - 仅允许主人私聊触发 /余额、/充值、/千问登录，崩溃由 pluginHost 完全隔离。
 */
import path from 'node:path';
import { createBillingWatch } from './billing-watch.js';

const BALANCE_COMMANDS = new Set(['余额', 'balance']);
const RECHARGE_COMMANDS = new Set(['充值', '充', 'recharge']);
const QWEN_LOGIN_COMMANDS = new Set(['千问登录', 'qwen-login']);
const ALL_BILLING_COMMANDS = new Set([
  ...BALANCE_COMMANDS,
  ...RECHARGE_COMMANDS,
  ...QWEN_LOGIN_COMMANDS,
]);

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

async function sendOwnerQrImage(cmdCtx, svc, buffer) {
  if (typeof cmdCtx?.sendOwnerImage === 'function') {
    await cmdCtx.sendOwnerImage(buffer);
    return;
  }
  if (typeof cmdCtx?.sendImageV2 === 'function' && cmdCtx?.key) {
    await cmdCtx.sendImageV2(cmdCtx.key, { buffer, mimeType: 'image/png', source: 'billing-qr' });
    return;
  }
  if (typeof svc?.sendOwnerImage === 'function') {
    await svc.sendOwnerImage(buffer);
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
      rule: 'owner-plugin.billing-watch',
      decision: 'allow',
      ok: true,
      ref: ref || {},
    });
  }
}

export function createPlugin(ctx, testDeps = {}) {
  const getSvc = () => resolveService(ctx.service);
  const stateFile = ctx.state.resolvePath(ctx.config.stateFileName || 'billing-state.json');
  const rootDir = getSvc().rootDir || process.cwd();
  const configPath = ctx.config.configPath || path.join(rootDir, 'billing.config.json');

  const network=ctx.config.network===true ? (url,opts={})=>fetch(url,{
    ...opts,redirect:'error',signal:AbortSignal.any([ctx.currentSignal?.()??ctx.signal,opts.signal].filter(Boolean)),
  }) : undefined;
  const provider=billingProvider(ctx);
  const billingFactory = testDeps.createBillingWatch ?? createBillingWatch;
  const service = testDeps.service ?? billingFactory({
    stateFile,ordersAllowed:provider.ordersAllowed,maxAmount:provider.maxAmount,
    currentSignal:ctx.currentSignal,
    configPath,
    ...(ctx.config.credentialsPath ? { credentialsPath: ctx.config.credentialsPath } : {}),
    notify: async (text) => {
      const svc = getSvc();
      if (typeof svc.sendOwner === 'function') await svc.sendOwner(text);
    },
    log: (...args) => ctx.log(...args),
    nowFn:ctx.now,signal:ctx.signal,schedule:ctx.setTimeout,
    fetchImpl:testDeps.fetchImpl ?? getSvc().fetchImpl ?? network,
    creds:testDeps.creds ?? getSvc().creds,
    fetchers:testDeps.fetchers ?? getSvc().fetchers ?? provider.fetchers,
    runQwen:testDeps.runQwen ?? getSvc().runQwen ?? provider.runQwen,
    startQwenRecharge:testDeps.startQwenRecharge ?? getSvc().startQwenRecharge ?? provider.startQwenRecharge,
  });

  let active = false;

  function start() {
    if (active) return;
    active = true;
    const svc = getSvc();
    const bgDisabled = process.env.DENIA_DISABLE_BG_WATCH === '1'
      || svc.isBgWatchDisabled?.() === true
      || ctx.config.backgroundWatch === false
      || !(network || provider.runQwen || svc.fetchImpl || svc.fetchers || svc.runQwen);
    if (!bgDisabled) {
      service.start?.();
    } else {
      ctx.log('账单监控插件已启动（后台轮询已按配置关闭）');
    }
  }

  function stop() {
    active = false;
    service.stop?.();
    ctx.log('账单监控插件已停止');
  }

  async function tick() {
    if (!active) return { outcome: 'idle' };
    const res = await service.tick?.();
    return { outcome: 'ok', result: res };
  }

  ctx.registerOwnerCommand({
    name: 'billing-watch:command',
    match: (text, cmdCtx) => {
      if (!isOwnerPrivateContext(cmdCtx)) return false;
      const parsed = parseOwnerCommand(text);
      return Boolean(parsed && ALL_BILLING_COMMANDS.has(parsed.cmd));
    },
    handler: async (cmdCtx) => {
      if (!isOwnerPrivateContext(cmdCtx)) return { handled: false };
      const parsed = parseOwnerCommand(cmdCtx.text);
      if (!parsed || !ALL_BILLING_COMMANDS.has(parsed.cmd)) return { handled: false };
      const svc = getSvc();

      if (BALANCE_COMMANDS.has(parsed.cmd)) {
        const text = await service.statusText();
        await sendOwnerReply(cmdCtx, svc, text);
        return { handled: true, action: 'balance', text };
      }

      if (RECHARGE_COMMANDS.has(parsed.cmd)) {
        const out = await service.handleRecharge({ args: parsed.args });
        await sendOwnerReply(cmdCtx, svc, out?.text ?? '充值命令没有返回内容。');
        if (out?.qrPng) {
          try {
            await sendOwnerQrImage(cmdCtx, svc, out.qrPng);
          } catch {
            await sendOwnerReply(cmdCtx, svc, '（二维码图片没发出去，直接点上面的链接也行。）');
          }
        }
        if (out?.order) {
          recordAudit(cmdCtx, 'billing.order', { platform: out.order.platform, amount: out.order.amount });
        }
        return { handled: true, action: 'recharge', text: out?.text ?? '', hasQr: Boolean(out?.qrPng) };
      }

      if (QWEN_LOGIN_COMMANDS.has(parsed.cmd)) {
        if (typeof service.qwenLogin !== 'function') {
          await sendOwnerReply(cmdCtx, svc, '千问登录功能未配置。');
          return { handled: true, action: 'qwen-login', ok: false };
        }
        const out = await service.qwenLogin();
        await sendOwnerReply(cmdCtx, svc, out?.text ?? '');
        recordAudit(cmdCtx, 'billing.qwen-login', {});
        return { handled: true, action: 'qwen-login', text: out?.text ?? '' };
      }

      return { handled: false };
    },
  });

  ctx.registerHelpSection({
    title: '账单余额与充值',
    lines: ['- 余额与充值：/余额、/充值 [ds|千问] [金额]、/充值 确认|状态|取消、/千问登录。'],
  });

  return {
    stateFile,ordersAllowed:provider.ordersAllowed,maxAmount:provider.maxAmount,
    currentSignal:ctx.currentSignal,
    configPath,
    service,
    isActive: () => active,
    start,
    stop,
    tick,
    statusText: () => service.statusText(),
    handleRecharge: (opts) => service.handleRecharge(opts),
    qwenLogin: () => service.qwenLogin(),
  };
}

export default createPlugin;
