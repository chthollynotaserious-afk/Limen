import {createReader,registerReading} from '../../io/reader.mjs';
import { dataPath } from '../../paths.mjs';
/**
 * 网页自主见闻（web-explore）标准 Bridge 插件入口。
 *
 * 接管原 src/bridge/app/life-schedulers.mjs 中的 webExploreScheduler 调度接线：
 *   - 仅在配置显式启用（plugins['web-explore'].enabled === true 或 legacy webExplore.enabled === true）时实例化；
 *   - 复用宿主受限注入的 模型会话能力、共享探索时间账本、isBusy/isAsleep/isPeak 与 LifeSim 观察回调；
 *   - 关闭或移除插件时零定时器、零路由、零副作用；全生命周期异常由宿主与本控制器隔离。
 */
import { createWebExploreScheduler,validateExploreNote } from './web-explore-scheduler.js';

const DEFAULT_NOTES_DIR = dataPath('workspace/notes/research');

function resolveService(rawService) {
  if (typeof rawService === 'function') return rawService() || {};
  return rawService && typeof rawService === 'object' ? rawService : {};
}

export function createWebExplorePluginController({
  config = {},
  log = () => {},
  getService = () => ({}),
  createScheduler = createWebExploreScheduler,
} = {}) {
  let active = false;
  let scheduler = null;

  async function start() {
    if (active) return;
    const svc = getService();
    const owner = String(svc.getOwnerQQ?.() ?? '').trim();
    if (!owner) {
      log('[web-explore] 未配置 ownerQQ，未启动网页自主见闻调度');
      return;
    }

    const explorationBudget = svc.getExplorationBudget?.() ?? null;
    scheduler = createScheduler({
      stateDir: svc.stateDir,
      budgetDir: svc.budgetDir,
      configPath: svc.configPath,
      settings:config,
      notesDir: config.notesDir || svc.notesDir || DEFAULT_NOTES_DIR,
      isAsleepFn: () => (svc.isAsleepFn ? svc.isAsleepFn() : false),
      budget: explorationBudget,
      isPeakAtFn: (ms) => (svc.isPeakAtFn ? Boolean(svc.isPeakAtFn(ms)) : false),
      isBusy: () => (svc.isBusy ? Boolean(svc.isBusy()) : false),
      cancelRun: async () => {
        if (typeof svc.cancelRun === 'function') await svc.cancelRun();
      },
      onNoteSaved: (noteMeta) => {
        svc.onNoteSaved?.(noteMeta);
      },
      logger: { log, error: log },
      runSessionTurn: async (turnArgs) => {
        if (typeof svc.runSessionTurn !== 'function') {
          return { ok: false, error: 'WEB_EXPLORE_RUN_SESSION_UNAVAILABLE' };
        }
        return svc.runSessionTurn({
          ...turnArgs,
          reasoningEffort: turnArgs?.reasoningEffort ?? config.reasoningEffort ?? 'low',
        });
      },
    });
    if (!svc.isBgWatchDisabled?.() && svc.runSessionTurn) scheduler.start?.();
    active = true;
    await svc.setWebExploreScheduler?.(scheduler);
  }

  async function stop() {
    active = false;
    if (scheduler) {
      try { scheduler.stop?.(); } catch (err) { log(`[web-explore] 停止异常（已隔离）：${err?.message ?? err}`); }
      scheduler = null;
    }
    const svc = getService();
    await svc.setWebExploreScheduler?.(null);
  }

  async function tick() {
    if (getService().isBgWatchDisabled?.() || !getService().runSessionTurn || !active || !scheduler || typeof scheduler.tick !== 'function') {
      return { outcome: 'idle' };
    }
    return scheduler.tick();
  }

  function status() {
    if (!scheduler || typeof scheduler.status !== 'function') {
      return { enabled: false, active, activeTimer: false };
    }
    return {
      enabled: true,
      active,
      ...scheduler.status(),
      runnerAvailable:typeof getService().runSessionTurn==='function',
    };
  }

  return {
    start,
    stop,
    tick,
    status,
    isActive: () => active,
    getScheduler: () => scheduler,
  };
}

export function createPlugin(ctx, testDeps = {}) {
  registerReading(ctx,'web');
  const getService = () => resolveService(testDeps.service ?? ctx.service);
  const controller = createWebExplorePluginController({
    config: ctx.config,
    log: ctx.log,
    getService,
    ...(testDeps.createScheduler ? { createScheduler: testDeps.createScheduler } : {}),
  });

  ctx.registerRoute({
    method: 'GET',
    path: '/api/web-explore/status',
    auth: 'console',
    handler: async ({ sendJson }) => {
      sendJson({ ok: true, ...controller.status() });
    },
  });

  ctx.registerStatusHook('webExplore', () => controller.status());

  return Object.assign(controller,{reader:ctx.service?.reader});
}

export default createPlugin;

export function createService(ports,ctx) {return createReader(ctx,ports,{validateNote:validateExploreNote});}
