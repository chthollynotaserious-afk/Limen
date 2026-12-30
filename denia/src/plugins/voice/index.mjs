import {attachPacks} from './packs.mjs';
import {speechProvider,bindVoiceReplies} from './speech.mjs';
/**
 * 语音与 GPT-SoVITS 控制（voice）标准 Bridge 插件入口。
 *
 * 规矩：
 *   - 仅在配置显式启用（plugins.voice.enabled === true 或 legacy voice.enabled === true）时实例化；
 *   - 接管 gsvController 生命周期与空闲自动关闭巡检（通过 ctx.setInterval 受宿主托管，停用时清零）；
 *   - 接管 /api/voice/*、/api/gsv/*、/api/communication/* 控制台路由与主人 /tts / /gsv 命令；
 *   - 关闭或移除插件时，路由、命令、控制器引用与定时任务全部清零，崩溃由 pluginHost 完全隔离。
 */
import {localControls,readRules} from './local-controls.mjs';
import {startCalls} from './calls.mjs';
import { createGsvController } from './gsv-control.js';

const TTS_COMMANDS = new Set(['tts', 'gsv']);

const VOICE_PACK_POST_ROUTES = Object.freeze([
  '/api/voice/packs/install',
  '/api/voice/packs/sample',
  '/api/voice/packs/restore',
  '/api/voice/packs/import-inspect',
  '/api/voice/packs/import',
  '/api/voice/packs/import-cancel',
  '/api/voice/packs/import-delete-source',
  '/api/voice/packs/import-delete-backup',
  '/api/voice/packs/remove',
  '/api/voice/packs/activate',
  '/api/voice/packs/start',
  '/api/voice/packs/cancel',
  '/api/voice/packs/clean',
  '/api/voice/packs/stop',
  '/api/voice/packs/cloud-config',
  '/api/voice/packs/enable',
  '/api/voice/packs/test',
]);

const VOICE_PACK_GET_ROUTES = Object.freeze([
  '/api/voice/packs',
  '/api/voice/packs/cloud-stats',
  '/api/voice/packs/cloud-config',
  '/api/voice/packs/sample',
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
      rule: 'owner-plugin.voice',
      decision: 'allow',
      ok: true,
      ref: ref || {},
    });
  }
}

