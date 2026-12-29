import {registerAuthor,sharePublic} from './author.mjs';
/**
 * B站联动（bili）独立插件入口。
 *
 * 接管内容（全部经插件宿主受控生命周期与路由接线，关闭或移除插件时自动清零）：
 *   1. B站记忆定时刷新（biliMemory.refresh，使用宿主托管定时器并自动隔离异常）；
 *   2. B站动态同步调度（createBiliDynamicsSync）；
 *   3. B站每日视频分享调度（createBiliShareScheduler）；
 *   4. 控制台只读/手动触发路由（/api/bili/*，auth: 'console'）；
 *   5. statusHook（'bili'）。
 */
import { createBiliDynamicsSync } from './bili-dynamics.js';
import { createBiliShareScheduler } from './bili-share-scheduler.js';
import { normalizeCardMode } from './bili-card.js';

const canRead=config=>config.network===true || Boolean(config.creator?.readPublic && config.creator.gateway);
function resolveService(rawService) {
  if (typeof rawService === 'function') return rawService() || {};
  return rawService && typeof rawService === 'object' ? rawService : {};
}

function normalizeGroupList(list) {
  return (Array.isArray(list) ? list : [])
    .map((v) => String(v).trim())
    .filter((v) => /^\d+$/.test(v));
}

function normalizeTimes(list) {
  return (Array.isArray(list) ? list : [])
    .map((t) => {
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(t ?? '').trim());
      if (!m) return '';
      return `${String(Math.min(23, Number(m[1]))).padStart(2, '0')}:${String(Math.min(59, Number(m[2]))).padStart(2, '0')}`;
    })
    .filter(Boolean);
}

export function createBiliController({
  config = {},
  log = () => {},
  setIntervalFn = (fn, ms) => {
    const t = setInterval(fn, ms);
    t.unref?.();
    return () => clearInterval(t);
  },
  getService = () => ({}),
  createDynamicsSync = createBiliDynamicsSync,
  createShareScheduler = createBiliShareScheduler,
} = {}) {
  const memoryCfg = config.memory ?? { enabled: true, refreshIntervalMs: 10 * 60 * 1000 };
  const dynamicsCfg = config.dynamics ?? { enabled: true, pollIntervalMs: 3 * 60 * 1000, groups: [] };
  const rawShareCfg = config.share ?? {};
  const shareTimes = normalizeTimes(rawShareCfg.times);
  const shareCardMode = normalizeCardMode(rawShareCfg);
  const shareCfg = {
    enabled: rawShareCfg.enabled !== false && shareTimes.length > 0,
    times: shareTimes,
    groups: normalizeGroupList(rawShareCfg.groups),
    gapMs: Number.isFinite(rawShareCfg.gapMs) ? rawShareCfg.gapMs : 4000,
    cardMode: shareCardMode,
    card: shareCardMode !== 'off',
  };

  let active = false;
  let cancelMemoryTimer = null;
  let biliDynamics = null;
  let biliShare = null;

  async function start() {
    if (active) return;
    const svc = getService();
    const allowGroups = normalizeGroupList(svc.getAllowGroups?.() ?? []);
    const dynamicsGroups=normalizeGroupList(dynamicsCfg.groups).filter(id=>allowGroups.includes(id));
    const shareGroups=normalizeGroupList(shareCfg.groups).filter(id=>allowGroups.includes(id));

    active = true;

    if (canRead(config) && memoryCfg.enabled && svc.biliMemory && !svc.isBgWatchDisabled?.()) {
      try {
        void Promise.resolve(svc.biliMemory.refresh?.({ force: true })).catch((err) => {
          log(`[B站记忆] 首次刷新异常（已隔离）：${err?.message ?? err}`);
        });
        cancelMemoryTimer = setIntervalFn(() => {
          return svc.biliMemory.refresh?.();
        }, memoryCfg.refreshIntervalMs);
      } catch (err) {
        log(`[B站记忆] 启动失败（已隔离）：${err?.message ?? err}`);
      }
    }

    if (canRead(config) && dynamicsCfg.enabled && dynamicsGroups.length && !svc.isBgWatchDisabled?.()) {
      try {
        biliDynamics = createDynamicsSync({
          stateDir: svc.platformStateDir,source:svc.source,
          log,
          sendToQQ: svc.sendToQQ,
          groups: dynamicsGroups,
          isReady: () => Boolean(svc.isDynamicsReady?.()),
          intervalMs: dynamicsCfg.pollIntervalMs,
          selfName: svc.biliMemory?.selfName?.() ?? '',
        });
        biliDynamics.start?.();
        await svc.setBiliDynamics?.(biliDynamics);
      } catch (err) {
        try { biliDynamics?.stop?.(); } catch { log('BILI_CLEANUP_FAILED'); }
        biliDynamics = null;
        await svc.setBiliDynamics?.(null);
        log(`[B站动态] 启动失败（已隔离）：${err?.message ?? err}`);
      }
    } else if (dynamicsCfg.enabled) {
      log('[B站动态] 没有白名单群，未启动');
    }

    if (canRead(config) && shareCfg.enabled && shareGroups.length && !svc.isBgWatchDisabled?.() && svc.deliverPrompt) {
      try {
        biliShare = createShareScheduler({
          stateDir: svc.platformStateDir,source:svc.source,
          log,
          deliverPrompt: svc.deliverPrompt,
          groups: shareGroups,
          memory: svc.biliMemory,
          isReady: () => Boolean(svc.isShareReady?.()),
          times: shareCfg.times,
          gapMs: shareCfg.gapMs,
          getMode: () => svc.getMode?.(),
          sendCard: svc.sendBiliCard,
          isEnabled: () => active && svc.isUnifiedBiliEnabled?.() !== false,
        });
        biliShare.start?.();
        await svc.setBiliShare?.(biliShare);
      } catch (err) {
        try { biliShare?.stop?.(); } catch { log('BILI_CLEANUP_FAILED'); }
        biliShare = null;
        await svc.setBiliShare?.(null);
        log(`[B站分享] 启动失败（已隔离）：${err?.message ?? err}`);
      }
    } else if (shareCfg.enabled) {
      log('[B站分享] 没有白名单群，未启动');
    }
  }

  async function stop() {
    active = false;
    if (cancelMemoryTimer) {
      try { cancelMemoryTimer(); } catch {}
      cancelMemoryTimer = null;
    }
    if (biliDynamics) {
      try { biliDynamics.stop?.(); } catch (err) { log(`[B站动态] 停止异常（已隔离）：${err?.message ?? err}`); }
      biliDynamics = null;
    }
    if (biliShare) {
      try { biliShare.stop?.(); } catch (err) { log(`[B站分享] 停止异常（已隔离）：${err?.message ?? err}`); }
      biliShare = null;
    }
    const svc = getService();
    await svc.setBiliDynamics?.(null);
    await svc.setBiliShare?.(null);
  }

  function status() {
    const svc = getService();
    return {
      enabled: active,
      network:config.network===true,canRefresh:canRead(config)&&memoryCfg.enabled,
      memory: svc.biliMemory?.status?.() ?? { enabled: false },
      dynamics: biliDynamics?.status?.() ?? { enabled: false },
      share: biliShare?.status?.() ?? { enabled: false },
      groups: {
        allow: svc.getAllowGroups?.() ?? [],
        dynamics: dynamicsCfg.groups ?? [],
        share: shareCfg.groups ?? [],
      },
    };
  }

  return {
    start,
    stop,
    status,
    isActive: () => active,
    getShareConfig: () => ({ ...shareCfg }),
    getDynamics: () => biliDynamics,
    getShare: () => biliShare,
  };
}

