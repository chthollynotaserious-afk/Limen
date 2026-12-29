/**
 * 自主见闻的每日时间账本（src/exploration-budget.js）。
 *
 * 网页、视频和社交阅览共用同一每日预算。
 * 这里只管「时间」这一半：按北京时间一天累计各来源的浏览分钟数，超过上限就不再开新的浏览。
 * 费用那一半仍由 twitter-scheduler.checkSharedDailyBudget 与 token-budget.json 的 bili 池管（网页浏览会话
 * 的标题含「推特主动阅览」，被现有分类器计进同一个池）。两个闸门谁先到谁先停。
 *
 * 说明：B 站夜间浏览由 独立的浏览会话驱动，预算组件看不到它的时长，所以 B 站的时间不在这个账本里，
 * 只有费用计入共享池。
 */
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_DAILY_MINUTES_CAP = 240;
export const DEFAULT_RUN_MAX_MINUTES = 25;

export function beijingDate(nowMs = Date.now()) {
  return new Date(Number(nowMs) + 8 * 3600_000).toISOString().slice(0, 10);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return fallback;
  }
}

export function createExplorationBudget({ stateDir, dailyMinutesCap = DEFAULT_DAILY_MINUTES_CAP, nowFn = () => Date.now() } = {}) {
  const file = stateDir ? path.join(stateDir, 'exploration-ledger.json') : null;

  function load() {
    const today = beijingDate(nowFn());
    const raw = file ? readJson(file, null) : null;
    if (!raw || raw.date !== today) return { date: today, minutes: {}, runs: {} };
    return { date: today, minutes: { ...(raw.minutes || {}) }, runs: { ...(raw.runs || {}) } };
  }

  function save(doc) {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function capMinutes(override) {
    const v = Number(override ?? dailyMinutesCap);
    return Number.isFinite(v) && v > 0 ? v : DEFAULT_DAILY_MINUTES_CAP;
  }

  function usedMinutes(doc) {
    return Object.values(doc.minutes).reduce((a, b) => a + (Number(b) || 0), 0);
  }

  /** 还能不能开一次新的浏览；remainingMinutes 用来限制这一次最多跑多久。 */
  function check({ cap } = {}) {
    const doc = load();
    const limit = capMinutes(cap);
    const used = usedMinutes(doc);
    return {
      ok: used < limit,
      usedMinutes: Math.round(used * 10) / 10,
      capMinutes: limit,
      remainingMinutes: Math.round(Math.max(0, limit - used) * 10) / 10,
      bySource: { ...doc.minutes },
    };
  }

  function record({ source = 'web', startMs, endMs = nowFn() } = {}) {
    const ms = Math.max(0, Number(endMs) - Number(startMs));
    if (!Number.isFinite(ms)) return null;
    const doc = load();
    doc.minutes[source] = Math.round(((Number(doc.minutes[source]) || 0) + ms / 60_000) * 100) / 100;
    doc.runs[source] = (Number(doc.runs[source]) || 0) + 1;
    save(doc);
    return { source, minutes: Math.round((ms / 60_000) * 100) / 100, totalMinutes: Math.round(usedMinutes(doc) * 10) / 10 };
  }

  return { check, record, status: () => ({ ...load(), capMinutes: capMinutes() }) };
}