export function createPlugin(ctx, testDeps = {}) {
  const getSvc = () => resolveService(ctx.service);
  bindVoiceReplies(ctx,getSvc());

  const gsvFactory = testDeps.createGsvController ?? createGsvController;
  const gsvController = testDeps.gsvController ?? getSvc().gsvController ?? gsvFactory({
    config:ctx.config,state:ctx.state,now:ctx.now,currentSignal:ctx.currentSignal,
    ...(getSvc().gsvOptions ?? {}),
    ...(testDeps.gsvOptions || {}),
    signal:ctx.signal,
  });

  let active = false;
  let calls;
  let cancelIdleTimer = null;

  function clearTimers() {
    if (cancelIdleTimer) {
      cancelIdleTimer();
      cancelIdleTimer = null;
    }
    gsvController.stopIdleWatch?.();
  }

  async function start() {
    if (active) return;
    active = true;
    const svc = getSvc();
    if (ctx.config.callPort!==undefined) {
      calls=await startCalls({signal:ctx.signal,timeoutMs:ctx.config.callTimeoutMs,
        listen:svc.listenCalls,respond:svc.respond,audio:svc.audio});
      ctx.onDispose(()=>calls.close());
    }
    await svc.setGsvController?.(gsvController);
    const bgDisabled = process.env.DENIA_DISABLE_BG_WATCH === '1'
      || svc.isBgWatchDisabled?.() === true
      || ctx.config.idleWatch === false;
    if (!bgDisabled && gsvController.available!==false && typeof gsvController.tickIdle === 'function') {
      cancelIdleTimer = ctx.setInterval(
        () => gsvController.tickIdle(),
        ctx.config.idleCheckIntervalMs ?? 300_000,
      );
      ctx.log(`语音插件已启动（gsv 空闲自动关闭巡检已启用，间隔 ${ctx.config.idleCheckIntervalMs ?? 300_000}ms）`);
    } else {
      ctx.log('语音插件已启动（gsv 空闲巡检已按配置关闭）');
    }
  }

  async function stop() {
    active = false;
    clearTimers();
    const svc = getSvc();
    await svc.setGsvController?.(null);
    ctx.log('语音插件已停止');
  }

  async function tick() {
    if (!active) return { outcome: 'idle' };
    if (typeof gsvController.tickIdle !== 'function') return { outcome: 'idle' };
    const result = await gsvController.tickIdle();
    return { outcome: result?.action || 'none', result };
  }

  function requireConsoleHandler(name) {
    return async (request) => {
      const svc = getSvc();
      const handlers = typeof svc.getConsoleHandlers === 'function'
        ? svc.getConsoleHandlers()
        : svc.consoleHandlers;
      const fn = handlers?.[name] ?? svc.consoleHandlers?.[name];
      if (typeof fn !== 'function') {
        request.sendJson({ ok: false, code: 'VOICE_HANDLER_UNAVAILABLE', error: `语音路由处理器未就绪：${name}` }, 503);
        return;
      }
      return fn(request);
    };
  }

  // ── 控制台语音路由（/api/voice/*）──────────────────────────────────────
  ctx.registerRoute({ method: 'POST', path: '/api/voice/tts-check', auth: 'console', handler: requireConsoleHandler('ttsCheck') });
  ctx.registerRoute({ method: 'GET', path: '/api/voice/rules', auth: 'console', handler: requireConsoleHandler('rulesGet') });
  ctx.registerRoute({ method: 'POST', path: '/api/voice/rules', auth: 'console', handler: requireConsoleHandler('rulesPost') });
  ctx.registerRoute({ method: 'POST', path: '/api/voice/send', auth: 'console', handler: requireConsoleHandler('voiceSend') });
  ctx.registerRoute({ method: 'GET', path: '/api/voice/list', auth: 'console', handler: requireConsoleHandler('voiceList') });

  for (const routePath of VOICE_PACK_GET_ROUTES) {
    ctx.registerRoute({ method: 'GET', path: routePath, auth: 'console', handler: requireConsoleHandler('packsDispatch') });
  }
  for (const routePath of VOICE_PACK_POST_ROUTES) {
    ctx.registerRoute({ method: 'POST', path: routePath, auth: 'console', handler: requireConsoleHandler('packsDispatch') });
  }

  // ── GPT-SoVITS 控制器路由（/api/gsv/*）────────────────────────────────
  ctx.registerRoute({
    method: 'GET',
    path: '/api/gsv/status',
    auth: 'console',
    handler: async ({ sendJson }) => {
      const st = await gsvController.status();
      sendJson({ ok: true, ...st });
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/gsv/start',
    auth: 'console',
    handler: async ({ sendJson, readBody }) => {
      const body = await readBody();
      const reason = cleanText(body?.reason || 'console', 80);
      const actor = body?.actor === 'self' ? 'self' : 'owner';
      const r = actor === 'self' && typeof gsvController.ensureStarted === 'function'
        ? await gsvController.ensureStarted({ actor: 'self', reason })
        : await gsvController.start();
      sendJson({ ...r, action: 'start', idleMinutes: ctx.config.idleMinutes ?? 20 }, r?.ok ? 200 : (r?.code === 'TTS_RATE_LIMITED' ? 429 : 503));
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/gsv/stop',
    auth: 'console',
    handler: async ({ sendJson }) => {
      const r = await gsvController.stop();
      sendJson({ ...r, action: 'stop' }, r?.ok ? 200 : 500);
    },
  });

  // ── 交流方式决策路由（/api/communication/*）─────────────────────────────
  ctx.registerRoute({
    method: 'GET',
    path: '/api/communication/status',
    auth: 'owner',
    handler: async ({ sendJson }) => {
      const comm = getSvc().communication;
      if (!comm || typeof comm.status !== 'function') {
        sendJson({ ok: false, code: 'COMMUNICATION_UNAVAILABLE', error: '交流方式决策服务未就绪' }, 503);
        return;
      }
      sendJson(comm.status());
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/communication/decide',
    auth: 'owner',
    handler: async ({ sendJson, readBody }) => {
      const svc = getSvc();
      const comm = svc.communication;
      if (!comm || typeof comm.decide !== 'function') {
        sendJson({ ok: false, code: 'COMMUNICATION_UNAVAILABLE', error: '交流方式决策服务未就绪' }, 503);
        return;
      }
      const ownerQQ = String(svc.getOwnerQQ?.() ?? '');
      const body = await readBody();
      const decision = (svc.replyPolicy?.evaluate??comm.decide)({
        text: body.text ?? '',
        channel: body.channel === 'desktop' ? 'desktop' : 'qq',
        kind: body.kind === 'proactive' ? 'proactive' : 'reply',
        isOwner: true,
        peerId: ownerQQ,
        explicitVoice: typeof body.explicitVoice==='boolean'?body.explicitVoice:undefined,
        friendPreference: body.friendPreference === 'text' || body.friendPreference === 'voice' ? body.friendPreference : null,
        availability: body.availability && typeof body.availability === 'object' ? body.availability : undefined,
        dnd: body.dnd && typeof body.dnd === 'object' ? { active: body.dnd.active === true, reason: String(body.dnd.reason || '') } : undefined,
        now: Number(body.now) > 0 ? Number(body.now) : undefined,
        rng: Number.isFinite(Number(body.roll)) ? () => Number(body.roll) : undefined,
      });
      sendJson({ ok: true, decision });
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/communication/dispatch',
    auth: 'owner',
    handler: async ({ sendJson,readBody }) => {
      const svc=getSvc(),body=await readBody();
      if (body?.dryRun!==true || body.real===true) return sendJson({ok:false,code:'PREVIEW_ONLY'},403);
      if (typeof body.text!=='string'||!body.text.trim()||body.text.length>500)
        return sendJson({ok:false,code:'INVALID_SPEECH'},400);
      const decision=svc.replyPolicy.evaluate({text:body.text,channel:body.channel==='desktop'?'desktop':'qq',
        kind:body.kind==='proactive'?'proactive':'reply',isOwner:true,explicitVoice:body.explicitVoice===true});
      sendJson({ok:true,dryRun:true,decision,delivery:{delivered:false,status:'preview'}});
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/communication/interrupt',
    auth: 'owner',
    handler: async ({ sendJson }) => {
      const comm = getSvc().communication;
      if (!comm || typeof comm.interrupt !== 'function') {
        sendJson({ ok: false, code: 'COMMUNICATION_UNAVAILABLE', error: '交流方式决策服务未就绪' }, 503);
        return;
      }
      sendJson(comm.interrupt());
    },
  });

  // ── 主人命令（/tts、/gsv）──────────────────────────────────────────────
  ctx.registerOwnerCommand({
    name: 'voice:tts',
    timeoutMs:(ctx.config.startTimeoutMs??180000)+10000,
    match: (text, cmdCtx) => {
      if (!isOwnerPrivateContext(cmdCtx)) return false;
      const parsed = parseOwnerCommand(text);
      return Boolean(parsed && TTS_COMMANDS.has(parsed.cmd));
    },
    handler: async (cmdCtx) => {
      if (!isOwnerPrivateContext(cmdCtx)) return { handled: false };
      const parsed = parseOwnerCommand(cmdCtx.text);
      if (!parsed || !TTS_COMMANDS.has(parsed.cmd)) return { handled: false };
      const svc = getSvc();
      const action = String(parsed.args[0] || 'status').toLowerCase();
      if (parsed.cmd==='tts' && ['say','朗读'].includes(action)) {
        const result=await svc.speak?.(parsed.args.slice(1).join(' '),cmdCtx.signal);
        if (!result?.ok) {
          await sendOwnerReply(cmdCtx,svc,result?.code==='INVALID_SPEECH'?
            '请输入不超过 120 字且不含敏感信息的内容。':'语音合成或投递服务未就绪。');
        }
        return {handled:true,action,ok:!!result?.ok};
      }
      if (svc.managePack && ['list','install','activate','remove','on','off','status'].includes(action)) {
        const verb=({on:'start',off:'stop'})[action]??action;
        try {
          const result=await svc.managePack(verb,{id:parsed.args[1]},cmdCtx.signal);
          await sendOwnerReply(cmdCtx,svc,result.packs.map(p=>p.id+' '+p.name+' '+(p.running?'已启用':p.active?'已选中':p.installed?'已安装':'可安装')+
            ' '+p.chars+'/'+p.limit).join('\n'));
        } catch {await sendOwnerReply(cmdCtx,svc,'声线操作未完成，请检查声线编号、运行状态和配置。');}
        return {handled:true};
      }
      if (gsvController.available===false) {
        const text='语音合成控制服务未接入。';
        await sendOwnerReply(cmdCtx,svc,text);
        return {handled:true,ok:false,action,text};
      }

      if (action === 'status' || action === '状态') {
        const st = await gsvController.status();
        const mem = st.rssMb ? `，占内存约 ${(st.rssMb / 1024).toFixed(1)} GB` : '';
        let reply;
        if (st.active === 'active' && st.portOpen) {
          reply = `语音引擎：运行中${mem}。空闲 ${st.idleMinutes} 分钟会自动关闭；/tts off 立刻关闭。`;
        } else if (st.active === 'active' || st.active === 'activating') {
          reply = '语音引擎：正在启动，模型还在加载，稍等。';
        } else if (st.active!=='inactive') {
          reply='语音引擎状态暂时无法确认。';
        } else {
          reply = `语音引擎：已关闭。需要语音时发 /tts on。${st.lastAutoStopAt ? `上次因空闲自动关闭：${new Date(st.lastAutoStopAt).toISOString().slice(0, 16).replace('T', ' ')} UTC。` : ''}`;
        }
        await sendOwnerReply(cmdCtx, svc, reply);
        return { handled: true, action: 'status', text: reply };
      }

      if (action === 'on' || action === '开') {
        await sendOwnerReply(cmdCtx, svc, '正在启动语音引擎，就绪后我会告诉你。');
        recordAudit(cmdCtx, 'tts.on', {});
        const result=await gsvController.start({signal:cmdCtx.signal});
        await sendOwnerReply(cmdCtx,svc,result.ok?'语音合成已就绪。':'语音合成启动失败。');
        return {handled:true,action:'on',ok:!!result.ok};
      }

      if (action === 'off' || action === '关') {
        const r = await gsvController.stop();
        recordAudit(cmdCtx, 'tts.off', {});
        const reply = r?.ok
          ? (r.already ? '语音引擎本来就是关着的。' : '已关闭语音引擎。需要语音时发 /tts on。')
          : `关闭失败：${cleanText(r?.error || r?.code, 120)}`;
        await sendOwnerReply(cmdCtx, svc, reply);
        return { handled: true, action: 'off', text: reply };
      }

      const usage = '用法：/tts on | /tts off | /tts status';
      await sendOwnerReply(cmdCtx, svc, usage);
      return { handled: true, action: 'usage', text: usage };
    },
  });

  ctx.registerHelpSection({
    title: '语音与 TTS',
    lines:['/tts on|off|status',...(getSvc().managePack?['/tts list|install|activate|remove <id>']:[]),...(getSvc().canSpeak?['/tts say <内容>']:[])],
  });

  ctx.registerStatusHook('voice', () => ({
    enabled: true,
    active,
    idleWatch: !!cancelIdleTimer,
    calls:calls?.status()??null,
    controlAvailable:gsvController.available!==false,
    voiceDelivery:!!getSvc().canSpeak,audioCalls:!!(ctx.config.audioCalls&&getSvc().synthesize),
    packManagement:!!getSvc().packManagement,
    idleMinutes: ctx.config.idleMinutes ?? 20,
  }));

  return {
    stateFile:ctx.state.resolvePath(ctx.config.stateFileName||'gsv-control.json'),
    gsvController,
    audioCalls:ctx.config.audioCalls?{signal:ctx.signal,timeoutMs:ctx.config.callTimeoutMs}:undefined,
    render:getSvc().synthesize?async(text,signal)=>{
      const live=AbortSignal.any([ctx.signal,signal]);
      live.throwIfAborted();
      const data=await getSvc().synthesize({text,signal:live});
      live.throwIfAborted();
      return data;
    }:undefined,
    isActive: () => active,
    start,
    stop,
    tick,
  };
}

export default createPlugin;

import { createCommunicationService } from './communication-service.js';
export function createService(ports,ctx) {
  if (!ports.synthesize && ctx.config.synthesis) {
    ports={...ports,synthesize:speechProvider(ctx.config.synthesis)};
  }
  ports=attachPacks(ctx,ports);
  const communication=ports.communication ?? createCommunicationService({
    stateDir:ctx.state.dir,config:readRules(ctx,typeof ports.synthesize==='function'),log:ctx.log,
  });
  ctx.onDispose(()=>communication.interrupt?.());
  return {...ports,communication,packManagement:!!ports.consoleHandlers?.packsDispatch,
    ...localControls(ports,ctx,communication)};
}
