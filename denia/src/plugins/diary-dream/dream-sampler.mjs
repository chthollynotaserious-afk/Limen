import { dataPath } from '../../paths.mjs';
/**
 * Dream 确定性零消耗采样器（src/dream-sampler.mjs）
 *
 * 职责：
 *   1. 从 message-history.jsonl、social-v2.json、diary、notes 与 memory-card 读取近 24h 数据；
 *   2. 按硬规则（命令、纯表情、刷屏、拍一拍/签到、未授权陌生人私聊）0 token 剔除噪声；
 *   3. 按分级预算截断：
 *        - 对话切片总上限 7,000 tokens；
 *        - 主人私聊（双方发言都算）最多占所有对话材料的 25%。
 *          先排其他人的材料，再按「其他材料 × 25/75」给主人私聊定额度；当天其他人的材料很少时，
 *          主人私聊也会相应变少（宁可少，不超比例）。主人私聊里优先保留明确交代（时间/日程/规定），再按新近；
 *        - Tier P 其他白名单私聊：按会话分段，带会话 key 与对方称呼（Dream 要能写「和谁聊出了什么」）；
 *        - Tier 1 群聊核心窗口、Tier 2 群聊收尾摘要、Tier 3 群聊等距背景；
 *        - 日记 + Notes 变更上限 1,500 tokens（严格排除 notes/dream/ 与自身证据快照）。
 *   4. 输出 messageScopes（messageId → conversationKey），供候选校验按证据确定归属，不信模型自报。
 */

import fs from 'node:fs';
import path from 'node:path';
import { buildDreamScopedReadbackBlock } from './dream-scoped-reader.mjs';
import { listEntries, localDateKey, readEntry, resolveDiaryRoot } from '../../diary-store.js';
import { DIARY_DIR, STATE_DIR } from '../../paths.mjs';
import { createMessageHistory } from '../../message-history.js';
import { createHiddenChecker } from '../../recall/sealed.mjs'; // M4: exclude sealed/forgotten messages from dream reads

export const HERSELF_NOTES_DIR = dataPath('workspace/notes');

export const OWNER_SHARE_HARD_MAX = 0.25;

export const DEFAULT_DREAM_BUDGETS = Object.freeze({
  staticReserveTokens: 1500,
  diaryNotesMaxTokens: 1500,
  chatTotalMaxTokens: 7000,
  ownerShareCap: OWNER_SHARE_HARD_MAX,
  otherPrivateShare: 0.4, // 非主人预算里留给其他私聊的上限；用不完的给群聊
  tier0MaxTokens: 4200, // 旧字段，仅作绝对上限保留
  tier0BodyReserveTokens: 3600, // 旧字段（兼容）
  diaryReserveTokens: 850,
  maxSingleMessageChars: 600,
});

const BLACKLIST_CMD_RE = /^\//;
const BLACKLIST_SYSTEM_NOISE_RE = /^(?:\[(?:拍一拍|戳一拍|撤回|系统提示|系统消息|转发聊天记录)[^\]]*\]|签到|打卡|冒泡|滴滴|⏳\s*系统服务重启中.*|文件已交给\s*QQ\s*网关发送：.*|管理命令仅管理员可用。?)[!！。.~～\s]*$/i;
const BLACKLIST_CASUAL_FILLER_RE = /^(?:早+|早安|早上好|午安|晚安|睡了|睡咯|醒了|起床了?|在吗|在嘛|哈哈+|嘿嘿+|呵呵+|嗯+|哦+|好+|行+|ok|好的|收到|拜拜|溜了|摸摸|贴贴)[!！。.~～?？\s]*$/i;
const EMOJI_TOKEN_RE = /\[(?:qq)?表情(?:[^\]]*)\]|\[动画表情(?:[^\]]*)\]|[\p{Emoji_Presentation}\p{Extended_Pictographic}‍️\s.,!！?？~～、。]/gu;
const DENIA_MENTION_RE = /(?:@denia\b|denia)/i;
// 主人私聊里「明确交代」的线索：时间、日程、规定。额度紧时优先保留这些。
const OWNER_CUE_RE = /(\d{1,2}\s*[:：点]\s*\d{0,2}|\d{1,2}\s*月|\d{1,2}\s*[号日]|周[一二三四五六日天]|星期|明天|后天|今晚|下周|考试|课|作业|ddl|截止|记住|记得|以后|下次|别再|不要|不许|一定要|提醒|安排|计划)/i;

