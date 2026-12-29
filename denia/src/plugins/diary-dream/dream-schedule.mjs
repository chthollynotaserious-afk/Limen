/**
 * Dream 动态调度与夜间陪睡触发器（src/dream-schedule.mjs）
 *
 * 设计要点：
 *   1. 配置可由 Denia 自主调整：state/dream-schedule.json（customTime / fallbackTime / coSleepProbability 等）；
 *   2. 默认触发策略「co-sleep-with-fallback」：
 *        - 主人在夜间时段（默认 22:00–07:00，晚上优先）说晚安/要睡了，
 *          按概率（默认 0.75）在短暂沉降延迟（15~35 分钟）后触发今晚 Dream；
 *        - 白天补觉/午睡不触发 Dream；
 *        - 若未触发陪睡（概率未中或主人没说晚安），夜间兜底时间（customTime || fallbackTime，默认 04:30）仍保证每日运行一次；
 *   3. 同一夜周期（nightCycleDate）严格幂等只跑一次；主人正在活跃对话时自动避让顺延；
 *   4. 晨间简报限制每日最多 3 条（morningBriefMaxItems=3），在早间时段或主人清晨醒来开口时推送一次。
 */

import fs from 'node:fs';
import path from 'node:path';
import { localDateKey } from '../../diary-store.js';
import { nightCycleDate } from './dream-sampler.mjs';

export const DREAM_SCHEDULE_FILENAME = 'dream-schedule.json';
export const DREAM_STATE_FILENAME = 'dream-state.json';

export const DEFAULT_DREAM_SCHEDULE = Object.freeze({
  version: 1,
  enabled: true,
  mode: 'co-sleep-with-fallback', // 'co-sleep-with-fallback' | 'custom-fixed'
  customTime: null,               // null 或 'HH:MM'
  fallbackTime: '04:30',
  nightWindowStart: '22:00',
  nightWindowEnd: '07:00',
  coSleepProbability: 0.75,
  coSleepDelayMinMs: 15 * 60_000,
  coSleepDelayMaxMs: 35 * 60_000,
  busyWindowMs: 10 * 60_000,
  retryDelayMs: 15 * 60_000,
  maxAttempts: 3,
  morningBriefTime: '08:30',
  morningBriefEarliestTime: '07:00',
  morningBriefMaxItems: 3,
  updatedBy: 'default',
  updatedAt: '',
});

const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function normalizeClockText(value, fallback = null) {
  if (value === null || value === '') return fallback;
  const m = CLOCK_RE.exec(String(value ?? '').trim());
  if (!m) return fallback;
  return `${m[1]}:${m[2]}`;
}

