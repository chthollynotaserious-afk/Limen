// 交流方式（Communication Behavior Engine）配置归一化。
//
// 设计原则：
// - 默认关闭、默认 dry-run：没显式打开之前，行为与接入前完全一致（全部文字）。
// - 所有开关都可以独立启停：引擎总闸 / QQ 语音 / 桌面语音 / TTS / 免打扰。
// - 这里只做纯数据归一化，不读文件、不发网络请求、不产生副作用，方便单测。

export const DEFAULT_COMMUNICATION_CONFIG = Object.freeze({
  // 引擎总闸。false = 永远 TEXT，连决策跳跃都不做。
  enabled: false,
  // 只做决策与日志，不真正发语音。真实发送必须另外授权。
  dryRun: true,
  // 文字优先：即使引擎打开，语音也只是软目标下的小比例。
  textFirst: true,
  // 每个通道独立启停。
  channels: { qq: true, desktop: true },
  // 用户明确要求语音时是否优先。
  explicitRequest: true,
  // 软目标比例（不是固定轮换，只是概率上限的锚点）。
  voiceRatio: { reply: 0.12, proactive: 0.04, window: 20 },
  // 硬限制。
  limits: { minGapMs: 10 * 60 * 1000, maxPerHour: 3, minChars: 2, maxChars: 90 },
  // 免打扰：默认 23:00–08:00，自动语音一律不发；明确请求默认也不破例。
  dnd: { enabled: true, start: '23:00', end: '08:00', allowExplicit: false, timezoneOffsetMinutes: null },
  // 谁能触发语音：owner / anyone / list（list 用 members）。
  permissions: { qqVoice: 'owner', desktopVoice: 'owner', members: [] },
  // TTS 只决定“能不能合成”，真实 provider 在 service 里注入。
  tts: { provider: 'mock', enabled: false, timeoutMs: 15000, maxChars: 120 },
  // 播放队列：桌面端打断/取消/超时。
  playback: { timeoutMs: 30000, queueLimit: 5 },
  // 决策与发送日志：默认不记录正文，只记录长度、原因和结果。
  logging: { enabled: true, file: 'state/communication-log.jsonl' },
});

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function oneOf(value, allowed, fallback) {
  const s = String(value ?? '').trim();
  return allowed.includes(s) ? s : fallback;
}

/** "23:00" → 1380；非法返回 null。 */
export function parseClockMinutes(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function normalizeClock(value, fallback) {
  return parseClockMinutes(value) == null ? fallback : String(value).trim();
}

function normalizeMembers(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => String(item ?? '').trim()).filter((item) => /^\d+$/.test(item)))].slice(0, 200);
}

