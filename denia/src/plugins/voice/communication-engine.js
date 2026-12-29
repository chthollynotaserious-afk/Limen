// Communication Behavior Engine — 交流方式决策（纯逻辑）。
//
// 目标：让 Denia 在 QQ 聊天和桌宠里自己判断“这次用文字还是开口”，
// 但默认以文字为主，语音只是低频、受控、可解释的例外。
//
// 这个模块不发送任何消息、不合成音频、不写磁盘：
// 输入上下文 → 输出 { modality, reason, reasons[], ... }，由 communication-service.js
// 负责执行、失败回退和日志。纯函数也方便用固定 rng/clock 做回归测试。
//
// 关键约束：
// - 软目标不是“每 N 条切一次”：比例 + 冷却 + 内容适合度 + 随机抖动共同决定。
// - 免打扰期间自动语音一律不发；明确请求默认也不破例。
// - 权限 / TTS 可用性 / 通道开关任意一项不满足，都回退 TEXT 并说明原因。

import { isDndActive, voicePermissionGranted } from './communication-config.js';

export const MODALITY = Object.freeze({
  TEXT: 'TEXT',
  QQ_VOICE: 'QQ_VOICE',
  DESKTOP_VOICE: 'DESKTOP_VOICE',
});

export const REASON = Object.freeze({
  ENGINE_DISABLED: 'engine_disabled',
  CHANNEL_DISABLED: 'channel_disabled',
  TEXT_EMPTY: 'text_empty',
  DND_ACTIVE: 'dnd_active',
  EXPLICIT_VOICE: 'explicit_voice_requested',
  EXPLICIT_BLOCKED_DND: 'explicit_blocked_dnd',
  EXPLICIT_BLOCKED_PERMISSION: 'explicit_blocked_permission',
  EXPLICIT_BLOCKED_TTS: 'explicit_blocked_tts',
  EXPLICIT_BLOCKED_HOURLY: 'explicit_blocked_hourly',
  FRIEND_PREFERS_TEXT: 'friend_prefers_text',
  PERMISSION_DENIED: 'permission_denied',
  TTS_UNAVAILABLE: 'tts_unavailable',
  ADAPTER_UNAVAILABLE: 'adapter_unavailable',
  TEXT_TOO_LONG: 'text_too_long',
  TEXT_TOO_SHORT: 'text_too_short',
  CONTAINS_LINK: 'contains_link',
  CONTAINS_CODE: 'contains_code',
  MULTI_PARAGRAPH: 'multi_paragraph',
  STRUCTURED_TEXT: 'structured_text',
  VOICE_RATIO_REACHED: 'voice_ratio_reached',
  HOURLY_LIMIT: 'hourly_limit',
  MIN_GAP: 'min_gap',
  RANDOM_TEXT: 'random_text',
  VOICE_SELECTED: 'voice_selected',
});

const EMOTION_RE = /(想你|想我|晚安|早安|午安|抱抱|喜欢你|爱你|开心|难过|委屈|害怕|孤单|累|哭|笑|生气|心疼|舍不得|加油|辛苦了|想听|在吗|陪我)/;
const LINK_RE = /(https?:\/\/|www\.|qq\.com\/|\.com\/|b23\.tv|BV[0-9A-Za-z]{10})/;
const CODE_RE = /(```|`[^`\n]+`|function\s|const\s|=>|<\/?[a-z][^>]*>)/i;
const LIST_RE = /^\s*(?:[-*•·]|\d+[.、)）])\s+/m;
const NEGATION_RE = /(别|不要|不用|不许|甭|不想|别发|不要发|不用发)(?:用|发|说|来)?(?:语音|声音)/;

/**
 * 从文字里判断“是否明确要求语音”。
 * 只在用户自己的消息上调用；否定句（“别发语音”）不算。
 */