export function normalizeDreamSchedule(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const mode = src.mode === 'custom-fixed' ? 'custom-fixed' : 'co-sleep-with-fallback';
  const customTime = normalizeClockText(src.customTime, null);
  const fallbackTime = normalizeClockText(src.fallbackTime, DEFAULT_DREAM_SCHEDULE.fallbackTime);
  const nightWindowStart = normalizeClockText(src.nightWindowStart, DEFAULT_DREAM_SCHEDULE.nightWindowStart);
  const nightWindowEnd = normalizeClockText(src.nightWindowEnd, DEFAULT_DREAM_SCHEDULE.nightWindowEnd);
  const morningBriefTime = normalizeClockText(src.morningBriefTime, DEFAULT_DREAM_SCHEDULE.morningBriefTime);
  const morningBriefEarliestTime = normalizeClockText(src.morningBriefEarliestTime, DEFAULT_DREAM_SCHEDULE.morningBriefEarliestTime);

  const probRaw = Number(src.coSleepProbability);
  const coSleepProbability = Number.isFinite(probRaw)
    ? Math.max(0, Math.min(1, probRaw))
    : DEFAULT_DREAM_SCHEDULE.coSleepProbability;

  const minDelayRaw = Number(src.coSleepDelayMinMs);
  const coSleepDelayMinMs = Number.isFinite(minDelayRaw)
    ? Math.max(60_000, Math.min(2 * 3600_000, Math.round(minDelayRaw)))
    : DEFAULT_DREAM_SCHEDULE.coSleepDelayMinMs;

  const maxDelayRaw = Number(src.coSleepDelayMaxMs);
  const coSleepDelayMaxMs = Number.isFinite(maxDelayRaw)
    ? Math.max(coSleepDelayMinMs, Math.min(3 * 3600_000, Math.round(maxDelayRaw)))
    : Math.max(coSleepDelayMinMs, DEFAULT_DREAM_SCHEDULE.coSleepDelayMaxMs);

  const maxItemsRaw = Number(src.morningBriefMaxItems);
  const morningBriefMaxItems = Number.isFinite(maxItemsRaw)
    ? Math.max(1, Math.min(10, Math.round(maxItemsRaw)))
    : DEFAULT_DREAM_SCHEDULE.morningBriefMaxItems;

  return {
    version: 1,
    enabled: src.enabled !== false,
    mode,
    customTime,
    fallbackTime,
    nightWindowStart,
    nightWindowEnd,
    coSleepProbability,
    coSleepDelayMinMs,
    coSleepDelayMaxMs,
    busyWindowMs: Number.isFinite(Number(src.busyWindowMs))
      ? Math.max(60_000, Math.round(Number(src.busyWindowMs)))
      : DEFAULT_DREAM_SCHEDULE.busyWindowMs,
    retryDelayMs: Number.isFinite(Number(src.retryDelayMs))
      ? Math.max(60_000, Math.round(Number(src.retryDelayMs)))
      : DEFAULT_DREAM_SCHEDULE.retryDelayMs,
    maxAttempts: Number.isFinite(Number(src.maxAttempts))
      ? Math.max(1, Math.min(6, Math.round(Number(src.maxAttempts))))
      : DEFAULT_DREAM_SCHEDULE.maxAttempts,
    morningBriefTime,
    morningBriefEarliestTime,
    morningBriefMaxItems,
    updatedBy: String(src.updatedBy || 'default').slice(0, 40),
    updatedAt: String(src.updatedAt || ''),
  };
}