export function clampOwnerShare(value) {
  const v = Number(value);
  if (!Number.isFinite(v) || v <= 0) return OWNER_SHARE_HARD_MAX;
  return Math.min(v, OWNER_SHARE_HARD_MAX);
}

/**
 * 夜间周期归属日期（默认以 18:00 为跨夜分界，保证 22:00~次日 07:00 同属一个晨间简报周期）。
 */
export function nightCycleDate(nowMs = Date.now()) {
  const shifted = new Date(Number(nowMs) + 6 * 3600_000);
  return localDateKey(shifted);
}

/**
 * 保守的中英混排 Token 估算：汉字/全角约 1.2 tokens，ASCII/数字约 0.3 tokens。
 */
export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3000 && code <= 0x303f) || (code >= 0xff00 && code <= 0xffef)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 1.15 + other * 0.32));
}

export function trimToTokenBudget(text, maxTokens) {
  const raw = String(text ?? '');
  if (!raw || maxTokens <= 0) return '';
  if (estimateTokens(raw) <= maxTokens) return raw;
  let lo = 0;
  let hi = raw.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (estimateTokens(raw.slice(0, mid)) <= maxTokens - 2) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? `${raw.slice(0, lo).trimEnd()}…` : '';
}

function readJsonSafe(file, fallback = null) {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function formatClock(ts) {
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '00-00 00:00';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function cleanMessageText(raw, maxChars = DEFAULT_DREAM_BUDGETS.maxSingleMessageChars) {
  let s = String(raw ?? '').replace(/\r\n?/g, '\n').replace(/\n+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.length > maxChars) s = `${s.slice(0, maxChars - 1)}…`;
  return s;
}

/**
 * 确定性黑名单判定：命中则返回原因码，放行则返回 null。
 */
export function classifyBlacklistReason(entry, {
  ownerQQ = '',
  allowedPrivateSet = new Set(),
} = {}) {
  if (!entry || typeof entry !== 'object') return 'invalid';
  const text = String(entry.text ?? '').trim();
  if (!text) return 'empty';
  if (BLACKLIST_CMD_RE.test(text)) return 'command';
  if (BLACKLIST_SYSTEM_NOISE_RE.test(text)) return 'system_noise';

  const kind = String(entry.kind ?? '').trim();
  const peerId = String(entry.peerId ?? '').trim();
  const isOwnerSide = entry.isOwner === true || entry.isSelf === true || (ownerQQ && peerId === String(ownerQQ));
  if (kind === 'private' && !isOwnerSide && !allowedPrivateSet.has(peerId)) {
    return 'stranger_dm';
  }
  // Denia 自己发给未授权陌生人的消息同样不进 Dream。
  if (kind === 'private' && entry.isSelf === true && peerId && peerId !== String(ownerQQ) && !allowedPrivateSet.has(peerId)) {
    return 'stranger_dm';
  }

  // 保留 [图片] / [文件] 等实义占位；若去掉表情符号/emoji/标点后为空，视为纯表情水消息。
  const stripped = text.replace(EMOJI_TOKEN_RE, '').trim();
  if (!stripped) return 'pure_emoji';
  if (BLACKLIST_CASUAL_FILLER_RE.test(stripped)) return 'casual_filler';

  return null;
}

function isBurstRepeat(prev, curr) {
  if (!prev || !curr) return false;
  if (prev.conversationKey !== curr.conversationKey) return false;
  if (String(prev.senderId ?? '') !== String(curr.senderId ?? '')) return false;
  if (String(curr.text ?? '').includes('[图片')) return false;
  return String(prev.text ?? '').trim() === String(curr.text ?? '').trim();
}

function formatLine(rec, { ownerQQ = '', includeKey = false, nameOverride = '' } = {}) {
  const clock = formatClock(rec.ts);
  const who = rec.isSelf
    ? 'Denia'
    : (rec.isOwner || (ownerQQ && String(rec.peerId) === String(ownerQQ) && rec.kind === 'private')
      ? '主人'
      : (nameOverride || rec.senderName || rec.senderId || '群友').replace(/\s+/g, '').slice(0, 14));
  const msgId = rec.messageId ? `id:${rec.messageId}` : (rec.seq != null ? `seq:${rec.seq}` : 'id:none');
  const keyTag = includeKey ? ` [${rec.conversationKey}]` : '';
  return `[${clock}]${keyTag} ${who}(${msgId}): ${cleanMessageText(rec.text)}`;
}

function readRecentHistoryRecords(historyFile, { sinceMs, untilMs, ...m4Options }) {
  if (!historyFile || !fs.existsSync(historyFile)) return [];
  const store = createMessageHistory({ file: historyFile, ...m4Options });
  return store.__readRawRecords({ since: sinceMs, until: untilMs });
}

function isProtectedDreamOrAuditNote(relName) {
  const norm = String(relName ?? '').replace(/\\/g, '/').toLowerCase();
  if (!norm) return true;
  if (norm === 'dream' || norm.startsWith('dream/') || norm.includes('/dream/')) return true;
  if (/^dream[-_.]/i.test(path.posix.basename(norm))) return true;
  if (norm.includes('memory-index/') || norm.startsWith('memory-index')) return true;
  if (norm.includes('审计证据')) return true;
  if (/^.*共享-\d{4}-\d{2}-\d{2}T/i.test(path.posix.basename(norm))) return true;
  return false;
}

function extractNoteBrief(filePath, relName, mtimeMs, checker = null) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 32 * 1024) return '';
    let text = fs.readFileSync(filePath, 'utf8').replace(/^﻿/, '');
    if (text.includes('[SYSTEM_EVENT:')) return '';
    if (checker) {
      if (checker.unreadable()) return '';
      if (checker.hasEntries()) {
        text = text.split(/\r?\n/).filter((line) => checker.safeLine(line) !== '').join('\n');
        if (!text.trim()) return '';
      }
    }
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const title = (lines[0] || relName).replace(/^#+\s*/, '').slice(0, 60);
    const hasTable = lines.some((l) => /^\|.*\|$/.test(l) || /^##\s+(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|周期性|更新)/.test(l));
    const bodyPreview = lines
      .slice(1)
      .filter((l) => !/^---+$/.test(l))
      .join(' ')
      .replace(/\s+/g, ' ')
      .slice(0, hasTable ? 180 : 220);
    const stamp = new Date(mtimeMs).toISOString().slice(0, 16);
    const kindHint = hasTable ? '[结构化专卡]' : '[便签]';
    return `- ${kindHint} notes/${relName} (${stamp}) 《${title}》：${bodyPreview}`;
  } catch {
    return '';
  }
}

/** 读 qq-names.json 的 people 表（id → 昵称）；读不到就返回空表。 */
function loadPeopleNames(namesFile) {
  const doc = readJsonSafe(namesFile, null);
  const out = new Map();
  for (const [id, p] of Object.entries(doc?.people || {})) {
    const name = String(p?.name || '').replace(/\s+/g, '').trim();
    if (name) out.set(String(id), name.slice(0, 14));
  }
  return out;
}

/**
 * 其他私聊对方的称呼：私聊消息的 senderName 常被记成「私聊」，所以先查昵称表，
 * 再看对方自己发言里像名字的昵称，最后退回 QQ 尾号。
 */
function peerDisplayName(records, key, peopleNames) {
  const peer = String(key).split(':')[1] || '';
  if (peopleNames.has(peer)) return peopleNames.get(peer);
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const r = records[i];
    const n = String(r.senderName || '').replace(/\s+/g, '');
    if (!r.isSelf && n && n !== '私聊') return n.slice(0, 14);
  }
  return peer ? `QQ尾号${peer.slice(-4)}` : '对方';
}

