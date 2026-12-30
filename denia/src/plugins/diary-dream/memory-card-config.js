/**
 * 记忆卡配置：默认值与收敛（纯函数，不读写文件）。
 *
 * 配置层（插件 store.js）只需要这里，不必加载整个记忆引擎。
 * 引擎 memory-card.js 引用并再导出同名符号，默认值只有这一份。
 */
import { sliceHead } from './safe-text.js';

export const DEFAULT_MEMORY_CARD_CONFIG = Object.freeze({
  enabled: true,
  /** 整张记忆卡（渲染后的 markdown）的软上限；0 = 不限制。超过只告警，不自动删。 */
  maxChars: 0,
  /** 不限制时的告警字数；达到 80/90/100% 告警。0 = 不告警。 */
  warnChars: 60000,
  /** 注入提示词的预算：角色卡之外再加这么多字。 */
  injectMaxChars: Object.freeze({ qq: 2200, bili: 2000 }),
  /** 最近 N 天的事至少保持「清楚」。 */
  recentDays: 7,
  /** 新记忆前 N 天不降档。 */
  fuzzyAfterDays: 7,
  /** 超过 N 天且重要度 < 50 的非主人记忆可以彻底遗忘。 */
  forgetAfterDays: 60,
  /** 每天几点后执行一次「遗忘整理」（0-23，本地时间）。 */
  dailyHour: 4,
  /** 和主人相关、重要度达到这个值的记忆永远不遗忘（最差也保持「清楚」）。 */
  minOwnerImportance: 65,
  /** 达到 100% 时是否自动压缩到 90%（仍然会弹窗提醒用户检查）。 */
  autoCompact: true,
  /** 容量告警是否私聊通知管理员（QQ 私聊）。 */
  notifyOwner: true,
  /** B站 提示词里是否允许带 QQ 记忆（默认关：隐私边界）。 */
  includeQqInBili: false,
  /** 记录条数上限，防止 JSON 无限膨胀。 */
  maxRecords: 600,
  /** 全量记忆卡的硬上限：按 JSONL 实际字节数算。0 = 不限制；默认 10GB。 */
  fullMaxBytes: 10 * 1024 * 1024 * 1024,
  /** 全量卡记录条数软上限；0 = 不限制。 */
  fullMaxRecords: 0,
  /** 全量卡 md 导出只在档案小于这个字节数时生成（否则写占位，避免 10GB 档案再复制一份）。 */
  fullMarkdownMaxBytes: 5 * 1024 * 1024,
  /** 群记忆互通：默认隔离；只有同一 circle 的群互相可见。私聊永不进群。 */
  sharing: Object.freeze({ default: 'isolated', circles: Object.freeze([]) }),
});

export function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

export function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(clamp(n, min, max));
}

/** 记忆字数配置：0 = 不限制；正数不设硬上限（只给 UI 一个合理警告值）。 */
function normalizeCharLimit(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  if (n === 0) return 0;
  return Math.max(2000, Math.round(n));
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

export function short(text, max = 80) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${sliceHead(s, max)}…` : s;
}

export function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/** 群记忆互通圈：封闭集合，不嵌套、不传递；默认隔离。 */
export function normalizeMemorySharing(input = {}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const circles = [];
  const seenGroups = new Set();
  for (const item of asArray(raw.circles)) {
    const circle = item && typeof item === 'object' ? item : {};
    const groups = [];
    for (const value of asArray(circle.groups)) {
      const id = String(value ?? '').trim().replace(/^group:/i, '');
      if (!/^\d+$/.test(id) || seenGroups.has(id)) continue;
      seenGroups.add(id);
      groups.push(id);
    }
    if (groups.length < 2) continue;
    circles.push({
      id: short(String(circle.id ?? `circle-${circles.length + 1}`), 40) || `circle-${circles.length + 1}`,
      name: short(String(circle.name ?? `互通圈 ${circles.length + 1}`), 40) || `互通圈 ${circles.length + 1}`,
      groups,
    });
  }
  return { default: 'isolated', circles };
}

/** 配置收敛：坏值一律回默认，绝不把 0 / NaN 写进引擎。 */
export function normalizeMemoryCardConfig(input = {}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const inject = raw.injectMaxChars && typeof raw.injectMaxChars === 'object' ? raw.injectMaxChars : {};
  const fullBytes = Number(raw.fullMaxBytes);
  const fullMaxBytes = Number.isFinite(fullBytes) && fullBytes >= 0
    ? (fullBytes === 0 ? 0 : Math.min(100 * 1024 * 1024 * 1024, Math.max(10 * 1024 * 1024, fullBytes)))
    : DEFAULT_MEMORY_CARD_CONFIG.fullMaxBytes;
  const fullRecords = Number(raw.fullMaxRecords);
  const fullMaxRecords = Number.isFinite(fullRecords) && fullRecords >= 0
    ? (fullRecords === 0 ? 0 : Math.min(10_000_000, Math.max(1000, Math.round(fullRecords))))
    : DEFAULT_MEMORY_CARD_CONFIG.fullMaxRecords;
  return {
    enabled: bool(raw.enabled, DEFAULT_MEMORY_CARD_CONFIG.enabled),
    maxChars: normalizeCharLimit(raw.maxChars, DEFAULT_MEMORY_CARD_CONFIG.maxChars),
    warnChars: normalizeCharLimit(raw.warnChars, DEFAULT_MEMORY_CARD_CONFIG.warnChars),
    injectMaxChars: {
      qq: clampInt(inject.qq, DEFAULT_MEMORY_CARD_CONFIG.injectMaxChars.qq, 400, 8000),
      bili: clampInt(inject.bili, DEFAULT_MEMORY_CARD_CONFIG.injectMaxChars.bili, 400, 8000),
    },
    recentDays: clampInt(raw.recentDays, DEFAULT_MEMORY_CARD_CONFIG.recentDays, 1, 60),
    fuzzyAfterDays: clampInt(raw.fuzzyAfterDays, DEFAULT_MEMORY_CARD_CONFIG.fuzzyAfterDays, 0, 60),
    forgetAfterDays: clampInt(raw.forgetAfterDays, DEFAULT_MEMORY_CARD_CONFIG.forgetAfterDays, 7, 365),
    dailyHour: clampInt(raw.dailyHour, DEFAULT_MEMORY_CARD_CONFIG.dailyHour, 0, 23),
    minOwnerImportance: clampInt(raw.minOwnerImportance, DEFAULT_MEMORY_CARD_CONFIG.minOwnerImportance, 50, 100),
    autoCompact: bool(raw.autoCompact, DEFAULT_MEMORY_CARD_CONFIG.autoCompact),
    notifyOwner: bool(raw.notifyOwner, DEFAULT_MEMORY_CARD_CONFIG.notifyOwner),
    includeQqInBili: bool(raw.includeQqInBili, DEFAULT_MEMORY_CARD_CONFIG.includeQqInBili),
    maxRecords: clampInt(raw.maxRecords, DEFAULT_MEMORY_CARD_CONFIG.maxRecords, 100, 2000),
    fullMaxBytes,
    fullMaxRecords,
    fullMarkdownMaxBytes: clampInt(raw.fullMarkdownMaxBytes, DEFAULT_MEMORY_CARD_CONFIG.fullMarkdownMaxBytes, 1024 * 1024, 50 * 1024 * 1024),
    sharing: normalizeMemorySharing(raw.sharing),
  };
}