function readJsonSafe(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

function atomicWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function loadDreamSchedule(stateDir) {
  const file = path.join(stateDir, DREAM_SCHEDULE_FILENAME);
  const raw = readJsonSafe(file, null);
  return normalizeDreamSchedule(raw || {});
}

export function saveDreamSchedule(stateDir, patch = {}, updatedBy = 'denia') {
  const current = loadDreamSchedule(stateDir);
  const next = normalizeDreamSchedule({
    ...current,
    ...patch,
    updatedBy,
    updatedAt: new Date().toISOString(),
  });
  atomicWriteJson(path.join(stateDir, DREAM_SCHEDULE_FILENAME), next);
  return next;
}

export function emptyDreamState() {
  return {
    version: 1,
    lastCycleDate: '',
    lastRunAt: '',
    lastTrigger: '',
    lastStatus: '',
    lastError: '',
    lastReflectionPath: '',
    lastCandidatesPath: '',
    coSleepPending: null,
    coSleepRolls: {},
    completedCycles: {},
    briefSentCycles: {},
    attemptsByCycle: {},
  };
}

export function loadDreamState(stateDir) {
  const file = path.join(stateDir, DREAM_STATE_FILENAME);
  const raw = readJsonSafe(file, null);
  const empty = emptyDreamState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  return {
    ...empty,
    ...raw,
    coSleepRolls: raw.coSleepRolls && typeof raw.coSleepRolls === 'object' ? raw.coSleepRolls : {},
    completedCycles: raw.completedCycles && typeof raw.completedCycles === 'object' ? raw.completedCycles : {},
    briefSentCycles: raw.briefSentCycles && typeof raw.briefSentCycles === 'object' ? raw.briefSentCycles : {},
    attemptsByCycle: raw.attemptsByCycle && typeof raw.attemptsByCycle === 'object' ? raw.attemptsByCycle : {},
  };
}

export function saveDreamState(stateDir, state, nowMs = Date.now()) {
  const cutoff = localDateKey(new Date(nowMs - 45 * 86400_000));
  for (const mapKey of ['coSleepRolls', 'completedCycles', 'briefSentCycles', 'attemptsByCycle']) {
    const obj = state[mapKey] || {};
    for (const k of Object.keys(obj)) {
      if (k < cutoff) delete obj[k];
    }
  }
  atomicWriteJson(path.join(stateDir, DREAM_STATE_FILENAME), state);
}

function clockMinutes(clockText) {
  const m = CLOCK_RE.exec(String(clockText || ''));
  if (!m) return 0;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isWithinNightWindow(nowMs, sched) {
  const d = new Date(nowMs);
  const m = d.getHours() * 60 + d.getMinutes();
  const s = clockMinutes(sched.nightWindowStart || '22:00');
  const e = clockMinutes(sched.nightWindowEnd || '07:00');
  if (s === e) return true;
  return s < e ? (m >= s && m < e) : (m >= s || m < e);
}

export function isWithinMorningWindow(nowMs, sched) {
  const d = new Date(nowMs);
  const m = d.getHours() * 60 + d.getMinutes();
  const earliest = clockMinutes(sched.morningBriefEarliestTime || '07:00');
  return m >= earliest && m < 15 * 60;
}

const SLEEP_META_RE = /(?:dream|做梦|功能|方案|设计|昨晚|昨天|前天|几点睡|睡够|没睡|失眠|熬夜|午睡|补觉|吗|呢|\?|？)/i;
const SLEEP_ONSET_RE = /(?:^|[\s，,。！!~～])(?:晚安+|我去?睡(?:觉)?[啦了]?|我?先睡[啦了]?|准备睡[啦了]?|要睡[啦了]?|睡了睡了|去睡觉[啦了]?|睡觉去[啦了]?|好梦|good\s*night|gn)(?:[\s，,。！!~～♡♥]*$)/i;

/**
 * 识别主人明确表达「要去睡觉 / 晚安」的信号，排除讨论功能或问句等伪阳性。
 */
export function detectOwnerSleepSignal(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 80 || s.startsWith('/')) return false;
  if (SLEEP_META_RE.test(s) && !/^晚安[呀啊~～!！。. ]*$/i.test(s)) return false;
  return SLEEP_ONSET_RE.test(s);
}

function nextClockOccurrenceMs(nowMs, clockText) {
  const m = CLOCK_RE.exec(String(clockText || '04:30'));
  const hh = m ? Number(m[1]) : 4;
  const mm = m ? Number(m[2]) : 30;
  const d = new Date(nowMs);
  d.setHours(hh, mm, 0, 0);
  if (d.getTime() <= nowMs + 1000) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export function evaluateOwnerSleepMessage({
  stateDir,
  text,
  nowMs = Date.now(),
  randomFn = Math.random,
} = {}) {
  const matched = detectOwnerSleepSignal(text);
  if (!matched) return { matched: false, triggered: false, reason: 'no_sleep_signal' };

  const sched = loadDreamSchedule(stateDir);
  if (!sched.enabled) return { matched: true, triggered: false, reason: 'disabled' };
  if (sched.mode === 'custom-fixed') return { matched: true, triggered: false, reason: 'custom_fixed_mode' };

  if (!isWithinNightWindow(nowMs, sched)) {
    return { matched: true, triggered: false, reason: 'daytime_ignored' };
  }

  const cycleDate = nightCycleDate(nowMs);
  const state = loadDreamState(stateDir);
  if (state.completedCycles[cycleDate]) {
    return { matched: true, triggered: false, reason: 'already_completed_cycle', cycleDate };
  }
  if (state.coSleepPending?.cycleDate === cycleDate) {
    return {
      matched: true,
      triggered: true,
      alreadyPending: true,
      cycleDate,
      scheduledAt: state.coSleepPending.scheduledAt,
    };
  }
  if (state.coSleepRolls[cycleDate]) {
    return { matched: true, triggered: false, reason: 'already_rolled_cycle', cycleDate };
  }

  const roll = Number(randomFn());
  const hit = roll < sched.coSleepProbability;
  state.coSleepRolls[cycleDate] = { hit, roll: Number(roll.toFixed(4)), at: new Date(nowMs).toISOString() };

  if (!hit) {
    saveDreamState(stateDir, state, nowMs);
    return { matched: true, triggered: false, reason: 'probability_missed_fallback_armed', cycleDate, roll };
  }

  const span = Math.max(0, sched.coSleepDelayMaxMs - sched.coSleepDelayMinMs);
  const delayMs = sched.coSleepDelayMinMs + Math.floor(Number(randomFn()) * span);
  const scheduledAt = nowMs + delayMs;
  state.coSleepPending = {
    cycleDate,
    decidedAt: new Date(nowMs).toISOString(),
    scheduledAt,
    trigger: 'co-sleep-with-owner',
    roll: Number(roll.toFixed(4)),
  };
  saveDreamState(stateDir, state, nowMs);
  return { matched: true, triggered: true, cycleDate, scheduledAt, delayMs, roll };
}

export function createDreamScheduler({
  stateDir,
  executeDreamCycle,
  deliverMorningBrief,
  hasPendingBriefForCycle = () => false,
  isBusy = () => false,
  now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (h) => clearTimeout(h),
  randomFn = Math.random,
  log = () => {},
} = {}) {
  let runTimer = null;
  let briefTimer = null;
  let running = false;
  const sendingBriefCycles = new Set();

  // 若配置文件尚未落盘，先落一份默认动态配置便于 Denia 审阅与修改。
  const schedFile = path.join(stateDir, DREAM_SCHEDULE_FILENAME);
  if (!fs.existsSync(schedFile)) {
    atomicWriteJson(schedFile, loadDreamSchedule(stateDir));
  }

  function clearTimers() {
    if (runTimer) { cancel(runTimer); runTimer = null; }
    if (briefTimer) { cancel(briefTimer); briefTimer = null; }
  }

  function computeNextRunPlan(nowMs, sched, state) {
    const currentCycle = nightCycleDate(nowMs);
    if (state.coSleepPending && !state.completedCycles[state.coSleepPending.cycleDate]) {
      return {
        targetMs: Math.max(nowMs + 1000, Number(state.coSleepPending.scheduledAt) || nowMs + 1000),
        cycleDate: state.coSleepPending.cycleDate,
        trigger: state.coSleepPending.trigger || 'co-sleep-with-owner',
      };
    }

    const activeClock = sched.mode === 'custom-fixed'
      ? (sched.customTime || sched.fallbackTime)
      : (sched.customTime || sched.fallbackTime);

    // 错峰补跑：若当前处于 00:00–09:00 且今天兜底时刻已过、夜间周期尚未运行，则很快补跑。
    const d = new Date(nowMs);
    const { hh, mm } = (() => {
      const m = CLOCK_RE.exec(activeClock || '04:30');
      return { hh: m ? Number(m[1]) : 4, mm: m ? Number(m[2]) : 30 };
    })();
    const todayTarget = new Date(nowMs);
    todayTarget.setHours(hh, mm, 0, 0);

    if (!state.completedCycles[currentCycle]
        && (state.attemptsByCycle[currentCycle] || 0) < sched.maxAttempts
        && d.getHours() < 9
        && nowMs >= todayTarget.getTime()
        && nowMs - todayTarget.getTime() <= 5 * 3600_000) {
      return {
        targetMs: nowMs + 60_000,
        cycleDate: currentCycle,
        trigger: 'catch-up-fallback',
      };
    }

    return {
      targetMs: nextClockOccurrenceMs(nowMs, activeClock),
      cycleDate: nightCycleDate(nextClockOccurrenceMs(nowMs, activeClock)),
      trigger: sched.customTime ? 'custom-schedule' : 'night-fallback',
    };
  }

  function computeNextBriefMs(nowMs, sched, state) {
    const cycleDate = localDateKey(new Date(nowMs));
    if (state.completedCycles[cycleDate] && !state.briefSentCycles[cycleDate] && hasPendingBriefForCycle(cycleDate)) {
      const m = CLOCK_RE.exec(sched.morningBriefTime || '08:30');
      const target = new Date(nowMs);
      target.setHours(m ? Number(m[1]) : 8, m ? Number(m[2]) : 30, 0, 0);
      if (nowMs >= target.getTime() && target.getHours() < 16) {
        return { targetMs: nowMs + 15_000, cycleDate };
      }
      if (nowMs < target.getTime()) {
        return { targetMs: target.getTime(), cycleDate };
      }
    }
    const nextBrief = nextClockOccurrenceMs(nowMs, sched.morningBriefTime || '08:30');
    return { targetMs: nextBrief, cycleDate: localDateKey(new Date(nextBrief)) };
  }

  function armTimers() {
    clearTimers();
    const sched = loadDreamSchedule(stateDir);
    if (!sched.enabled) return;
    const nowMs = now();
    const state = loadDreamState(stateDir);

    const plan = computeNextRunPlan(nowMs, sched, state);
    const delay = Math.min(24 * 3600_000, Math.max(1000, plan.targetMs - nowMs));
    runTimer = schedule(() => { void onRunDue(plan.cycleDate, plan.trigger); }, delay);

    const briefPlan = computeNextBriefMs(nowMs, sched, state);
    const briefDelay = Math.min(24 * 3600_000, Math.max(1000, briefPlan.targetMs - nowMs));
    briefTimer = schedule(() => { void maybeSendMorningBrief(briefPlan.cycleDate, 'morning-timer'); }, briefDelay);
  }

  async function onRunDue(cycleDate, trigger) {
    if (running) return { ok: false, reason: 'already_running' };
    const sched = loadDreamSchedule(stateDir);
    if (!sched.enabled) return { ok: false, reason: 'disabled' };
    const nowMs = now();
    const state = loadDreamState(stateDir);
    if (state.completedCycles[cycleDate]) {
      if (state.coSleepPending?.cycleDate === cycleDate) {
        state.coSleepPending = null;
        saveDreamState(stateDir, state, nowMs);
      }
      armTimers();
      return { ok: true, skipped: 'already_completed', cycleDate };
    }
    if (isBusy()) {
      log(`[Dream] 主人刚刚还在发消息，顺延 ${Math.round(sched.retryDelayMs / 60000)} 分钟再自省`);
      if (state.coSleepPending?.cycleDate === cycleDate) {
        state.coSleepPending.scheduledAt = nowMs + sched.retryDelayMs;
        saveDreamState(stateDir, state, nowMs);
      }
      armTimers();
      return { ok: false, deferred: 'owner_busy', cycleDate };
    }

    const attempts = Number(state.attemptsByCycle[cycleDate] || 0);
    if (attempts >= sched.maxAttempts) {
      log(`[Dream] ${cycleDate} 已达最大重试次数（${attempts}），放弃本轮`);
      state.coSleepPending = null;
      saveDreamState(stateDir, state, nowMs);
      armTimers();
      return { ok: false, error: 'max_attempts_reached', cycleDate };
    }

    running = true;
    state.attemptsByCycle[cycleDate] = attempts + 1;
    state.coSleepPending = null;
    saveDreamState(stateDir, state, nowMs);

    try {
      const result = await executeDreamCycle({ cycleDate, trigger, schedule: sched, nowMs });
      const fresh = loadDreamState(stateDir);
      fresh.lastCycleDate = cycleDate;
      fresh.lastRunAt = new Date().toISOString();
      fresh.lastTrigger = trigger;
      if (result?.ok) {
        fresh.lastStatus = 'ok';
        fresh.lastError = '';
        fresh.lastReflectionPath = result.reflectionPath || '';
        fresh.lastCandidatesPath = result.candidatesPath || '';
        fresh.completedCycles[cycleDate] = {
          at: new Date().toISOString(),
          trigger,
          candidateCount: Number(result.pendingCount ?? 0),
          tokens: result.totalTokens ?? null,
        };
        saveDreamState(stateDir, fresh);
        log(`[Dream] ${cycleDate} (${trigger}) 自省完成：产出 ${result.pendingCount ?? 0} 条候选`);
      } else {
        fresh.lastStatus = 'error';
        fresh.lastError = String(result?.error || 'unknown_error').slice(0, 240);
        saveDreamState(stateDir, fresh);
        log(`[Dream] ${cycleDate} (${trigger}) 失败：${fresh.lastError}`);
      }
      return result;
    } catch (error) {
      const fresh = loadDreamState(stateDir);
      fresh.lastCycleDate = cycleDate;
      fresh.lastRunAt = new Date().toISOString();
      fresh.lastTrigger = trigger;
      fresh.lastStatus = 'error';
      fresh.lastError = String(error?.message ?? error).slice(0, 240);
      saveDreamState(stateDir, fresh);
      log(`[Dream] 执行异常：${fresh.lastError}`);
      return { ok: false, error: fresh.lastError };
    } finally {
      running = false;
      armTimers();
    }
  }

  async function maybeSendMorningBrief(cycleDate = localDateKey(new Date(now())), reason = 'morning-timer') {
    if (sendingBriefCycles.has(cycleDate)) return { sent: false, reason: 'in_flight' };
    const sched = loadDreamSchedule(stateDir);
    if (!sched.enabled) return { sent: false, reason: 'disabled' };
    const nowMs = now();
    if (!isWithinMorningWindow(nowMs, sched)) return { sent: false, reason: 'outside_morning_window' };
    const state = loadDreamState(stateDir);
    if (state.briefSentCycles[cycleDate]) return { sent: false, reason: 'already_sent' };
    if (!hasPendingBriefForCycle(cycleDate)) return { sent: false, reason: 'no_pending_candidates' };

    sendingBriefCycles.add(cycleDate);
    try {
      const sent = await deliverMorningBrief({ cycleDate, reason, maxItems: sched.morningBriefMaxItems });
      const delivered = Boolean(sent?.ok === true || sent?.sent === true);
      if (delivered) {
        const fresh = loadDreamState(stateDir);
        fresh.briefSentCycles[cycleDate] = { at: new Date().toISOString(), reason, count: sent?.shownCount ?? 0 };
        saveDreamState(stateDir, fresh, nowMs);
        log(`[Dream] 晨间简报已投递（${cycleDate}, ${reason}）：展示 ${sent?.shownCount ?? 0} 条`);
      }
      return sent;
    } catch (error) {
      log(`[Dream] 晨间简报投递失败：${error?.message ?? error}`);
      return { sent: false, error: String(error?.message ?? error) };
    } finally {
      sendingBriefCycles.delete(cycleDate);
    }
  }

  return {
    start() { armTimers(); },
    stop() { clearTimers(); },
    reload() { armTimers(); return loadDreamSchedule(stateDir); },
    status() {
      const sched = loadDreamSchedule(stateDir);
      const state = loadDreamState(stateDir);
      const plan = computeNextRunPlan(now(), sched, state);
      return {
        schedule: sched,
        state,
        running,
        nextRunAt: new Date(plan.targetMs).toISOString(),
        nextRunCycle: plan.cycleDate,
        nextTrigger: plan.trigger,
      };
    },
    onOwnerMessage(text, msgNowMs = now()) {
      const sched = loadDreamSchedule(stateDir);
      const sleepEval = evaluateOwnerSleepMessage({ stateDir, text, nowMs: msgNowMs, randomFn });
      if (sleepEval.triggered && !sleepEval.alreadyPending) {
        log(`[Dream] 检测到主人晚安/睡觉（roll=${sleepEval.roll}），已预约约 ${Math.round(sleepEval.delayMs / 60000)} 分钟后陪睡自省`);
        armTimers();
      }
      if (isWithinMorningWindow(msgNowMs, sched)) {
        const today = localDateKey(new Date(msgNowMs));
        setTimeout(() => { void maybeSendMorningBrief(today, 'owner-morning-wake'); }, 1500);
      }
      return sleepEval;
    },
    fireNow({ cycleDate = nightCycleDate(now()), trigger = 'manual', force = false } = {}) {
      if (force) {
        const st = loadDreamState(stateDir);
        delete st.completedCycles[cycleDate];
        delete st.attemptsByCycle[cycleDate];
        saveDreamState(stateDir, st, now());
      }
      return onRunDue(cycleDate, trigger);
    },
    sendBriefNow(cycleDate = localDateKey(new Date(now()))) {
      return maybeSendMorningBrief(cycleDate, 'manual');
    },
  };
}