export function normalizeCommunicationConfig(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const d = DEFAULT_COMMUNICATION_CONFIG;
  const channels = src.channels && typeof src.channels === 'object' ? src.channels : {};
  const ratio = src.voiceRatio && typeof src.voiceRatio === 'object' ? src.voiceRatio : {};
  const limits = src.limits && typeof src.limits === 'object' ? src.limits : {};
  const dnd = src.dnd && typeof src.dnd === 'object' ? src.dnd : {};
  const permissions = src.permissions && typeof src.permissions === 'object' ? src.permissions : {};
  const tts = src.tts && typeof src.tts === 'object' ? src.tts : {};
  const playback = src.playback && typeof src.playback === 'object' ? src.playback : {};
  const logging = src.logging && typeof src.logging === 'object' ? src.logging : {};

  const maxChars = clampNumber(limits.maxChars, d.limits.maxChars, 10, 300);
  return {
    enabled: bool(src.enabled, d.enabled),
    dryRun: bool(src.dryRun, d.dryRun),
    textFirst: bool(src.textFirst, d.textFirst),
    channels: {
      qq: bool(channels.qq, d.channels.qq),
      desktop: bool(channels.desktop, d.channels.desktop),
    },
    explicitRequest: bool(src.explicitRequest, d.explicitRequest),
    voiceRatio: {
      reply: clampNumber(ratio.reply, d.voiceRatio.reply, 0, 0.8),
      proactive: clampNumber(ratio.proactive, d.voiceRatio.proactive, 0, 0.5),
      window: Math.round(clampNumber(ratio.window, d.voiceRatio.window, 6, 100)),
    },
    limits: {
      minGapMs: Math.round(clampNumber(limits.minGapMs, d.limits.minGapMs, 0, 24 * 3600 * 1000)),
      maxPerHour: Math.round(clampNumber(limits.maxPerHour, d.limits.maxPerHour, 1, 30)),
      minChars: Math.round(clampNumber(limits.minChars, d.limits.minChars, 1, 20)),
      maxChars,
    },
    dnd: {
      enabled: bool(dnd.enabled, d.dnd.enabled),
      start: normalizeClock(dnd.start, d.dnd.start),
      end: normalizeClock(dnd.end, d.dnd.end),
      allowExplicit: bool(dnd.allowExplicit, d.dnd.allowExplicit),
      timezoneOffsetMinutes: dnd.timezoneOffsetMinutes != null && Number.isFinite(Number(dnd.timezoneOffsetMinutes))
        ? Math.round(clampNumber(dnd.timezoneOffsetMinutes, 0, -12 * 60, 14 * 60))
        : null,
    },
    permissions: {
      qqVoice: oneOf(permissions.qqVoice, ['owner', 'anyone', 'list'], d.permissions.qqVoice),
      desktopVoice: oneOf(permissions.desktopVoice, ['owner', 'anyone', 'list'], d.permissions.desktopVoice),
      members: normalizeMembers(permissions.members),
    },
    tts: {
      provider: oneOf(tts.provider, ['mock', 'cosyvoice', 'none'], d.tts.provider),
      enabled: bool(tts.enabled, d.tts.enabled),
      timeoutMs: Math.round(clampNumber(tts.timeoutMs, d.tts.timeoutMs, 1000, 180000)),
      maxChars: Math.round(clampNumber(tts.maxChars, d.tts.maxChars, 10, 300)),
    },
    playback: {
      timeoutMs: Math.round(clampNumber(playback.timeoutMs, d.playback.timeoutMs, 500, 300000)),
      queueLimit: Math.round(clampNumber(playback.queueLimit, d.playback.queueLimit, 1, 50)),
    },
    logging: {
      enabled: bool(logging.enabled, d.logging.enabled),
      file: String(logging.file || d.logging.file),
    },
  };
}

/**
 * 免打扰是否生效。支持跨午夜（23:00–08:00）。
 * 传入固定 now 方便测试；时区默认用本机本地时间。
 */
export function isDndActive(now, dnd) {
  if (!dnd?.enabled) return false;
  const start = parseClockMinutes(dnd.start);
  const end = parseClockMinutes(dnd.end);
  if (start == null || end == null || start === end) return false;
  const offset = Number.isFinite(dnd.timezoneOffsetMinutes) ? dnd.timezoneOffsetMinutes : null;
  let minutes;
  if (offset == null) {
    const d = new Date(now);
    minutes = d.getHours() * 60 + d.getMinutes();
  } else {
    const d = new Date(now + offset * 60000);
    minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
  }
  if (start < end) return minutes >= start && minutes < end;
  return minutes >= start || minutes < end;
}

/** 语音权限：owner / anyone / list（members 命中）。 */
export function voicePermissionGranted(config, channel, { isOwner = false, peerId = '' } = {}) {
  const who = channel === 'desktop' ? config.permissions.desktopVoice : config.permissions.qqVoice;
  if (who === 'anyone') return true;
  if (who === 'owner') return isOwner === true;
  if (who === 'list') return config.permissions.members.includes(String(peerId ?? '').trim());
  return false;
}
