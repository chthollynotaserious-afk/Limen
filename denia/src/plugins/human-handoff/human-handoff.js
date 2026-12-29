import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {safeText} from '../../sensitive.js';
import { safeName } from '../../dhma/provenance.mjs';

const DEFAULT_PENDING_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_TRANSCRIPT = 200;

function formatShortTime(ts) {
  const d = new Date(Number(ts) || Date.now());
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Europe/London',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return d.toISOString().slice(5, 16).replace('T', ' ');
  }
}

function normalizeQQ(value) {
  const s = String(value ?? '').trim();
  return /^[1-9]\d{4,14}$/.test(s) ? s : '';
}

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

function emptyState() {
  return {
    version: 1,
    active: null,
    pending: {},
  };
}

/**
 * 解析私聊人工接管指令（仅限 private 会话）。
 */
export function parseHandoffCommand(text, { isOwner = false, kind = 'private' } = {}) {
  if (kind !== 'private') return null;
  const raw = String(text ?? '').trim();
  if (!raw.startsWith('/')) return null;

  if (!isOwner) {
    const reqMatch = /^\/(?:转人工|人工|找主人)(?:\s+(.+))?$/u.exec(raw);
    if (reqMatch) {
      return { action: 'request', reason: String(reqMatch[1] || '').trim().slice(0, 200) };
    }
    if (/^\/(?:取消转人工|取消人工)\s*$/u.test(raw)) {
      return { action: 'cancel' };
    }
    return null;
  }

  const acceptMatch = /^\/(?:接管|确认转人工|同意转人工|接通人工)(?:\s+([1-9]\d{4,14}))?\s*$/u.exec(raw);
  if (acceptMatch) {
    return { action: 'accept', targetQQ: String(acceptMatch[1] || '').trim() };
  }
  const rejectMatch = /^\/(?:拒绝转人工|拒接转人工|拒接人工)(?:\s+([1-9]\d{4,14})(?:\s+(.+))?|\s+(.+))?\s*$/u.exec(raw);
  if (rejectMatch) {
    return {
      action: 'reject',
      targetQQ: String(rejectMatch[1] || '').trim(),
      reason: String(rejectMatch[2] || rejectMatch[3] || '').trim().slice(0, 200),
    };
  }
  if (/^\/(?:结束转人工|结束人工|退出人工|结束接管)\s*$/u.test(raw)) {
    return { action: 'end' };
  }
  if (/^\/(?:转人工状态|人工状态)\s*$/u.test(raw)) {
    return { action: 'status' };
  }
  return null;
}

/**
 * 打包最近 N 条私聊历史（含文本/图片/文件描述），供主人确认转人工后先行查看。
 */
export function buildHistoryForwardNodes(messages = [], {
  friendName = '好友',
  friendQQ = '',
  selfQQ = '',
  ownerQQ = '',
  limit = 20,
} = {}) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 20));
  const list = Array.isArray(messages) ? messages.filter(Boolean).slice(-safeLimit) : [];
  const nodes = [];

  for (const m of list) {
    const ts = formatShortTime(m.time || Date.now());
    const isSelf = Boolean(m.isSelf);
    const isOwner = Boolean(m.isOwner);
    const nickname = isSelf
      ? 'Denia'
      : (isOwner ? '主人' : String(m.sender || m.senderName || friendName || '好友'));
    const uid = isSelf
      ? String(selfQQ || '10000')
      : (isOwner ? String(ownerQQ || '10000') : String(m.userId || friendQQ || '10000'));

    const content = [];
    const body = String(m.text ?? m.plain ?? '').replace(/\s+/g, ' ').trim();
    const fileLabel = m.file && typeof m.file === 'object' && m.file.name
      ? `[历史文件: ${String(m.file.name).trim()}]`
      : '';
    const textLine = [body, fileLabel].filter(Boolean).join(' ').trim();
    if (textLine) {
      content.push({ type: 'text', data: { text: `[${ts}] ${textLine.slice(0, 400)}` } });
    }

    const mediaArr = Array.isArray(m.media) ? m.media : [];
    for (const item of mediaArr) {
      if (!item || typeof item !== 'object') continue;
      if ((item.kind === 'image' || item.kind === 'sticker') && (item.url || item.file)) {
        content.push({ type: 'image', data: { file: String(item.url || item.file).trim() } });
      } else if (item.kind === 'video') {
        content.push({ type: 'text', data: { text: `[${ts}] [视频:${item.file || '未命名'}]` } });
      }
    }

    if (!content.length) {
      content.push({ type: 'text', data: { text: `[${ts}] [空消息]` } });
    }
    nodes.push({
      type: 'node',
      data: {
        user_id: uid,
        nickname,
        content,
      },
    });
  }
  return nodes;
}