export function createPlugin(ctx, testDeps = {}) {
  registerAuthor(ctx);
  const getService = () => resolveService(testDeps.service ?? ctx.service);
  const controller = createBiliController({
    config: ctx.config,
    log: ctx.log,
    setIntervalFn: (fn, ms) => ctx.setInterval(fn, ms),
    getService,
    ...(testDeps.createDynamicsSync ? { createDynamicsSync: testDeps.createDynamicsSync } : {}),
    ...(testDeps.createShareScheduler ? { createShareScheduler: testDeps.createShareScheduler } : {}),
  });

  ctx.registerRoute({
    method: 'GET',
    path: '/api/bili/status',
    auth: 'console',
    handler: async ({ sendJson }) => {
      sendJson(controller.status());
    },
  });

  ctx.registerRoute({
    method: 'GET',
    path: '/api/bili/prompt-preview',
    auth: 'console',
    handler: async ({ url, sendJson }) => {
      const svc = getService();
      const text = String(url.searchParams.get('text') ?? '').slice(0, 500);
      const roleHint = svc.currentRoleHint?.() ?? '';
      sendJson({
        ok: true,
        text,
        briefChars: (svc.biliMemory?.briefBlock?.() ?? '').length,
        recall: svc.biliMemory?.recallBlock?.(text) ?? '',
        roleHint,
      });
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/bili/memory/refresh',
    auth: 'console',
    handler: async ({ sendJson,signal }) => {
      if (!canRead(ctx.config)||ctx.config.memory?.enabled===false)
        return sendJson({ok:false,code:'BILI_READ_DISABLED'},403);
      const svc = getService();
      const stats = await svc.biliMemory?.refresh?.({ force:true,signal });
      sendJson({ ok: stats?.ok !== false, stats });
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/bili/share-now',
    auth: 'console',
    handler: async ({ sendJson,signal }) => {
      const share = controller.getShare();
      if (!share) {
        sendJson({ ok: false, error: '分享调度未启用（检查 bili.share / 白名单群）' }, 400);
        return;
      }
      const result = await share.fireNow({signal});
      sendJson({ ok: result?.ok !== false, result });
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/bili/dynamics/poll',
    auth: 'console',
    handler: async ({ sendJson,signal }) => {
      const dynamics = controller.getDynamics();
      if (!dynamics) {
        sendJson({ ok: false, error: '动态同步未启用（检查 bili.dynamics / 白名单群）' }, 400);
        return;
      }
      const result = await dynamics.pollOnce({signal});
      sendJson({ ok: result?.ok !== false, result });
    },
  });

  ctx.registerStatusHook('bili', () => controller.status());

  return controller;
}

export default createPlugin;

import { createBiliMemory } from './bili-memory.js';
import { dataPath, STATE_DIR } from '../../paths.mjs';
export function createService(ports,ctx) {
  const creator=ctx.config.creator;
  const source={signal:ctx.signal,mid:creator?.mid,gateway:creator?.readPublic?creator.gateway:undefined};
  const stateDir=source.mid?dataPath('state','bili','account-'+source.mid):STATE_DIR;
  const biliMemory=ports.biliMemory ?? createBiliMemory({stateDir,source,home:dataPath(),log:ctx.log});
  ports.publishBrief(()=>biliMemory.briefBlock());
  const deliverPrompt=ports.deliverPrompt??sharePublic(ports,ctx);
  return {...ports,source,biliMemory,deliverPrompt,platformStateDir:source.mid?stateDir:dataPath('bili'),
    isDynamicsReady:()=>!ports.isBgWatchDisabled() && !ctx.isBusy(),
    isShareReady:()=>!ports.isBgWatchDisabled() && !ctx.isBusy() && !!deliverPrompt};
}
