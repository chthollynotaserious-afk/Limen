import {mailboxHelp} from './mailbox.mjs';
/**
 * Gmail 邮箱助手（gmail）标准 Bridge 插件入口。
 *
 * 规矩：
 *   - 仅在配置显式启用（plugins.gmail.enabled === true 或 legacy gmail.enabled === true）时实例化；
 *   - 所有状态与凭据路径限定在 ctx.state（<stateDir>/gmail/），绝不向日志或回复输出任何密钥正文；
 *   - 轮询定时任务通过 ctx.setTimeout / ctx.setInterval 受宿主托管，关闭或停用时自动清零；
 *   - 仅允许主人私聊触发 /邮件 / /mail / /gmail，崩溃由 pluginHost 完全隔离。
 */
import { createGmailClient } from './gmail-client.mjs';
import { createGmailService } from './gmail-service.mjs';

const GMAIL_COMMANDS = new Set(['邮件', 'mail', 'gmail']);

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
      rule: 'owner-plugin.gmail',
      decision: 'allow',
      ok: true,
      ref: ref || {},
    });
  }
}

export function createPlugin(ctx, testDeps = {}) {
  const dir = ctx.state.resolvePath('');
  const credentialsFile = ctx.state.resolvePath(ctx.config.credentialsFileName || 'credentials.json');
  const getSvc = () => resolveService(ctx.service);

  const clientFactory = testDeps.createClient
    ?? ((opts) => createGmailClient(opts));
  const serviceFactory = testDeps.createService
    ?? ((opts) => createGmailService(opts));

  const network=ctx.config.network===true ? (url,opts={})=>{
    const endpoint=new URL(url);
    if (!['https://oauth2.googleapis.com','https://gmail.googleapis.com'].includes(endpoint.origin) ||
        endpoint.username || endpoint.password) throw new Error('GMAIL_ENDPOINT_DENIED');
    const signals=[ctx.currentSignal?.()??ctx.signal,AbortSignal.timeout(20000),opts.signal].filter(Boolean);
    return fetch(endpoint,{...opts,redirect:'error',signal:AbortSignal.any(signals)});
  } : null;
  const fetchImpl=testDeps.fetchImpl ?? getSvc().fetchImpl ?? network;
  const client = testDeps.client ?? getSvc().client ?? clientFactory({
    mode: 'service',
    credentialsFile,
    fetchImpl:fetchImpl ?? (async()=>{throw new Error('GMAIL_UNAVAILABLE');}),
    now: ctx.now,
  });

  const service = serviceFactory({
    mailboxConfig:ctx.config.mailbox,
    dir,
    client,
    credentialsFile,
    now: ctx.now,
    log: (...args) => ctx.log(...args),
    sendOwner: async (text) => {
      const svc = getSvc();
      if (typeof svc.sendOwner === 'function') await svc.sendOwner(text);
    },
    fetchImpl:fetchImpl ?? (async()=>{throw new Error('GMAIL_UNAVAILABLE');}),
    checkEveryMs: ctx.config.checkEveryMs,
  });

  let active = false;
  let cancelInitialTimer = null;
  let cancelIntervalTimer = null;

  function clearTimers() {
    if (cancelInitialTimer) {
      cancelInitialTimer();
      cancelInitialTimer = null;
    }
    if (cancelIntervalTimer) {
      cancelIntervalTimer();
      cancelIntervalTimer = null;
    }
    service.stop?.();
  }

  async function tick() {
    if (!active) return { outcome: 'idle' };
    const res = await service.checkAndRemind();
    return { outcome: res ? 'reminded' : 'ok', result: res };
  }

  function start() {
    if (active) return;
    active = true;
    const svc = getSvc();
    const bgDisabled = process.env.DENIA_DISABLE_BG_WATCH === '1'
      || svc.isBgWatchDisabled?.() === true
      || !fetchImpl && !testDeps.client && !svc.client
      || ctx.config.backgroundWatch === false;
    if (!bgDisabled) {
      cancelInitialTimer = ctx.setTimeout(() => {
        cancelInitialTimer = null;
        return service.checkAndRemind();
      }, ctx.config.initialCheckDelayMs ?? 120_000);
      cancelIntervalTimer = ctx.setInterval(
        () => service.checkAndRemind(),
        ctx.config.checkEveryMs ?? 3_600_000,
      );
      ctx.log('Gmail 授权到期提醒监控已启动');
    } else {
      ctx.log('Gmail 插件已启动（后台提醒轮询已按配置关闭）');
    }
  }

  function stop() {
    active = false;
    clearTimers();
    ctx.log('Gmail 插件已停止');
  }

  ctx.registerOwnerCommand({
    name: 'gmail:command',
    match: (text, cmdCtx) => {
      if (!isOwnerPrivateContext(cmdCtx)) return false;
      const parsed = parseOwnerCommand(text);
      return Boolean(parsed && GMAIL_COMMANDS.has(parsed.cmd));
    },
    handler: async (cmdCtx) => {
      if (!isOwnerPrivateContext(cmdCtx)) return { handled: false };
      const parsed = parseOwnerCommand(cmdCtx.text);
      if (!parsed || !GMAIL_COMMANDS.has(parsed.cmd)) return { handled: false };
      const svc = getSvc();
      if (!fetchImpl && !testDeps.client && !svc.client) {
        const text='未接入邮箱服务。';
        await sendOwnerReply(cmdCtx,svc,text);
        return {handled:true,ok:false,text};
      }
      const out = await service.handle(parsed.args);
      await sendOwnerReply(cmdCtx, svc, out?.text ?? '邮箱没有返回内容。');
      if (out?.audit) recordAudit(cmdCtx, out.audit.event, out.audit.ref || {});
      return { handled: true, ok: true, text: out?.text ?? '', audit: out?.audit ?? null };
    },
  });

  ctx.registerHelpSection({
    title: 'Gmail 邮箱',
    lines: [...(ctx.config.mailbox?[mailboxHelp]:[]),'- 邮箱管理：/邮件 状态｜草稿｜预览 <编号>｜发送 <编号> <确认码>｜丢弃 <编号>｜授权。'],
  });

  return {
    dir,
    credentialsFile,
    service,
    isActive: () => active,
    start,
    stop,
    tick,
    handle: (args) => service.handle(args),
  };
}

export default createPlugin;