export function buildHistoryDigest(messages = [], { friendName = '好友', limit = 20 } = {}) {
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 20));
  const list = Array.isArray(messages) ? messages.filter(Boolean).slice(-safeLimit) : [];
  const images = [];
  const files = [];
  const lines = [];

  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    const ts = formatShortTime(m.time || Date.now());
    const sender = m.isSelf
      ? 'Denia'
      : (m.isOwner ? '主人' : String(m.sender || m.senderName || friendName || '好友'));
    const body = String(m.text ?? m.plain ?? '').replace(/\s+/g, ' ').trim();

    const mediaArr = Array.isArray(m.media) ? m.media : [];
    const mediaLabels = [];
    for (const item of mediaArr) {
      if (!item || typeof item !== 'object') continue;
      if ((item.kind === 'image' || item.kind === 'sticker') && (item.url || item.file)) {
        const idx = images.length + 1;
        images.push({
          index: idx,
          time: Number(m.time) || Date.now(),
          timeLabel: ts,
          sender,
          kind: item.kind,
          url: String(item.url || '').trim(),
          file: String(item.file || '').trim(),
          summary: String(item.summary || '').trim(),
        });
        mediaLabels.push(`[历史图片#${idx}]`);
      } else if (item.kind === 'video') {
        mediaLabels.push(`[视频:${item.file || '未命名'}]`);
      }
    }

    if (m.file && typeof m.file === 'object' && m.file.name) {
      const fIdx = files.length + 1;
      files.push({
        index: fIdx,
        time: Number(m.time) || Date.now(),
        timeLabel: ts,
        sender,
        fileId: String(m.file.id || '').trim(),
        name: String(m.file.name || '').trim(),
        sha256: String(m.file.sha256 || '').trim(),
        bytes: Number(m.file.bytes) || 0,
      });
      mediaLabels.push(`[历史文件#${fIdx}:${m.file.name}]`);
    }

    const combined = [body, ...mediaLabels].filter(Boolean).join(' ').trim() || '[空消息]';
    lines.push(`${i + 1}. [${ts}] ${sender}：${combined.slice(0, 260)}`);
  }

  const header = `【转人工·最近 ${list.length} 条聊天记录｜对象：${friendName}】`;
  const footer = images.length || files.length
    ? `\n（附：以下将逐条补发历史图片 ${images.length} 张、历史文件 ${files.length} 份）`
    : '';
  const summaryText = list.length
    ? `${header}\n${lines.join('\n')}${footer}`
    : `${header}\n（暂无近期聊天记录）`;

  return {
    count: list.length,
    summaryText,
    images,
    files,
  };
}

/**
 * 将已结束的人工接管对话整理为简洁旁听记忆摘要。
 */
export function buildMemoryDigest(session, { maxChars = 1500 } = {}) {
  if (!session || typeof session !== 'object') return '';
  const friendLabel = `${safeName(session.friendName || session.friendQQ)}(${session.friendQQ})`;
  const startLabel = formatShortTime(session.startedAt);
  const endLabel = formatShortTime(session.endedAt || Date.now());
  const transcript = Array.isArray(session.transcript) ? session.transcript : [];
  if (!transcript.length) {
    return `[转人工旁听记忆] ${startLabel}~${endLabel} 主人与 ${friendLabel} 进行了人工接管对话（期间无有效消息记录）。`;
  }
  const lines = [];
  let used = 0;
  let kept = 0;
  for (const item of transcript) {
    const who = item.direction === 'owner_to_friend' ? '主人' : safeName(item.senderName || friendLabel);
    const parts = [];
    if (item.text) parts.push(String(item.text).replace(/\s+/g, ' ').trim());
    if (item.mediaSummary) parts.push(String(item.mediaSummary));
    if (item.fileSummary) parts.push(String(item.fileSummary));
    const line = `- ${who}：${(parts.join(' ') || '[消息]').slice(0, 220)}`;
    if (used + line.length + 1 > maxChars && kept > 0) break;
    lines.push(line);
    used += line.length + 1;
    kept += 1;
  }
  const omitted = transcript.length - kept;
  const tailNote = omitted > 0 ? `\n（另有 ${omitted} 条较早/过长记录已略）` : '';
  return `[转人工旁听记忆] ${startLabel}~${endLabel} 主人接管了与 ${friendLabel} 的私聊（共 ${transcript.length} 条消息）：\n${lines.join('\n')}${tailNote}`;
}