export function detectVoiceRequest(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return false;
  if (NEGATION_RE.test(raw)) return false;
  return /(发?语音|语音回复|用语音|说句话|说句|念给我听|读给我听|想听你的?声音|用声音|开麦|唱首歌|唱一句)/.test(raw);
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function historyWindow(history, size) {
  const decisions = Array.isArray(history?.decisions) ? history.decisions : [];
  return decisions
    .filter((item) => item && typeof item === 'object' && Number.isFinite(Number(item.at)))
    .slice(-size);
}

function voiceTimestamps(history) {
  const fromDecisions = (Array.isArray(history?.decisions) ? history.decisions : [])
    .filter((item) => item && (item.modality === MODALITY.QQ_VOICE || item.modality === MODALITY.DESKTOP_VOICE))
    .map((item) => Number(item.at))
    .filter((at) => Number.isFinite(at));
  const extra = Array.isArray(history?.voiceAt) ? history.voiceAt.map(Number).filter((at) => Number.isFinite(at)) : [];
  // 同一条语音可能同时出现在 decisions 和 voiceAt 里；按时间戳去重，避免每小时上限被双算。
  return [...new Set([...fromDecisions, ...extra])];
}

function assessSuitability(text, { channel, kind, config }) {
  const notes = [];
  let score = 0.5;
  const value = String(text ?? '').trim();
  if (!value) return { ok: false, score: 0, code: REASON.TEXT_EMPTY, notes: ['没有可念的内容'] };
  if (value.length < config.limits.minChars) {
    return { ok: false, score: 0, code: REASON.TEXT_TOO_SHORT, notes: [`太短（${value.length} 字）`] };
  }
  if (value.length > config.limits.maxChars) {
    return { ok: false, score: 0, code: REASON.TEXT_TOO_LONG, notes: [`太长（${value.length} > ${config.limits.maxChars} 字）`] };
  }
  if (LINK_RE.test(value)) {
    return { ok: false, score: 0, code: REASON.CONTAINS_LINK, notes: ['包含链接，念出来没有意义'] };
  }
  if (CODE_RE.test(value)) {
    return { ok: false, score: 0, code: REASON.CONTAINS_CODE, notes: ['包含代码/标记，不适合念'] };
  }
  if (value.split(/\n+/).filter((line) => line.trim()).length >= 3) {
    return { ok: false, score: 0, code: REASON.MULTI_PARAGRAPH, notes: ['多段长文'] };
  }
  if (LIST_RE.test(value)) {
    return { ok: false, score: 0, code: REASON.STRUCTURED_TEXT, notes: ['列表/条目式内容'] };
  }

  if (value.length >= 6 && value.length <= 50) { score += 0.15; notes.push('长度适中'); }
  if (EMOTION_RE.test(value)) { score += 0.2; notes.push('带情绪/关系性表达'); }
  if (/[？?]/.test(value)) { score += 0.05; notes.push('问句'); }
  if (channel === 'desktop') { score += 0.1; notes.push('桌面场景'); }
  if (kind === 'proactive') { score -= 0.1; notes.push('主动消息更克制'); }
  return { ok: true, score: clamp(score, 0, 1), code: '', notes };
}

function rateDetail(history, config, now, kind) {
  const window = historyWindow(history, config.voiceRatio.window);
  const total = window.length;
  const voiceCount = window.filter((item) => item.modality === MODALITY.QQ_VOICE || item.modality === MODALITY.DESKTOP_VOICE).length;
  const ratio = total ? voiceCount / total : 0;
  const target = kind === 'proactive' ? config.voiceRatio.proactive : config.voiceRatio.reply;
  const gapMs = kind === 'proactive' ? config.limits.minGapMs : Math.round(config.limits.minGapMs / 2);
  const allVoiceAt = voiceTimestamps(history);
  const lastVoiceAt = Math.max(0, ...allVoiceAt);
  const hourCount = allVoiceAt.filter((at) => now - at < 3600000 && at <= now).length;
  return {
    total,
    voiceCount,
    ratio,
    target,
    gapMs,
    lastVoiceAt,
    gapOk: !lastVoiceAt || now - lastVoiceAt >= gapMs,
    hourCount,
    hourlyOk: hourCount < config.limits.maxPerHour,
    // 冷战启动时不要用 0/0 误判“比例已达标”。
    ratioOk: total < 4 || ratio < target,
  };
}

/**
 * 核心决策。
 *
 * @param {object} input
 * @param {object} input.config         normalizeCommunicationConfig() 的结果
 * @param {string} [input.text]         本次准备发送的内容
 * @param {'qq'|'desktop'} [input.channel]
 * @param {'reply'|'proactive'} [input.kind]
 * @param {number} [input.now]
 * @param {boolean} [input.isOwner]
 * @param {string} [input.peerId]
 * @param {boolean} [input.explicitVoice] 调用方已知的明确请求（也可由 detectVoiceRequest 推断）
 * @param {object} [input.availability]  { qqVoice, desktopVoice, tts }
 * @param {object} [input.dnd]           { active, reason }；不传则按 config.dnd + now 判断
 * @param {object} [input.history]       { decisions:[{modality,at,kind}], voiceAt:[] }
 * @param {'voice'|'text'|null} [input.friendPreference]
 * @param {() => number} [input.rng]
 */
export function decideCommunication(input = {}) {
  const config = input.config;
  if (!config || typeof config !== 'object') throw new Error('decideCommunication 需要 config');
  const text = String(input.text ?? '').trim();
  const channel = input.channel === 'desktop' ? 'desktop' : 'qq';
  const kind = input.kind === 'proactive' ? 'proactive' : 'reply';
  const now = num(input.now, Date.now());
  const isOwner = input.isOwner === true;
  const peerId = String(input.peerId ?? '').trim();
  const availability = { qqVoice: true, desktopVoice: true, tts: true, ...(input.availability ?? {}) };
  const history = input.history ?? {};
  const rng = typeof input.rng === 'function' ? input.rng : Math.random;

  const reasons = [];
  const add = (code, note) => { reasons.push({ code, note }); };
  const textResult = (code, note, extra = {}) => finalize(MODALITY.TEXT, code, note, extra);
  const voiceModality = channel === 'desktop' ? MODALITY.DESKTOP_VOICE : MODALITY.QQ_VOICE;

  const dnd = input.dnd && typeof input.dnd === 'object'
    ? { active: input.dnd.active === true, reason: String(input.dnd.reason || '免打扰') }
    : (input.dnd === false
        ? { active: false, reason: '' }
        : { active: isDndActive(now, config.dnd), reason: '夜间免打扰' });

  function finalize(modality, code, note, extra = {}) {
    if (code && !reasons.some((item) => item.code === code)) add(code, note);
    return {
      ok: true,
      modality,
      channel,
      kind,
      reason: code || '',
      reasons,
      explicit: false,
      voiceChannel: channel === 'desktop' ? 'desktop' : 'qq',
      ...extra,
    };
  }

  // 1) 总闸 / 通道开关 / 空内容。
  if (!config.enabled) return textResult(REASON.ENGINE_DISABLED, '交流方式引擎未启用，全部走文字', { explicit: false });
  if (channel === 'desktop' && !config.channels.desktop) return textResult(REASON.CHANNEL_DISABLED, '桌面语音通道未启用');
  if (channel === 'qq' && !config.channels.qq) return textResult(REASON.CHANNEL_DISABLED, 'QQ 语音通道未启用');
  if (!text) return textResult(REASON.TEXT_EMPTY, '没有内容，不合成语音');

  // 2) 明确请求识别（调用方可以覆盖）。
  // explicitRequest 关闭时，连调用方传来的 explicitVoice 也不生效（配置优先）。
  const explicit = config.explicitRequest
    && (typeof input.explicitVoice==='boolean' ? input.explicitVoice : detectVoiceRequest(text));
  const preassess = assessSuitability(text, { channel, kind, config });
  const rate = rateDetail(history, config, now, kind);

  const permissionOk = voicePermissionGranted(config, channel, { isOwner, peerId });
  const ttsOk = availability.tts !== false && config.tts.enabled === true && config.tts.provider !== 'none';
  const adapterOk = channel === 'desktop' ? availability.desktopVoice !== false : availability.qqVoice !== false;

  const denied = (code, note) => {
    add('permission_ok', permissionOk ? '有权限' : '无权限');
    add('tts_ok', ttsOk ? 'TTS 可用' : 'TTS 不可用');
    add('adapter_ok', adapterOk ? '适配器可用' : '适配器不可用');
    return textResult(code, note, { explicit, suitability: preassess, frequency: rate });
  };

  // 3) 免打扰：连明确请求默认也不破例。
  if (dnd.active) {
    if (!explicit) return textResult(REASON.DND_ACTIVE, `免打扰中（${dnd.reason}），不自动发语音`, { explicit, suitability: preassess, frequency: rate });
    if (!config.dnd.allowExplicit) return textResult(REASON.EXPLICIT_BLOCKED_DND, '免打扰中，即使明确要求也保持文字', { explicit, suitability: preassess, frequency: rate });
  }

  // 4) 明确请求：权限/可用性满足时优先，绕过软比例和冷却，但仍受每小时硬上限约束。
  if (explicit) {
    if (!permissionOk) return denied(REASON.EXPLICIT_BLOCKED_PERMISSION, '明确要求语音，但当前身份没有语音权限');
    if (!ttsOk) return denied(REASON.EXPLICIT_BLOCKED_TTS, '明确要求语音，但 TTS 不可用，回退文字');
    if (!adapterOk) return denied(REASON.ADAPTER_UNAVAILABLE, '明确要求语音，但语音通道不可用');
    if (!preassess.ok && preassess.code !== REASON.TEXT_TOO_LONG) {
      return textResult(preassess.code, preassess.notes[0] || '内容不适合语音', { explicit, suitability: preassess, frequency: rate });
    }
    if (!rate.hourlyOk) return textResult(REASON.EXPLICIT_BLOCKED_HOURLY, `本小时语音已达上限（${config.limits.maxPerHour}）`, { explicit, suitability: preassess, frequency: rate });
    add(REASON.EXPLICIT_VOICE, '用户明确要求语音，授权且可用');
    return finalize(voiceModality, REASON.EXPLICIT_VOICE, '明确请求优先', {
      explicit: true,
      suitability: preassess,
      frequency: rate,
      probability: 1,
    });
  }

  // 5) 自动语音的硬门槛：好友偏好 > 权限 > TTS > 通道 > 内容 > 频率。
  if (input.friendPreference === 'text') return textResult(REASON.FRIEND_PREFERS_TEXT, '对方偏好文字，不主动发语音', { suitability: preassess, frequency: rate });
  if (!permissionOk) return denied(REASON.PERMISSION_DENIED, '当前身份没有语音权限');
  if (!ttsOk) return denied(REASON.TTS_UNAVAILABLE, 'TTS 不可用，回退文字');
  if (!adapterOk) return denied(REASON.ADAPTER_UNAVAILABLE, '语音通道不可用，回退文字');
  if (!preassess.ok) return textResult(preassess.code, preassess.notes[0] || '内容不适合语音', { suitability: preassess, frequency: rate });

  // 6) 频率：软比例 + 最短间隔 + 每小时上限。
  const ratioBlocked = config.textFirst && !rate.ratioOk && rate.total >= 4;
  if (ratioBlocked) return textResult(REASON.VOICE_RATIO_REACHED, `最近 ${rate.total} 次里语音 ${rate.voiceCount} 次，已达软目标 ${(rate.target * 100).toFixed(0)}%`, { suitability: preassess, frequency: rate });
  if (!rate.hourlyOk) return textResult(REASON.HOURLY_LIMIT, `本小时语音已达上限（${config.limits.maxPerHour}）`, { suitability: preassess, frequency: rate });
  if (!rate.gapOk) return textResult(REASON.MIN_GAP, '距上次语音太近，保持文字', { suitability: preassess, frequency: rate });

  // 7) 概率：目标比例 × 适合度 × 剩余额度；不是固定轮换。
  const headroom = config.textFirst ? clamp(1 - rate.ratio, 0, 1.5) : 1;
  const probability = clamp(rate.target * (0.4 + preassess.score) * headroom, 0, 0.35);
  const roll = clamp(num(rng(), 0.5), 0, 1);
  if (roll < probability) {
    return finalize(voiceModality, REASON.VOICE_SELECTED, '概率与适合度满足，选择语音', {
      explicit: false,
      suitability: preassess,
      frequency: rate,
      probability,
      roll,
    });
  }
  return finalize(MODALITY.TEXT, REASON.RANDOM_TEXT, '这次仍是文字（软目标内随机保持文字）', {
    explicit: false,
    suitability: preassess,
    frequency: rate,
    probability,
    roll,
  });
}