/**
 * 主人私聊按额度挑选：明确交代（时间/日程/规定）及紧跟其后的 Denia 回复优先，其余按新近；输出按时间顺序。
 */
function selectOwnerLines(ownerAll, budgetTokens, { ownerQQ = '' } = {}) {
  if (!ownerAll.length || budgetTokens <= 0) return { lines: [], kept: [], tokens: 0 };
  const prio = new Array(ownerAll.length).fill(0);
  for (let i = 0; i < ownerAll.length; i += 1) {
    const r = ownerAll[i];
    if (!r.isSelf && OWNER_CUE_RE.test(String(r.text || ''))) {
      prio[i] = Math.max(prio[i], 2);
      if (i + 1 < ownerAll.length && ownerAll[i + 1].isSelf) prio[i + 1] = Math.max(prio[i + 1], 1);
    }
  }
  const order = ownerAll.map((r, i) => i).sort((a, b) => (prio[b] - prio[a]) || (ownerAll[b].ts - ownerAll[a].ts));
  const chosen = [];
  let used = 0;
  for (const i of order) {
    const line = formatLine(ownerAll[i], { ownerQQ });
    const cost = estimateTokens(line) + 1;
    if (used + cost > budgetTokens) continue;
    chosen.push({ i, line });
    used += cost;
  }
  chosen.sort((a, b) => ownerAll[a.i].ts - ownerAll[b.i].ts);
  return { lines: chosen.map((c) => c.line), kept: chosen.map((c) => ownerAll[c.i]), tokens: used };
}