export function createHumanHandoffManager({
  stateFile,storage,accountScope,
  pendingTtlMs = DEFAULT_PENDING_TTL_MS,
  maxTranscript = DEFAULT_MAX_TRANSCRIPT,
} = {}) {
  let state = emptyState();
  let reqSeq = 0;

  function effectiveTtlMs() {
    return Math.max(30_000, Number(pendingTtlMs) || DEFAULT_PENDING_TTL_MS);
  }

  let saved=emptyState();
  function load() {
    if (!storage && !stateFile) return;
    let parsed;
    try {
      parsed=storage?storage.read():JSON.parse(fs.readFileSync(stateFile,'utf8'));
    } catch (error) {
      if (error.code==='ENOENT') return;
      throw new Error('HANDOFF_STATE_UNREADABLE');
    }
    if (parsed===undefined) return;
    if (!parsed || parsed.version!==1 || !parsed.pending || Array.isArray(parsed.pending) ||
        typeof parsed.pending!=='object' || !(parsed.active===null || typeof parsed.active==='object')) {
      throw new Error('INVALID_HANDOFF_STATE');
    }
    const entries=Object.entries(parsed.pending);
    if ((parsed.active || entries.length) && accountScope && parsed.scope!==accountScope) {
      throw new Error('HANDOFF_ACCOUNT_MISMATCH');
    }
    for (const [id,item] of entries) {
      if (normalizeQQ(id)!==id || !id || item?.friendQQ!==id || item.conversationKey!=='private:'+id ||
          !Number.isFinite(item.expiresAt)) throw new Error('INVALID_HANDOFF_QUEUE');
      reqSeq=Math.max(reqSeq,Number(item.seq)||0);
    }
    state=parsed;
    saved=cloneJson(state);
  }

  function save() {
    if (!storage && !stateFile) return;
    if (accountScope) state.scope=accountScope;
    try {
      if (storage) storage.write(state);
      else {
        fs.mkdirSync(path.dirname(stateFile),{recursive:true,mode:0o700});
        const tmp=stateFile+'.'+crypto.randomUUID()+'.tmp';
        fs.writeFileSync(tmp,JSON.stringify(state),{flag:'wx',mode:0o600});
        try {fs.renameSync(tmp,stateFile);} finally {fs.rmSync(tmp,{force:true});}
      }
      saved=cloneJson(state);
    } catch(error) {
      state=cloneJson(saved);
      throw error;
    }
  }

  function sortedPendingEntries() {
    return Object.values(state.pending || {})
      .filter(Boolean)
      .sort((a, b) => (Number(a.requestedAt) - Number(b.requestedAt))
        || ((Number(a.seq) || 0) - (Number(b.seq) || 0))
        || String(a.id || '').localeCompare(String(b.id || '')));
  }

  function queuePositionOf(qq) {
    const list = sortedPendingEntries();
    const idx = list.findIndex((item) => String(item.friendQQ) === String(qq));
    return idx >= 0 ? idx + 1 : 0;
  }

  function pruneExpired(now = Date.now()) {
    // 当前有人在接管时，后续排队者不应在等待前一位结束期间超时丢失。
    if (state.active) return false;
    let changed = false;
    for (const [qq, req] of Object.entries(state.pending || {})) {
      if (!req || (Number(req.expiresAt) > 0 && Number(req.expiresAt) <= now)) {
        delete state.pending[qq];
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  load();

  function request({ friendQQ, friendName = '', conversationKey = '', reason = '', now = Date.now() } = {}) {
    const qq = normalizeQQ(friendQQ);
    if (!qq) return { ok: false, code: 'invalid_qq', error: '无效的好友 QQ 号。' };
    pruneExpired(now);

    if (state.active && String(state.active.friendQQ) === qq) {
      return { ok: false, code: 'already_active', error: '当前已经在人工对话中，无需重复申请。', active: cloneJson(state.active) };
    }

    const existing = state.pending[qq];
    if (existing) {
      const pos = queuePositionOf(qq);
      const aheadCount = (state.active ? 1 : 0) + Math.max(0, pos - 1);
      return {
        ok: false,
        code: 'already_pending',
        position: pos,
        aheadCount,
        busy: Boolean(state.active),
        error: aheadCount > 0
          ? `你已在转人工排队中（队列第 ${pos} 位，前面还有 ${aheadCount} 位），请耐心等待。如需撤回可发 /取消转人工。`
          : '你的转人工申请正在等待确认，无需重复发送。如需撤回可发 /取消转人工。',
        request: cloneJson(existing),
      };
    }

    reqSeq += 1;
    const entry = {
      id: `ho_${now}_${crypto.randomBytes(3).toString('hex')}`,
      seq: reqSeq,
      friendQQ: qq,
      friendName: String(friendName || qq).trim() || qq,
      conversationKey: conversationKey || `private:${qq}`,
      reason: safeText(reason || '').trim().slice(0, 200),
      requestedAt: now,
      expiresAt: now + effectiveTtlMs(),
    };
    state.pending[qq] = entry;
    save();

    const pos = queuePositionOf(qq);
    const aheadCount = (state.active ? 1 : 0) + Math.max(0, pos - 1);
    return {
      ok: true,
      queued: Boolean(state.active || pos > 1),
      busy: Boolean(state.active),
      position: pos,
      aheadCount,
      request: cloneJson(entry),
    };
  }

  function cancel({ friendQQ, now = Date.now() } = {}) {
    const qq = normalizeQQ(friendQQ);
    pruneExpired(now);
    const existing = qq ? state.pending[qq] : null;
    if (!existing) return { ok: false, code: 'no_pending', error: '当前没有待处理的转人工申请或排队。' };
    delete state.pending[qq];
    save();
    return { ok: true, request: cloneJson(existing), remainingQueue: Object.keys(state.pending || {}).length };
  }

  function pickPending({ targetQQ = '', now = Date.now() } = {}) {
    pruneExpired(now);
    const list = sortedPendingEntries();
    if (!list.length) return null;
    const qq = normalizeQQ(targetQQ);
    if (qq) return state.pending[qq] || null;
    return list[0];
  }

  function accept({ ownerQQ, targetQQ = '', now = Date.now() } = {}) {
    const owner = normalizeQQ(ownerQQ);
    if (!owner) return { ok: false, code: 'invalid_owner', error: 'ownerQQ 未配置。' };
    pruneExpired(now);

    if (state.active) {
      const queueCount = Object.keys(state.pending || {}).length;
      return {
        ok: false,
        code: 'already_active',
        error: `当前已有进行中的人工接管：${state.active.friendName}(${state.active.friendQQ})。必须先发送 /结束转人工，才能开始下一位${queueCount ? `（队列中还有 ${queueCount} 位）` : ''}。`,
        active: cloneJson(state.active),
      };
    }

    const req = pickPending({ targetQQ, now });
    if (!req) {
      return {
        ok: false,
        code: 'no_pending',
        error: targetQQ ? `没有找到来自 ${targetQQ} 的待确认转人工申请。` : '当前没有待确认的转人工申请。',
      };
    }

    delete state.pending[req.friendQQ];
    state.active = {
      id: req.id,
      friendQQ: req.friendQQ,
      friendName: req.friendName,
      conversationKey: req.conversationKey,
      ownerQQ: owner,
      reason: req.reason || '',
      startedAt: now,
      lastActivityAt: now,
      messageCount: 0,
      transcript: [],
    };
    save();
    const remaining = sortedPendingEntries();
    return {
      ok: true,
      session: cloneJson(state.active),
      remainingQueue: remaining.length,
    };
  }

  function reject({ targetQQ = '', reason = '', now = Date.now() } = {}) {
    const req = pickPending({ targetQQ, now });
    if (!req) {
      return {
        ok: false,
        code: 'no_pending',
        error: targetQQ ? `没有找到来自 ${targetQQ} 的待确认转人工申请。` : '当前没有待确认的转人工申请。',
      };
    }
    delete state.pending[req.friendQQ];
    save();
    return {
      ok: true,
      request: cloneJson(req),
      reason: safeText(reason || '').trim().slice(0, 200),
      remainingQueue: Object.keys(state.pending || {}).length,
    };
  }

  function end({ now = Date.now() } = {}) {
    if (!state.active) {
      return { ok: false, code: 'no_active', error: '当前没有进行中的人工接管会话。' };
    }
    const ended = {
      ...cloneJson(state.active),
      endedAt: now,
    };
    state.active = null;
    const minExp = now + effectiveTtlMs();
    for (const req of Object.values(state.pending || {})) {
      if (req && (!req.expiresAt || Number(req.expiresAt) < minExp)) {
        req.expiresAt = minExp;
      }
    }
    save();
    const queue = sortedPendingEntries().map((item, idx) => ({ ...cloneJson(item), position: idx + 1 }));
    return {
      ok: true,
      session: ended,
      nextPending: queue[0] || null,
      queueCount: queue.length,
    };
  }

  function isSilencedConversation(key) {
    if (!state.active) return false;
    const k = String(key || '').trim();
    return k === state.active.conversationKey || k === `private:${state.active.ownerQQ}`;
  }

  function getRelayRoute({ kind, id, userId, ownerQQ } = {}) {
    if (!state.active || kind !== 'private') return null;
    const convPeer = String(id ?? '').trim();
    const sender = String(userId ?? '').trim();
    const activeFriend = String(state.active.friendQQ);
    const activeOwner = String(ownerQQ || state.active.ownerQQ || '').trim();

    if (convPeer === activeFriend && sender === activeFriend) {
      return {
        direction: 'friend_to_owner',
        targetQQ: activeOwner,
        targetKey: `private:${activeOwner}`,
        session: cloneJson(state.active),
      };
    }
    if (activeOwner && convPeer === activeOwner && sender === activeOwner) {
      return {
        direction: 'owner_to_friend',
        targetQQ: activeFriend,
        targetKey: state.active.conversationKey,
        session: cloneJson(state.active),
      };
    }
    return null;
  }

  function recordRelayedMessage({
    direction,
    senderName = '',
    userId = '',
    messageId = '',
    text = '',
    mediaSummary = '',
    fileSummary = '',
    now = Date.now(),
  } = {}) {
    if (!state.active) return false;
    state.active.lastActivityAt = now;
    state.active.messageCount = (Number(state.active.messageCount) || 0) + 1;
    state.active.transcript = Array.isArray(state.active.transcript) ? state.active.transcript : [];
    state.active.transcript.push({
      time: now,
      direction,
      senderName: String(senderName || userId || '').trim(),
      userId: String(userId || '').trim(),
      ...(messageId ? { messageId: String(messageId) } : {}),
      text: safeText(text || '').trim().slice(0, 1000),
      ...(mediaSummary ? { mediaSummary: String(mediaSummary).slice(0, 200) } : {}),
      ...(fileSummary ? { fileSummary: String(fileSummary).slice(0, 200) } : {}),
    });
    const cap = Math.max(20, Number(maxTranscript) || DEFAULT_MAX_TRANSCRIPT);
    if (state.active.transcript.length > cap) {
      state.active.transcript.splice(0, state.active.transcript.length - cap);
    }
    save();
    return true;
  }

  function getActive() {
    return state.active ? cloneJson(state.active) : null;
  }

  function getPendingList(now = Date.now()) {
    pruneExpired(now);
    return sortedPendingEntries().map((item, idx) => ({ ...cloneJson(item), position: idx + 1 }));
  }

  function getStatus(now = Date.now()) {
    pruneExpired(now);
    const pendingList = sortedPendingEntries().map((p, idx) => ({
      position: idx + 1,
      id: p.id,
      friendQQ: p.friendQQ,
      friendName: p.friendName,
      reason: p.reason || '',
      requestedAt: p.requestedAt,
      expiresAt: p.expiresAt,
    }));
    return {
      active: state.active ? {
        id: state.active.id,
        friendQQ: state.active.friendQQ,
        friendName: state.active.friendName,
        conversationKey: state.active.conversationKey,
        startedAt: state.active.startedAt,
        lastActivityAt: state.active.lastActivityAt,
        messageCount: state.active.messageCount || 0,
      } : null,
      pendingCount: pendingList.length,
      pending: pendingList,
    };
  }

  return {
    parseHandoffCommand,
    request,
    cancel,
    accept,
    reject,
    end,
    isSilencedConversation,
    getRelayRoute,
    recordRelayedMessage,
    getActive,
    getPendingList,
    getStatus,
    pruneExpired,
  };
}
