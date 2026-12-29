// 交流方式决策 / 发送日志（append-only JSONL）。
//
// 记录：时间、决策 id、通道、场景、最终方式、原因码、频率快照、发送结果、延迟、错误码。
// 不记录：消息正文、音频内容、音频字节、完整文件路径。
// 这样既能复盘“为什么发语音/为什么失败”，又不会把聊天内容另存一份。

import fs from 'node:fs';
import path from 'node:path';

const MAX_TEXT_CHARS = 0;

function ensureDir(file) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch {}
}

/** 只保留可诊断字段；任何看起来像正文/音频的键都丢弃。 */
export function sanitizeRecord(input = {}) {
  const out = {};
  const banned = /^(text|reply|message|content|audio|audioData|buffer|wav|bytes|path|file|spokenText|prompt)$/i;
  for (const [key, value] of Object.entries(input)) {
    if (banned.test(key)) {
      if ((key === 'text' || key === 'reply' || key === 'spokenText') && typeof value === 'string') {
        out.textChars = value.length;
      }
      continue;
    }
    if (value === undefined || typeof value === 'function') continue;
    if (value && typeof value === 'object') {
      if (Array.isArray(value)) out[key] = value.slice(0, 20).map((item) => (typeof item === 'object' ? sanitizeRecord(item) : item));
      else out[key] = sanitizeRecord(value);
      continue;
    }
    if (typeof value === 'string' && value.length > 300) {
      out[key] = `${value.slice(0, 300)}…`;
      continue;
    }
    out[key] = value;
  }
  return out;
}

export function createCommunicationLog({ file, enabled = true, maxBytes = 5 * 1024 * 1024, log = () => {} } = {}) {
  if (!file) throw new Error('createCommunicationLog 需要 file');
  let written = 0;

  function rotateIfNeeded() {
    try {
      const stat = fs.statSync(file);
      if (stat.size <= maxBytes) return;
      const backup = `${file}.1`;
      try { fs.rmSync(backup, { force: true }); } catch {}
      fs.renameSync(file, backup);
    } catch {}
  }

  function record(entry = {}) {
    if (!enabled) return { ok: false, skipped: true };
    try {
      ensureDir(file);
      rotateIfNeeded();
      const payload = { v: 1, ts: Date.now(), ...sanitizeRecord(entry) };
      const line = JSON.stringify(payload);
      fs.appendFileSync(file, `${line}\n`, { encoding: 'utf8' });
      written += 1;
      return { ok: true, ts: payload.ts };
    } catch (error) {
      try { log(`[communication] 写日志失败：${error?.message ?? error}`); } catch {}
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  return {
    record,
    file,
    stats() { return { written, file }; },
  };
}

/** 测试/诊断用：读取最近的记录，兼容单个坏行。 */
export function readCommunicationLog(file, { limit = 50 } = {}) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    const out = [];
    for (const line of lines.slice(-Math.max(1, limit))) {
      try { out.push(JSON.parse(line)); } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

export { MAX_TEXT_CHARS };
