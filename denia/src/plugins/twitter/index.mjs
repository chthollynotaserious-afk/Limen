import {accountReader} from './client.mjs';
import {createReader,registerReading} from '../../io/reader.mjs';
/**
 * Twitter 主动阅览（twitter）标准 Bridge 插件入口。
 *
 * 接管原 src/bridge/app/life-schedulers.mjs 中的 twitterScheduler 调度接线：
 *   - 仅在配置显式启用（plugins.twitter.enabled === true 或 legacy twitter.enabled === true）时实例化；
 *   - 复用宿主受限注入的 模型会话能力、共享探索时间账本与 twitterClient/twitterMemory；
 *   - 关闭或移除插件时零定时器、零路由、零副作用；全生命周期异常由宿主与本控制器隔离。
 */
import { createTwitterScheduler } from './twitter-scheduler.js';

function resolveService(rawService) {
  if (typeof rawService === 'function') return rawService() || {};
  return rawService && typeof rawService === 'object' ? rawService : {};
}

export function createTwitterPluginController({
  config = {},
  log = () => {},
  getService = () => ({}),
  createScheduler = createTwitterScheduler,
} = {}) {
  let active = false;
  let scheduler = null;

  async function start() {
    if (active) return;
    const svc = getService();
    const owner = String(svc.getOwnerQQ?.() ?? '').trim();
    if (!owner) {
      log('[twitter] 未配置 ownerQQ，未启动主动阅览调度');
      return;
    }

    const explorationBudget = svc.getExplorationBudget?.() ?? null;
    scheduler = createScheduler({
      stateDir: svc.stateDir,
      budgetDir: svc.budgetDir,
      configPath: svc.configPath,
      settings:config,
      explorationBudget,
      isAsleepFn: () => (svc.isAsleepFn ? svc.isAsleepFn() : false),
      client: svc.twitterClient,
      memory: svc.twitterMemory,
      logger: { log, error: log },
      runSessionTurn: async (turnArgs) => {
        if (typeof svc.runSessionTurn !== 'function') {
          return { ok: false, error: 'TWITTER_RUN_SESSION_UNAVAILABLE' };
        }
        return svc.runSessionTurn({
          ...turnArgs,
          reasoningEffort: turnArgs?.reasoningEffort ?? config.reasoningEffort ?? 'low',
        });
      },
    });
    if (!svc.isBgWatchDisabled?.() && svc.runSessionTurn) scheduler.start?.();
    active = true;
    await svc.setTwitterScheduler?.(scheduler);
  }

  async function stop() {
    active = false;
    if (scheduler) {
      try { scheduler.stop?.(); } catch (err) { log(`[twitter] 停止异常（已隔离）：${err?.message ?? err}`); }
      scheduler = null;
    }
    const svc = getService();
    await svc.setTwitterScheduler?.(null);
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
  registerReading(ctx,'twitter');
  const getService = () => resolveService(testDeps.service ?? ctx.service);
  const controller = createTwitterPluginController({
    config: ctx.config,
    log: ctx.log,
    getService,
    ...(testDeps.createScheduler ? { createScheduler: testDeps.createScheduler } : {}),
  });

  ctx.registerRoute({
    method: 'GET',
    path: '/api/twitter/status',
    auth: 'console',
    handler: async ({ sendJson }) => {
      sendJson({ ok: true, ...controller.status() });
    },
  });

  ctx.registerStatusHook('twitter', () => controller.status());

  return Object.assign(controller,{reader:ctx.service?.reader});
}

export default createPlugin;

import { createTwitterMemory } from './twitter-memory.js';
export function createService(ports,ctx) {
  const twitterMemory=ports.twitterMemory ?? createTwitterMemory({stateDir:ports.stateDir,log:ctx.log});
  ports.publishBrief(()=>twitterMemory.briefBlock());
  return createReader(ctx,{...ports,twitterMemory},{twitter:accountReader(ctx,twitterMemory)});
}
