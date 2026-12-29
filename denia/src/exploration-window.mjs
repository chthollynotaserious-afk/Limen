import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_QUIET_START = '01:00';
export const DEFAULT_QUIET_END = '08:00';
export const DEFAULT_SHARED_BUDGET_CNY = 2;
export function todayDateStr(now = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function currentHm(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? now.getHours());
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? now.getMinutes());
    return h * 60 + m;
  } catch {
    return now.getHours() * 60 + now.getMinutes();
  }
}

function parseHm(str, fallbackMinutes) {
  const m = String(str ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallbackMinutes;
  const hh = Math.min(23, Math.max(0, Number(m[1])));
  const mm = Math.min(59, Math.max(0, Number(m[2])));
  return hh * 60 + mm;
}

export function isInQuietHours(now = new Date(), quietStart = DEFAULT_QUIET_START, quietEnd = DEFAULT_QUIET_END) {
  const cur = currentHm(now);
  const start = parseHm(quietStart, 60);
  const end = parseHm(quietEnd, 480);
  if (start === end) return false;
  if (start < end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}

export function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 读取 B站 + 推特共享的今日消费额度（人民币）。
 * 优先读取 budgetDir/token-usage-daily.json 中 today.bili.cost（token-budget.js 已将 bili-whale 与 twitter-browse 均归入 bili），
 * 并与 token-budget.json 中的 bili.cny 及配置中的 sharedDailyBudgetCNY 取较小值作为硬上限。
 */
export function checkSharedDailyBudget({ budgetDir, sharedDailyBudgetCNY = DEFAULT_SHARED_BUDGET_CNY, now = new Date() } = {}) {
  const configuredCap = Number.isFinite(Number(sharedDailyBudgetCNY)) && Number(sharedDailyBudgetCNY) > 0
    ? Number(sharedDailyBudgetCNY)
    : DEFAULT_SHARED_BUDGET_CNY;

  let limitCny = configuredCap;
  let usedCny = 0;

  if (budgetDir) {
    const budgetCfg = readJsonSafe(path.join(budgetDir, 'token-budget.json'));
    const budgetBili = Number(budgetCfg?.bili?.cny ?? budgetCfg?.dailyLimits?.bili?.cny ?? NaN);
    if (Number.isFinite(budgetBili) && budgetBili > 0) {
      limitCny = Math.min(limitCny, budgetBili);
    }

    const usageDoc = readJsonSafe(path.join(budgetDir, 'token-usage-daily.json'));
    const today = todayDateStr(now);
    // 插件写的真实文件是 { day, bili: {cost}, ... }，日期字段叫 day，且按服务器本地时区
    // （云端是 UTC）切日；这里以前只认 date / days，读出来永远是 0，共享额度闸门形同虚设。
    const serverDay = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
    const dayEntry = (usageDoc?.day === serverDay || usageDoc?.date === today)
      ? usageDoc
      : (usageDoc?.days?.[today] ?? (usageDoc?.[today] || null));
    const biliCost = Number(dayEntry?.bili?.cost ?? dayEntry?.categories?.bili?.cost ?? 0);
    const twitterCost = Number(dayEntry?.twitter?.cost ?? dayEntry?.categories?.twitter?.cost ?? 0);
    if (Number.isFinite(biliCost)) usedCny += biliCost;
    if (Number.isFinite(twitterCost)) usedCny += twitterCost;
  }

  return {
    ok: usedCny < limitCny,
    usedCny: Number(usedCny.toFixed(4)),
    limitCny,
    remainingCny: Number(Math.max(0, limitCny - usedCny).toFixed(4)),
  };
}
