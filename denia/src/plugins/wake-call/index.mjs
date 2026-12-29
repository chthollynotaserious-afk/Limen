import {localWake} from './local.mjs';
/**
 * 叫醒来电（wake-call）标准 Bridge 插件入口。
 *
 * 规矩：
 *   - 仅在配置显式启用（plugins['wake-call'].enabled === true 或 legacy wake.enabled === true）时实例化；
 *   - 状态目录限定在 ctx.state（<stateDir>/wake-call/），关闭时零落盘；
 *   - 兜底轮询通过 ctx.setInterval 受宿主托管，停用或崩溃时自动清零；
 *   - 接管主人私聊 /叫醒 / /wake / /闹钟 命令、控制台状态/控制路由与 statusHook，
 *     同时保持 owner-services.mjs 中的 appBridgeServer 核心服务独立正常运作。
 */
import path from 'node:path';
import { createWakeService } from './wake-service.mjs';

const WAKE_COMMANDS = new Set(['叫醒', 'wake', '闹钟']);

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

function cleanText(text, max = 120) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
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
      rule: 'owner-plugin.wake-call',
      decision: 'allow',
      ok: true,
      ref: ref || {},
    });
  }
}

export function createPlugin(ctx, testDeps = {}) {
  const getSvc = () => resolveService(ctx.service);
  const wakeDataDir = ctx.state.resolvePath('');
  // wake-service 内部会调用 wakeDir(stateDir) => path.join(stateDir, 'wake-call')，
  // 因此传入 path.dirname(wakeDataDir) 使其严格落盘在 ctx.state.dir（<stateDir>/wake-call/）。
  const baseStateDir = path.dirname(wakeDataDir);

  const standalone=localWake(ctx,getSvc());
  const wakeFactory = testDeps.createWakeService ?? createWakeService;
  const service = testDeps.service ?? wakeFactory({
    stateDir: baseStateDir,
    now: ctx.now,
    startGeneration:testDeps.startGeneration ?? getSvc().startGeneration ?? standalone.generate,
    sendOwner: async (text) => {
      const svc = getSvc();
      if (typeof svc.sendOwner === 'function') await svc.sendOwner(text);
    },
    sendOwnerVoice: async (file) => {
      const svc = getSvc();
      if (typeof svc.sendOwnerVoice === 'function') await svc.sendOwnerVoice(file);
    },
    log: (...args) => ctx.log(...args),
    fallbackAfterMs: ctx.config.fallbackAfterMs,
    fallbackWindowMs: ctx.config.fallbackWindowMs,
    tickMs: ctx.config.tickMs,
  });

  let active = false;
  let cancelTickTimer = null;

  function clearTimers() {
    if (cancelTickTimer) {
      cancelTickTimer();
      cancelTickTimer = null;
    }
    service.stop?.();
  }

  async function start() {
    if (active) return;
    await standalone.listen();
    active = true;
    const svc = getSvc();
    const bgDisabled = process.env.DENIA_DISABLE_BG_WATCH === '1'
      || svc.isBgWatchDisabled?.() === true
      || ctx.config.backgroundWatch === false;
    if (!bgDisabled && typeof service.tick === 'function') {
      cancelTickTimer = ctx.setInterval(
        async signal=>{await standalone.tick(signal);await service.tick();},
        ctx.config.tickMs ?? 30_000,
      );
      ctx.log(`叫醒来电插件已启动（未接兜底轮询已启用，间隔 ${ctx.config.tickMs ?? 30_000}ms）`);
    } else {
      ctx.log('叫醒来电插件已启动（后台轮询已按配置关闭）');
    }
  }

  function stop() {
    active = false;
    clearTimers();
    ctx.log('叫醒来电插件已停止');
  }

  async function tick() {
    if (!active) return { outcome: 'idle' };
    await standalone.tick(ctx.signal);
    await service.tick();
    return { outcome: 'ok' };
  }

  // ── 控制台路由（/api/wake-call/*）───────────────────────────────────────
  ctx.registerRoute({
    method: 'GET',
    path: '/api/wake-call/status',
    auth: 'console',
    handler: async ({ sendJson }) => {
      const st = service.status();
      sendJson({ ok: true, active, ...st });
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/wake-call/command',
    auth: 'owner',
    handler: async ({ sendJson, readBody,signal }) => {
      const body = await readBody();
      const args = Array.isArray(body?.args)
        ? body.args.map((x) => String(x ?? '').trim()).filter(Boolean)
        : typeof body?.command === 'string'
          ? body.command.trim().split(/\s+/).filter(Boolean)
          : [];
      const out = await service.handle(args,signal);
      sendJson({ ok: true, text: out?.text ?? '', audit: out?.audit ?? null });
    },
  });

  // ── 主人命令（/叫醒、/wake、/闹钟）──────────────────────────────────────
  ctx.registerOwnerCommand({
    name: 'wake-call:command',
    match: (text, cmdCtx) => {
      if (!isOwnerPrivateContext(cmdCtx)) return false;
      const parsed = parseOwnerCommand(text);
      return Boolean(parsed && WAKE_COMMANDS.has(parsed.cmd));
    },
    handler: async (cmdCtx) => {
      if (!isOwnerPrivateContext(cmdCtx)) return { handled: false };
      const parsed = parseOwnerCommand(cmdCtx.text);
      if (!parsed || !WAKE_COMMANDS.has(parsed.cmd)) return { handled: false };
      const svc = getSvc();
      try {
        const out = await service.handle(parsed.args,cmdCtx.signal);
        await sendOwnerReply(cmdCtx, svc, out?.text ?? '叫醒来电没有返回内容。');
        if (out?.audit) recordAudit(cmdCtx, out.audit.event, out.audit.ref || {});
        return { handled: true, ok: true, text: out?.text ?? '', audit: out?.audit ?? null };
      } catch (e) {
        const msg = `叫醒来电出错：${cleanText(e?.message, 120)}`;
        await sendOwnerReply(cmdCtx, svc, msg);
        return { handled: true, ok: false, error: msg };
      }
    },
  });

  ctx.registerHelpSection({
    title: '叫醒来电',
    lines: ['- 叫醒闹钟：/叫醒 7:00 [每天]｜取消｜状态｜试听｜时区 <IANA>。'],
  });

  ctx.registerStatusHook('wakeCall', () => ({
    enabled: true,
    active,
    backgroundWatch: ctx.config.backgroundWatch !== false,
    tickMs: ctx.config.tickMs ?? 30_000,
    fallbackAfterMs: ctx.config.fallbackAfterMs ?? 90_000,
  }));

  return {
    dir: wakeDataDir,
    service,
    isActive: () => active,
    start,
    stop,
    tick,
    handle: (args) => service.handle(args),
    status: () => service.status(),
  };
}

export default createPlugin;
