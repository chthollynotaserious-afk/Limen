import { dataPath } from '../../paths.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';

const STATE_FILE = dataPath('state/create-mode.json');
const DURATION_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { enabled: false, expiresAtMs: 0, pendingCode: null, pendingExpiresAtMs: 0 };
  }
}

function writeState(state) {
  fs.mkdirSync(dataPath('state'), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

export function isCreateModeActive(nowMs = Date.now()) {
  const st = readState();
  if (!st.enabled) return false;
  if (nowMs >= Number(st.expiresAtMs || 0)) {
    writeState({ ...st, enabled: false, expiresAtMs: 0 });
    return false;
  }
  return true;
}

function extractPlainText(event) {
  if (typeof event?.raw_message === 'string') return event.raw_message.trim();
  if (Array.isArray(event?.message)) {
    return event.message
      .filter((s) => s?.type === 'text')
      .map((s) => s?.data?.text || '')
      .join('')
      .trim();
  }
  return '';
}

export async function handleCreateModeCommand({ kind, id, event, ownerQQ, sendPrivate }) {
  if (kind !== 'private' || String(id) !== String(ownerQQ || '')) return false;
  const text = extractPlainText(event);
  if (!text) return false;

  if (/^\/create\s+off$/i.test(text)) {
    writeState({ enabled: false, expiresAtMs: 0, pendingCode: null, pendingExpiresAtMs: 0 });
    await sendPrivate(id, '创作模式已手动关闭，生图上限已恢复。');
    return true;
  }

  const m = text.match(/^\/create\s+on(?:\s+(\S+))?$/i);
  if (!m) return false;

  const supplied = m[1] || '';
  const nowMs = Date.now();
  const st = readState();

  if (!supplied) {
    const code = String(crypto.randomInt(100000, 1000000));
    writeState({ ...st, pendingCode: code, pendingExpiresAtMs: nowMs + CODE_TTL_MS });
    await sendPrivate(
      id,
      `已生成一次性创作模式授权码：${code}（5分钟内有效）。\n请回复：/create on ${code} 以开启创作模式（持续10分钟，生图上限解除）。`
    );
    return true;
  }

  if (!st.pendingCode || nowMs >= Number(st.pendingExpiresAtMs || 0)) {
    writeState({ ...st, pendingCode: null, pendingExpiresAtMs: 0 });
    await sendPrivate(id, '授权码已过期或尚未生成，请先发送 /create on 获取新的一次性授权码。');
    return true;
  }

  if (supplied !== st.pendingCode) {
    await sendPrivate(id, '授权码不正确，请核对后重试。');
    return true;
  }

  writeState({
    enabled: true,
    expiresAtMs: nowMs + DURATION_MS,
    pendingCode: null,
    pendingExpiresAtMs: 0,
  });
  await sendPrivate(id, '创作模式已开启！生图上限已解除，将在 10 分钟后自动关闭（也可发送 /create off 手动关闭）。');
  return true;
}