/**
 * 执行一次完整的确定性采样。
 */
export function sampleDreamContext({
  historyFile = path.join(STATE_DIR, 'message-history.jsonl'),
  socialFile = path.join(STATE_DIR, 'social-v2.json'),
  namesFile = path.join(STATE_DIR, 'qq-names.json'),
  diaryRoot = DIARY_DIR,
  notesDirs = [HERSELF_NOTES_DIR],
  scopedNotesDir = '',
  memoryCardPath = '',
  stateDir = '',
  sealedFile = '',
  dbPath = '',
  memoryV2 = false,
  sealedEnabled = true,
  forgetEnabled = true,
  log = () => {},
  config = {},
  nowMs = Date.now(),
  historyRecords = null,
  windowHours = 24,
  budgets: rawBudgets = {},
  dateOverride = '',
} = {}) {
  const budgets = { ...DEFAULT_DREAM_BUDGETS, ...rawBudgets };
  const ownerCap = clampOwnerShare(budgets.ownerShareCap);
  budgets.ownerShareCap = ownerCap;
  const ownerQQ = String(config?.ownerQQ ?? '').trim();
  const allowedPrivateSet = new Set(Array.isArray(config?.allow?.private) ? config.allow.private.map(String) : []);
  if (ownerQQ) allowedPrivateSet.add(ownerQQ);

  const cycleDate = dateOverride || nightCycleDate(nowMs);
  const sinceMs = nowMs - Math.max(1, Number(windowHours) || 24) * 3600_000;
  const m4 = createHiddenChecker({
    stateDir, sealedFile, dbPath, historyFile, memoryV2, log: () => {},
    sealed: sealedEnabled === false ? { enabled: false } : undefined,
    forget: forgetEnabled === false ? { enabled: false } : undefined,
  });
  try { m4.refresh(); } catch {}
  const m4Opts = { stateDir, sealedFile, dbPath, historyFile, memoryV2, sealedEnabled, forgetEnabled };
  let rawRecords = m4.unreadable()
    ? []
    : Array.isArray(historyRecords)
      ? historyRecords.filter(r => r.ts >= sinceMs && r.ts <= nowMs && r.conversationKey === 'private:' + ownerQQ)
      : readRecentHistoryRecords(historyFile, { sinceMs, untilMs: nowMs, ...m4Opts });
  if (!m4.unreadable() && m4.hasEntries()) rawRecords = rawRecords.filter((rec) => !m4(rec));

  const blacklistStats = { empty: 0, command: 0, system_noise: 0, stranger_dm: 0, pure_emoji: 0, repeat_spam: 0, invalid: 0 };
  const cleaned = [];
  let prevKept = null;
  let sameStreak = 0;

  for (const rec of rawRecords) {
    const reason = classifyBlacklistReason(rec, { ownerQQ, allowedPrivateSet });
    if (reason) {
      blacklistStats[reason] = (blacklistStats[reason] ?? 0) + 1;
      continue;
    }
    if (isBurstRepeat(prevKept, rec)) {
      sameStreak += 1;
      if (sameStreak >= 2) {
        blacklistStats.repeat_spam += 1;
        continue;
      }
    } else {
      sameStreak = 0;
    }
    prevKept = rec;
    cleaned.push(rec);
  }

  const ownerKey = ownerQQ ? `private:${ownerQQ}` : '';
  const knownMessageIds = new Set();
  const messageScopes = new Map();
  for (const rec of cleaned) {
    if (rec.messageId) {
      knownMessageIds.add(String(rec.messageId));
      messageScopes.set(String(rec.messageId), String(rec.conversationKey || ''));
    }
  }

  const chatTotal = Math.max(0, Number(budgets.chatTotalMaxTokens) || 0);
  const nonOwnerBudget = Math.floor(chatTotal * (1 - ownerCap));

  // ── Tier P：其他白名单私聊（按会话分段，带 key 与对方称呼）────────────────
  const privByKey = new Map();
  for (const rec of cleaned) {
    if (rec.kind !== 'private' || rec.conversationKey === ownerKey) continue;
    const arr = privByKey.get(rec.conversationKey) ?? [];
    arr.push(rec);
    privByKey.set(rec.conversationKey, arr);
  }
  const privConvs = [...privByKey.entries()]
    .map(([key, arr]) => ({ key, arr, lastTs: arr[arr.length - 1].ts }))
    .sort((a, b) => b.lastTs - a.lastTs);
  const tierPBudget = Math.floor(nonOwnerBudget * Math.max(0, Math.min(1, Number(budgets.otherPrivateShare) || 0)));
  const tierPBlocks = [];
  let tierPTokens = 0;
  let tierPLineCount = 0;
  const perConv = privConvs.length ? Math.max(220, Math.floor(tierPBudget / privConvs.length)) : 0;
  const peopleNames = loadPeopleNames(namesFile);
  for (const conv of privConvs) {
    const remaining = tierPBudget - tierPTokens;
    if (remaining < 60) break;
    const peerName = peerDisplayName(conv.arr, conv.key, peopleNames);
    const header = `-- ${conv.key} 私聊（对方：${peerName}）--`;
    const cap = Math.min(perConv, remaining);
    let used = estimateTokens(header) + 1;
    const picked = [];
    for (let i = conv.arr.length - 1; i >= 0; i -= 1) {
      const line = formatLine(conv.arr[i], { ownerQQ, nameOverride: peerName });
      const cost = estimateTokens(line) + 1;
      if (used + cost > cap) break;
      picked.unshift(line);
      used += cost;
    }
    if (!picked.length) continue;
    tierPBlocks.push([header, ...picked].join('\n'));
    tierPTokens += used;
    tierPLineCount += picked.length;
  }

  // ── 群聊：Tier 1 / Tier 2 / Tier 3 分享剩余的非主人预算 ─────────────────────
  const groupBudget = Math.max(0, nonOwnerBudget - tierPTokens);
  const tier1Budget = Math.floor(groupBudget * 0.6);
  const tier2Budget = Math.floor(groupBudget * 0.2);

  // Tier 1：群聊核心窗口（@Denia 或 Denia 发言的前后 3 条，合并重叠窗口，按时间倒序优先最近热点）
  const byGroup = new Map();
  for (const rec of cleaned) {
    if (rec.kind !== 'group') continue;
    const arr = byGroup.get(rec.conversationKey) ?? [];
    arr.push(rec);
    byGroup.set(rec.conversationKey, arr);
  }
  const tier1UsedMsgKeys = new Set();
  const tier1Windows = [];
  for (const [gkey, arr] of byGroup.entries()) {
    const ranges = [];
    for (let i = 0; i < arr.length; i += 1) {
      const r = arr[i];
      if (r.isSelf === true || DENIA_MENTION_RE.test(r.text || '')) {
        const s = Math.max(0, i - 3);
        const e = Math.min(arr.length - 1, i + 3);
        if (ranges.length && s <= ranges[ranges.length - 1][1] + 1) {
          ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
        } else {
          ranges.push([s, e]);
        }
      }
    }
    for (const [s, e] of ranges) {
      const slice = arr.slice(s, e + 1);
      tier1Windows.push({ key: gkey, lastTs: slice[slice.length - 1].ts, slice });
    }
  }
  tier1Windows.sort((a, b) => b.lastTs - a.lastTs);

  const tier1Lines = [];
  let tier1Tokens = 0;
  for (const win of tier1Windows) {
    const header = `-- ${win.key} 窗口 --`;
    const body = win.slice.map((r) => formatLine(r, { ownerQQ }));
    const block = [header, ...body].join('\n');
    const cost = estimateTokens(block) + 1;
    if (tier1Tokens + cost <= tier1Budget) {
      tier1Lines.unshift(block);
      tier1Tokens += cost;
      for (const r of win.slice) tier1UsedMsgKeys.add(`${r.conversationKey}|${r.messageId || r.ts}`);
    }
  }

  // Tier 2：群聊收尾摘要（只取最近 36h 的 closure summary，不取原文流）
  const socialData = readJsonSafe(socialFile, {});
  const closureEntries = [];
  for (const [ckey, st] of Object.entries(socialData?.conversations || {})) {
    const cl = st?.closure;
    if (!cl || !cl.summary) continue;
    if (m4.unreadable()) continue;
    if (m4.hasEntries() && (m4.isTextHidden(String(cl.summary), ckey) || (cl.nextOpening && m4.isTextHidden(String(cl.nextOpening), ckey)))) continue;
    const at = Number(cl.at);
    if (!Number.isFinite(at) || at < nowMs - 36 * 3600_000 || at > nowMs) continue;
    if (ckey.startsWith('group:')) {
      closureEntries.push({ key: ckey, at, summary: String(cl.summary), nextOpening: String(cl.nextOpening || '') });
    }
  }
  closureEntries.sort((a, b) => b.at - a.at);
  const tier2Lines = [];
  let tier2Tokens = 0;
  for (const item of closureEntries) {
    const line = `- [${formatClock(item.at)} ${item.key}] ${cleanMessageText(item.summary, 200)}${item.nextOpening ? `（待续：${cleanMessageText(item.nextOpening, 60)}）` : ''}`;
    const cost = estimateTokens(line) + 1;
    if (tier2Tokens + cost <= tier2Budget + Math.max(0, tier1Budget - tier1Tokens)) {
      tier2Lines.push(line);
      tier2Tokens += cost;
    }
  }

  // Tier 3：未被 Tier 1 覆盖的群聊等距背景抽样（私聊已在 Tier P）
  const tier3Budget = Math.max(0, groupBudget - tier1Tokens - tier2Tokens);
  const bgPool = cleaned.filter((r) => r.kind === 'group'
    && !tier1UsedMsgKeys.has(`${r.conversationKey}|${r.messageId || r.ts}`));
  const tier3Lines = [];
  let tier3Tokens = 0;
  if (bgPool.length && tier3Budget > 40) {
    const maxSample = 20;
    const step = Math.max(1, Math.floor(bgPool.length / maxSample));
    for (let i = 0; i < bgPool.length && tier3Lines.length < maxSample; i += step) {
      const line = formatLine(bgPool[i], { ownerQQ, includeKey: true });
      const cost = estimateTokens(line) + 1;
      if (tier3Tokens + cost <= tier3Budget) {
        tier3Lines.push(line);
        tier3Tokens += cost;
      }
    }
  }

  const otherParts = [];
  if (tierPBlocks.length) otherParts.push('[Tier P 和其他人的私聊（每段只属于该会话）]', ...tierPBlocks, '');
  if (tier1Lines.length) otherParts.push('[Tier 1 群聊核心窗口]', ...tier1Lines, '');
  if (tier2Lines.length) otherParts.push('[Tier 2 群聊话题收尾摘要]', ...tier2Lines, '');
  if (tier3Lines.length) otherParts.push('[Tier 3 群聊等距背景抽样]', ...tier3Lines);
  let otherTiersPromptBlock = otherParts.join('\n').trim();
  if (estimateTokens(otherTiersPromptBlock) > nonOwnerBudget) {
    otherTiersPromptBlock = trimToTokenBudget(otherTiersPromptBlock, nonOwnerBudget);
  }
  const otherTiersTokens = estimateTokens(otherTiersPromptBlock);

  // ── Tier 0：主人私聊（双方都算）占所有对话材料 <= ownerCap ─────────────────
  const tier0All = ownerKey ? cleaned.filter((r) => r.conversationKey === ownerKey) : [];
  const ownerBudget = Math.max(0, Math.min(
    Math.floor(chatTotal * ownerCap),
    Number(budgets.tier0MaxTokens) || Infinity,
    Math.floor(otherTiersTokens * ownerCap / (1 - ownerCap)),
  ));
  const headerTemplate = `[近 24h 主人私聊（按「主人相关不超过 ${Math.round(ownerCap * 100)}%」保留 0000/0000 条，优先明确交代）]`;
  const headerCost = estimateTokens(headerTemplate) + 1;
  const ownerSel = selectOwnerLines(tier0All, Math.max(0, ownerBudget - headerCost), { ownerQQ });
  let tier0PromptBlock = '';
  if (ownerSel.lines.length) {
    tier0PromptBlock = [
      `[近 24h 主人私聊（按「主人相关不超过 ${Math.round(ownerCap * 100)}%」保留 ${ownerSel.lines.length}/${tier0All.length} 条，优先明确交代）]`,
      ...ownerSel.lines,
    ].join('\n');
  }
  const tier0Tokens = estimateTokens(tier0PromptBlock);
  const tier0Omitted = tier0All.length - ownerSel.lines.length;

  // ── 日记 + 非隔离 Notes 变更 + 现有结构化专卡键（≤ 1,500 tokens）────────────
  const diaryParts = [];
  const entriesRes = listEntries(resolveDiaryRoot(diaryRoot), { limit: 6 });
  const recentEntries = (entriesRes?.entries || []).filter((e) => {
    const ts = Date.parse(e.createdAt || '');
    return Number.isFinite(ts) && ts >= nowMs - 48 * 3600_000;
  }).slice(0, 2);

  for (const meta of recentEntries) {
    const full = readEntry(resolveDiaryRoot(diaryRoot), { id: meta.id });
    let body = full?.entry?.body || full?.body || '';
    if (!full?.ok || !body) continue;
    if (m4.unreadable()) continue;
    if (m4.hasEntries()) {
      body = String(body).split(/\r?\n/).filter((line) => m4.safeLine(line) !== '').join('\n');
      if (!body.trim()) continue;
    }
    const topics = Array.isArray(meta.topics) && meta.topics.length ? ` 主题:${meta.topics.join('/')}` : '';
    diaryParts.push(`[日记 ${meta.date} ${meta.time}${topics}]\n${cleanMessageText(body, 420)}`);
  }

  const notesSeen = new Set();
  const notesInventory = [];
  const noteBriefs = [];
  for (const dir of notesDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    const collectDir = (sub = '') => {
      const absDir = sub ? path.join(dir, sub) : dir;
      let dirents = [];
      try { dirents = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
      for (const d of dirents) {
        const rel = sub ? `${sub}/${d.name}` : d.name;
        if (isProtectedDreamOrAuditNote(rel)) continue;
        const abs = path.join(absDir, d.name);
        if (d.isDirectory()) {
          if (rel === 'schedule' || rel === 'cards' || rel === 'research') collectDir(rel);
          continue;
        }
        if (!d.isFile() || !d.name.endsWith('.md')) continue;
        if (notesSeen.has(rel)) continue;
        notesSeen.add(rel);
        try {
          const st = fs.statSync(abs);
          notesInventory.push({ rel, path: abs, mtimeMs: st.mtimeMs, size: st.size });
          if (st.mtimeMs >= nowMs - 48 * 3600_000) {
            const brief = extractNoteBrief(abs, rel, st.mtimeMs, m4);
            if (brief) noteBriefs.push({ mtimeMs: st.mtimeMs, brief });
          }
        } catch {}
      }
    };
    collectDir('');
  }
  noteBriefs.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const existingStructuredKeys = [];
  if (memoryCardPath) {
    const card = m4.unreadable() ? null : readJsonSafe(memoryCardPath, null);
    for (const r of card?.records || []) {
      if (m4.hasEntries()) {
        const at = Date.parse(String(r.createdAt ?? '')) || Number(r.at) || 0;
        if (m4({ key: r.conversationKey || '', messageId: r.messageId || r.message_id || '', at, text: String(r.text ?? r.title ?? '') })) continue;
      }
      if (r?.key && !r.superseded && !r.supersededBy) {
        existingStructuredKeys.push({
          key: String(r.key),
          effectiveFrom: String(r.effectiveFrom || ''),
          cardPath: String(r.cardPath || ''),
          recordId: String(r.id || ''),
          pointerText: String(r.pointerText || r.text || ''),
        });
      }
    }
  }

  let diaryText = diaryParts.join('\n\n');
  if (estimateTokens(diaryText) > budgets.diaryReserveTokens) {
    diaryText = trimToTokenBudget(diaryText, budgets.diaryReserveTokens);
  }
  const diaryNotesLines = [];
  if (diaryText) diaryNotesLines.push(diaryText, '');
  if (noteBriefs.length) {
    diaryNotesLines.push('[近 48h Notes 变更与专卡摘要（已排除 notes/dream/）]');
    for (const n of noteBriefs.slice(0, 8)) diaryNotesLines.push(n.brief);
    diaryNotesLines.push('');
  }
  if (existingStructuredKeys.length) {
    diaryNotesLines.push('[现有结构化专卡 Key 清单（替换语义基准）]');
    for (const sk of existingStructuredKeys) {
      diaryNotesLines.push(`- key=${sk.key} | effectiveFrom=${sk.effectiveFrom || '未标注'} | ${sk.pointerText}`);
    }
  }
  let diaryNotesPromptBlock = diaryNotesLines.join('\n').trim();
  if (estimateTokens(diaryNotesPromptBlock) > budgets.diaryNotesMaxTokens) {
    diaryNotesPromptBlock = trimToTokenBudget(diaryNotesPromptBlock, budgets.diaryNotesMaxTokens);
  }
  const diaryNotesTokens = estimateTokens(diaryNotesPromptBlock);
  const resolvedScopedDir = scopedNotesDir || (notesDirs[0] ? path.join(notesDirs[0], 'dream', 'scoped') : '');
  const ownerScopeKey = ownerQQ ? `private:${ownerQQ}` : '';
  const activeNonOwnerScopes = [...new Set([...messageScopes.values()].filter((k) => k && k !== ownerScopeKey))];
  const scopedNotesPromptBlock = resolvedScopedDir ? buildDreamScopedReadbackBlock({
    scopedDir: resolvedScopedDir,
    scopeKeys: activeNonOwnerScopes,
    includeSelf: true,
    maxLinesPerScope: 10,
    maxChars: 900,
    ...m4Opts,
  }) : '';
  const scopedNotesTokens = estimateTokens(scopedNotesPromptBlock);

  const chatTokens = tier0Tokens + otherTiersTokens;
  return {
    cycleDate,
    windowFromIso: new Date(sinceMs).toISOString(),
    windowToIso: new Date(nowMs).toISOString(),
    budgets,
    stats: {
      rawCount: rawRecords.length,
      cleanedCount: cleaned.length,
      blacklistStats,
      tier0Total: tier0All.length,
      tier0KeptFull: ownerSel.lines.length,
      tier0OverflowIndex: 0,
      tier0DroppedCompletely: tier0Omitted,
      tierPConversations: tierPBlocks.length,
      tierPLines: tierPLineCount,
      tier1Windows: tier1Windows.length,
      tier2Closures: tier2Lines.length,
      tier3Samples: tier3Lines.length,
      ownerShareCap: ownerCap,
      ownerShare: chatTokens > 0 ? Math.round((tier0Tokens / chatTokens) * 1000) / 1000 : 0,
      recentDiaries: recentEntries.length,
      recentNotes: noteBriefs.length,
      knownMessageIdCount: knownMessageIds.size,
    },
    tokenUsage: {
      tier0Tokens,
      otherTiersTokens,
      otherPrivateTokens: tierPTokens,
      chatTokens,
      diaryNotesTokens,
      scopedNotesTokens,
      totalDataTokens: chatTokens + diaryNotesTokens + scopedNotesTokens,
    },
    tier0PromptBlock,
    otherTiersPromptBlock,
    diaryNotesPromptBlock,
    scopedNotesPromptBlock,
    existingStructuredKeys,
    knownMessageIds,
    messageScopes,
    notesInventory,
  };
}
