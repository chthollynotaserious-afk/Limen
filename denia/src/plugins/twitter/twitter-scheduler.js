import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_INTERVAL_MS = 3 * 60 * 60 * 1000; // 3 hours
import {DEFAULT_QUIET_START, DEFAULT_QUIET_END, DEFAULT_SHARED_BUDGET_CNY,
  todayDateStr, readJsonSafe, isInQuietHours, checkSharedDailyBudget} from '../../exploration-window.mjs';
const DEFAULT_MAX_RUNS_PER_DAY = 4;
const ROTATE_TURNS = 2;
const ROTATE_TOKENS = 25000;

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * 推特主动阅览调度器：
 * - 定期使用独立 模型会话（twitter-browse-*）主动刷推、发现优质博主并可自主关注；
 * - 与 B 站共用每日 2 元（默认）额度，超额即停；
 * - 严格禁止在主动阅览会话中调用 twitter_send_media 向群或私聊发图/发视频。
 */
export function createTwitterScheduler(options = {}) {
  const {
    stateDir,
    budgetDir,
    configPath,
    client,
    memory,
    runSessionTurn,
    // 可选：自主见闻的每日时间账本（网页/推特合计 4 小时）。不传则保持旧行为。
    explorationBudget = null,
    logger = console,
    nowFn = () => new Date(),
    // 她在 LifeSim 里睡觉时跳过本轮；不传则不拦（测试与旧行为）。
    isAsleepFn = async () => false,
  } = options;

  const schedulerStateFile = stateDir ? path.join(stateDir, 'twitter-scheduler-state.json') : null;
  let timer = null;
  let running = false;

  function loadProactiveConfig() {
    const resolvedConfigPath = configPath || (stateDir ? path.join(stateDir, 'twitter.config.json') : null);
    const cfg = readJsonSafe(resolvedConfigPath) || {};
    const p = {...cfg.proactive,...options.settings};
    return {
      enabled: p.enabled !== false,
      intervalMs: Math.max(60_000, Number(p.intervalMs) || DEFAULT_INTERVAL_MS),
      quietStart: String(p.quietStart || DEFAULT_QUIET_START),
      quietEnd: String(p.quietEnd || DEFAULT_QUIET_END),
      sharedDailyBudgetCNY: Number(p.sharedDailyBudgetCNY) > 0 ? Number(p.sharedDailyBudgetCNY) : DEFAULT_SHARED_BUDGET_CNY,
      maxRunsPerDay: Math.max(1, Number(p.maxRunsPerDay) || DEFAULT_MAX_RUNS_PER_DAY),
      reasoningEffort: String(p.reasoningEffort || 'low'),
      watchlist: Array.isArray(cfg.watchlist) ? cfg.watchlist : [],
    };
  }

  function loadState() {
    const today = todayDateStr(nowFn());
    const raw = readJsonSafe(schedulerStateFile) || {};
    if (raw.date !== today) {
      return {
        date: today,
        runsToday: 0,
        sessionSeq: Number(raw.sessionSeq) || 1,
        sessionTurns: 0,
        sessionTokens: 0,
        lastRunAt: raw.lastRunAt || null,
        lastResult: raw.lastResult || null,
      };
    }
    return {
      date: today,
      runsToday: Number(raw.runsToday) || 0,
      sessionSeq: Number(raw.sessionSeq) || 1,
      sessionTurns: Number(raw.sessionTurns) || 0,
      sessionTokens: Number(raw.sessionTokens) || 0,
      lastRunAt: raw.lastRunAt || null,
      lastResult: raw.lastResult || null,
    };
  }

  function saveState(st) {
    if (!schedulerStateFile) return;
    writeJsonAtomic(schedulerStateFile, st);
  }

  function buildBrowsePrompt(watchlist = []) {
    const wlText = watchlist.length > 0 ? watchlist.slice(0, 12).map((u) => `@${u}`).join('、') : '你关注的博主';
    return [
      '现在是你的【推特主动阅览时间】（独立后台浏览，不是在和群友或主人对话）。',
      `1. 先调用 mcp__twitter-safe__twitter_get_latest_feed 查看最新动态；也可以挑选关注列表里的 1～2 位博主（例如 ${wlText}）用 twitter_get_user_tweets 看看近况，或者用 twitter_search 搜一两个符合当前配置的公开话题。`,
      '2. 严格遵守内容安全边界：绝对不看、不搜硬核色情、血腥暴力以及简中推特键政/引战/网暴内容；遇到被安全过滤拦截的内容直接略过。',
      '3. 如果发现非常对胃口的优质账号，可以先看几条动态确认画风干净，再用 mcp__twitter-safe__twitter_follow 自主关注并写明理由；不要乱关注无关账号。',
      '4. 【严禁事项】后台主动阅览期间绝对不要调用 twitter_send_media 向任何 QQ 群或私聊发送图片/视频（只有在群友或主人明确要求发图/发视频时才允许调用）。',
      '5. 最后用 3～5 句话简洁总结你这次刷到的有趣见闻与新关注的账号（如有），供写入本地记忆。',
    ].join('\n');
  }

  async function tick({ force = false } = {}) {
    if (running) {
      return { ok: false, skipped: true, reason: 'ALREADY_RUNNING' };
    }
    const cfg = loadProactiveConfig();
    if (!force && !cfg.enabled) {
      return { ok: false, skipped: true, reason: 'DISABLED' };
    }

    const now = nowFn();
    if (!force && isInQuietHours(now, cfg.quietStart, cfg.quietEnd)) {
      return { ok: false, skipped: true, reason: 'QUIET_HOURS' };
    }
    if (!force && await isAsleepFn()) {
      return { ok: false, skipped: true, reason: 'ASLEEP' };
    }

    const st = loadState();
    if (!force && st.runsToday >= cfg.maxRunsPerDay) {
      return { ok: false, skipped: true, reason: 'MAX_RUNS_PER_DAY', runsToday: st.runsToday };
    }

    const budget = checkSharedDailyBudget({
      budgetDir,
      sharedDailyBudgetCNY: cfg.sharedDailyBudgetCNY,
      now,
    });
    if (!budget.ok) {
      return { ok: false, skipped: true, reason: 'SHARED_BUDGET_EXHAUSTED', budget };
    }
    if (!force && explorationBudget) {
      const time = explorationBudget.check();
      if (!time.ok) return { ok: false, skipped: true, reason: 'TIME_BUDGET_EXHAUSTED', time };
    }

    const clientStatus = client?.getStatus?.();
    if (clientStatus && !clientStatus.hasAuthCookie && (!clientStatus.followingCount || clientStatus.followingCount === 0)) {
      return { ok: false, skipped: true, reason: 'NO_COOKIE_OR_FOLLOWING' };
    }

    if (typeof runSessionTurn !== 'function') {
      return { ok: false, skipped: true, reason: 'NO_RUNNER' };
    }

    running = true;
    try {
      if (st.sessionTurns >= ROTATE_TURNS || st.sessionTokens >= ROTATE_TOKENS) {
        st.sessionSeq += 1;
        st.sessionTurns = 0;
        st.sessionTokens = 0;
      }
      const sessionId = `twitter-browse-${st.sessionSeq}`;
      const prompt = buildBrowsePrompt(cfg.watchlist);
      const startedMs = nowFn().getTime();
      let res;
      try {
        res = await runSessionTurn({
          sessionId,
          prompt,
          reasoningEffort: cfg.reasoningEffort,
        });
      } finally {
        // 超时或报错也要记时间，否则时间账本会漏记
        try { explorationBudget?.record({ source: 'twitter', startMs: startedMs, endMs: nowFn().getTime() }); } catch {}
      }

      const tokensUsed = Number(res?.tokens ?? res?.usage?.totalTokens ?? 0) || 0;
      st.runsToday += 1;
      st.sessionTurns += 1;
      st.sessionTokens += tokensUsed;
      st.lastRunAt = now.toISOString();
      st.lastResult = res?.ok === false ? `ERR: ${res?.error || 'unknown'}` : 'OK';
      saveState(st);

      try {
        memory?.refresh?.();
      } catch {}

      return {
        ok: res?.ok !== false,
        sessionId,
        runsToday: st.runsToday,
        budget,
        summary: res?.text || res?.reply || '',
      };
    } catch (error) {
      logger.error?.('[twitter-scheduler] tick failed:', error?.message ?? error);
      return { ok: false, error: error?.message ?? String(error) };
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    const cfg = loadProactiveConfig();
    if (!cfg.enabled) {
      logger.log?.('[twitter-scheduler] disabled by config');
      return;
    }
    timer = setInterval(() => {
      tick().catch((err) => logger.error?.('[twitter-scheduler] interval error:', err));
    }, cfg.intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    logger.log?.(`[twitter-scheduler] started (interval=${Math.round(cfg.intervalMs / 60000)}m, sharedBudget=¥${cfg.sharedDailyBudgetCNY}/day, quiet=${cfg.quietStart}-${cfg.quietEnd})`);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function status() {
    const cfg = loadProactiveConfig();
    const st = loadState();
    const budget = checkSharedDailyBudget({
      budgetDir,
      sharedDailyBudgetCNY: cfg.sharedDailyBudgetCNY,
      now: nowFn(),
    });
    return {
      running,
      activeTimer: Boolean(timer),
      config: cfg,
      state: st,
      budget,
    };
  }

  return { start, stop, tick, status };
}
