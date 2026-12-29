import {lifeData} from '../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_CORE_STATE_DIR = lifeData('state');
export const DREAM_SLEEP_DURATION_MINUTES = 240;
export const DREAM_SLEEP_DURATION_MS = DREAM_SLEEP_DURATION_MINUTES * 60_000;

function readJsonSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { exists: false, ok: true, data: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, ok: false, data: null };
    }
    return { exists: true, ok: true, data: parsed };
  } catch {
    return { exists: true, ok: false, data: null };
  }
}

export function readCoreDreamFiles({ stateDir = DEFAULT_CORE_STATE_DIR } = {}) {
  if (!stateDir) {
    return { available: false, schedule: null, state: null };
  }
  const schedRes = readJsonSafe(path.join(stateDir, 'dream-schedule.json'));
  const stateRes = readJsonSafe(path.join(stateDir, 'dream-state.json'));
  const available = Boolean(stateRes.exists && stateRes.ok && stateRes.data && schedRes.ok);
  return {
    available,
    schedule: schedRes.ok ? schedRes.data : null,
    state: stateRes.ok ? stateRes.data : null,
  };
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function evaluateDreamSleepWindow({
  stateDir = DEFAULT_CORE_STATE_DIR,
  schedule = null,
  state = null,
  nowMs = Date.now(),
  sleepDurationMs = DREAM_SLEEP_DURATION_MS,
} = {}) {
  let effectiveSchedule = schedule;
  let effectiveState = state;
  let available = Boolean(effectiveState);

  if (effectiveSchedule === null && effectiveState === null) {
    const loaded = readCoreDreamFiles({ stateDir });
    available = loaded.available;
    effectiveSchedule = loaded.schedule;
    effectiveState = loaded.state;
  }

  if (!available || !effectiveState || effectiveSchedule?.enabled === false) {
    return {
      available,
      activeWindow: null,
      earlyWakeAtMs: null,
      wokenEarly: false,
      cycleDate: null,
      source: null,
    };
  }

  const candidates = [];

  const pending = effectiveState.coSleepPending;
  if (pending && typeof pending === 'object' && pending.cycleDate) {
    const startMs = parseTimestampMs(pending.scheduledAt);
    if (startMs !== null && nowMs >= startMs && nowMs < startMs + sleepDurationMs) {
      candidates.push({
        cycleDate: String(pending.cycleDate),
        startMs,
        endMs: startMs + sleepDurationMs,
        source: 'dream_co_sleep',
        trigger: String(pending.trigger || 'co-sleep-with-owner'),
      });
    }
  }

  const completed = effectiveState.completedCycles;
  if (completed && typeof completed === 'object' && !Array.isArray(completed)) {
    for (const [cycleDate, entry] of Object.entries(completed)) {
      const startMs = parseTimestampMs(entry?.at);
      if (startMs !== null && nowMs >= startMs && nowMs < startMs + sleepDurationMs) {
        candidates.push({
          cycleDate: String(cycleDate),
          startMs,
          endMs: startMs + sleepDurationMs,
          source: 'dream_cycle',
          trigger: String(entry?.trigger || effectiveState.lastTrigger || 'night-fallback'),
        });
      }
    }
  }

  if (effectiveState.lastCycleDate && effectiveState.lastRunAt) {
    const startMs = parseTimestampMs(effectiveState.lastRunAt);
    if (startMs !== null && nowMs >= startMs && nowMs < startMs + sleepDurationMs) {
      candidates.push({
        cycleDate: String(effectiveState.lastCycleDate),
        startMs,
        endMs: startMs + sleepDurationMs,
        source: 'dream_cycle',
        trigger: String(effectiveState.lastTrigger || 'night-fallback'),
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.startMs !== a.startMs) return b.startMs - a.startMs;
    if (a.source === 'dream_co_sleep' && b.source !== 'dream_co_sleep') return -1;
    if (b.source === 'dream_co_sleep' && a.source !== 'dream_co_sleep') return 1;
    return 0;
  });

  const activeWindow = candidates[0] || null;
  let earlyWakeAtMs = null;
  let wokenEarly = false;

  if (activeWindow) {
    const brief = effectiveState.briefSentCycles?.[activeWindow.cycleDate];
    if (brief && brief.reason === 'owner-morning-wake') {
      const atMs = parseTimestampMs(brief.at);
      if (atMs !== null && atMs > activeWindow.startMs) {
        earlyWakeAtMs = atMs;
        if (nowMs >= earlyWakeAtMs) {
          wokenEarly = true;
        }
      }
    }
  }

  return {
    available: true,
    activeWindow,
    earlyWakeAtMs,
    wokenEarly,
    cycleDate: activeWindow?.cycleDate ?? null,
    source: activeWindow?.source ?? null,
  };
}
