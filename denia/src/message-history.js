// 本地消息历史（只追加 JSONL）——给「记不清/说过没说过」提供一个可查的事实源。
//
// 为什么不能只靠 social-v2.json：
//   · recentMessages 每个会话只保留最近 100 条（落盘最多 200），而且正文截到 200 字；
//   · 她自己发的消息以前完全不记 messageId（见 bridge.recordSentMessagesV2），
//     既不能和 OneBot 历史去重，也无法回答「到底发出去没有」；
//   · 记忆卡是经过筛选/遗忘的摘要，不是聊天记录，不能拿它证明某句话真的说过。
//
// 这个文件只做四件事：追加、按会话/时间/关键词检索、按 messageId 去重、给出覆盖范围。
// 不做摘要、不做遗忘、不改动任何既有数据。写入失败只记日志，绝不影响收发主流程。
//
// M0b：message-history.jsonl 仍是唯一的原始记录；旁边加一个 node:sqlite 目录文件。
// 目录可随时删除重建；缺失/损坏/落后时从原始文件上次停下的字节位置继续补齐。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createHiddenChecker } from './recall/sealed.mjs'; // M4: exclude sealed/forgotten messages from history reads

const DEFAULT_MAX_TEXT = 4000;
const DEFAULT_MAX_ERROR = 300;
const SCHEMA_VERSION = 2;
const INDEX_SUFFIX = '.index.sqlite';
const BATCH_READ_BYTES = 2 * 1024 * 1024;
const MAX_SINGLE_LINE_BYTES = 64 * 1024 * 1024;
const HEAD_BYTES = 4096;
const TAIL_BYTES = 4096;
const FETCH_ALL_LIMIT = 5000;
// 聊天路径最多等 0.2 秒（SQLite 实际等待略高于该值，这里留出余量）；建索引脚本可显式传更大的 busyTimeoutMs。
const DEFAULT_BUSY_TIMEOUT_MS = 100;
const BUILD_BUSY_TIMEOUT_MS = 5000;
// 空闲一小会儿就关闭索引连接：Windows 上其他进程才能替换/删除索引文件，定时器必须 unref 不能拦着进程退出。
const IDLE_CLOSE_MS = 100;
const MAX_POOLED_CONNECTIONS = 16;
// 文件时间戳精度有限：刚改过的文件即便大小/mtime/ctime 都没变，也可能是同一刻度内的改写。
// 参考 git 的 racy 处理，最近 2 秒内不跳过开头/末尾哈希比对。
const RACY_WINDOW_NS = 2_000_000_000n;
// 另一进程可能正写到一半：末尾不是换行时先等它写完，总等待不超过 20ms；真正半行仍补换行。
const TAIL_RECHECK_INTERVAL_MS = 2;
const TAIL_RECHECK_MAX_MS = 20;
const tailWaitCell = new Int32Array(new SharedArrayBuffer(4));

const F_AT = 1 << 0;
const F_KIND = 1 << 1;
const F_PEER_ID = 1 << 2;
const F_SESSION_ID = 1 << 3;
const F_STATUS = 1 << 4;
const F_MESSAGE_ID = 1 << 5;
const F_SEQ = 1 << 6;
const F_SENDER_ID = 1 << 7;
const F_SENDER_NAME = 1 << 8;
const F_IS_OWNER = 1 << 9;
const F_IS_SELF = 1 << 10;
const F_MESSAGE_KIND = 1 << 11;
const F_ERROR = 1 << 12;
const F_EXTRA = 1 << 13;

const KNOWN_FIELDS = new Set([
  'v', 'ts', 'at', 'conversationKey', 'kind', 'peerId', 'sessionId',
  'direction', 'status', 'messageId', 'seq', 'senderId', 'senderName',
  'isOwner', 'isSelf', 'messageKind', 'text', 'error', 'extra',
]);

const INSERT_RECORD_SQL = `INSERT INTO records(
  conversation_key, ts, direction, text, message_id, status, kind, peer_id,
  session_id, sender_id, sender_name, at, seq, is_owner, is_self,
  message_kind, error_text, extra_json, rest_json, present_mask
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const SCHEMA_DDL = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE records (
  id INTEGER PRIMARY KEY,
  conversation_key TEXT NOT NULL,
  ts INTEGER NOT NULL,
  direction TEXT NOT NULL,
  text TEXT NOT NULL,
  message_id TEXT,
  status TEXT,
  kind TEXT,
  peer_id TEXT,
  session_id TEXT,
  sender_id TEXT,
  sender_name TEXT,
  at TEXT,
  seq,
  is_owner INTEGER,
  is_self INTEGER,
  message_kind TEXT,
  error_text TEXT,
  extra_json TEXT,
  rest_json TEXT,
  present_mask INTEGER NOT NULL
);
CREATE VIRTUAL TABLE records_fts USING fts5(chars, content='', tokenize="unicode61 remove_diacritics 0");
`;

const CREATE_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_history_conv_ts ON records(conversation_key, ts, id);
CREATE INDEX IF NOT EXISTS idx_history_msgid ON records(conversation_key, message_id, id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_history_ts_id ON records(ts, id);
`;

function normalizeKey(value) {
  const key = String(value ?? '').trim();
  return /^(private|group):\d+$/.test(key) ? key : '';
}

function truncateTextSafe(value, maxChars) {
  const str = String(value ?? '');
  const max = Math.max(0, Number(maxChars) || DEFAULT_MAX_TEXT);
  if (str.length <= max) return str;
  let out = str.slice(0, max);
  // 不要把 UTF-16 代理对切成孤立的高位代理（emoji 被截成半个）。
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out;
}

function normalizeText(value, maxChars) {
  return truncateTextSafe(
    String(value ?? '').replace(/\r\n?/g, '\n').trim(),
    maxChars,
  );
}

function toPositiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function publicRecord(record) {
  return {
    time: record.ts,
    iso: record.at,
    conversationKey: record.conversationKey,
    kind: record.kind,
    peerId: record.peerId,
    sessionId: record.sessionId || null,
    direction: record.direction,
    status: record.status,
    messageId: record.messageId,
    seq: record.seq,
    senderId: record.senderId,
    senderName: record.senderName,
    isOwner: !!record.isOwner,
    isSelf: !!record.isSelf,
    messageKind: record.messageKind || 'text',
    text: record.text,
    ...(record.error ? { error: record.error } : {}),
    ...(record.extra && typeof record.extra === 'object' ? { extra: record.extra } : {}),
  };
}

export function indexFileFor(file, explicit = '') {
  if (explicit) return explicit;
  return `${file}${INDEX_SUFFIX}`;
}

function encodeCharTokens(str) {
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const cp = str.codePointAt(i);
    if (cp > 0xffff) i += 1;
    if (out) out += ' ';
    out += cp.toString(36);
  }
  return out;
}

function encodeSearchText(str) {
  return encodeCharTokens(str);
}

function makeFtsQuery(terms) {
  return terms.map((term) => `"${encodeCharTokens(term)}"`).join(' AND ');
}

function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function recordToRow(record) {
  const rest = {};
  let mask = 0;

  function putString(field, bit, value) {
    if (!hasOwn(record, field)) return null;
    const v = record[field];
    if (v === null) {
      mask |= bit;
      return null;
    }
    if (typeof v === 'string') {
      mask |= bit;
      return v;
    }
    rest[field] = v;
    return null;
  }

  function putBool(field, bit) {
    if (!hasOwn(record, field)) return null;
    const v = record[field];
    if (v === null) {
      mask |= bit;
      return null;
    }
    if (typeof v === 'boolean') {
      mask |= bit;
      return v ? 1 : 0;
    }
    rest[field] = v;
    return null;
  }

  function putNumber(field, bit) {
    if (!hasOwn(record, field)) return null;
    const v = record[field];
    if (v === null) {
      mask |= bit;
      return null;
    }
    if (typeof v === 'number') {
      mask |= bit;
      return v;
    }
    rest[field] = v;
    return null;
  }

  const dedupeId = String(record.messageId ?? '').trim() || null;
  if (hasOwn(record, 'messageId')) {
    const v = record.messageId;
    if (v === null || (typeof v === 'string' && v === dedupeId)) {
      mask |= F_MESSAGE_ID;
    } else {
      rest.messageId = v;
    }
  }

  const at = putString('at', F_AT);
  const kind = putString('kind', F_KIND);
  const peerId = putString('peerId', F_PEER_ID);
  const sessionId = putString('sessionId', F_SESSION_ID);
  const status = putString('status', F_STATUS);
  const senderId = putString('senderId', F_SENDER_ID);
  const senderName = putString('senderName', F_SENDER_NAME);
  const messageKind = putString('messageKind', F_MESSAGE_KIND);
  const errorText = putString('error', F_ERROR);
  const seq = putNumber('seq', F_SEQ);
  const isOwner = putBool('isOwner', F_IS_OWNER);
  const isSelf = putBool('isSelf', F_IS_SELF);

  let extraJson = null;
  if (hasOwn(record, 'extra')) {
    mask |= F_EXTRA;
    extraJson = JSON.stringify(record.extra);
  }

  for (const key of Object.keys(record)) {
    if (KNOWN_FIELDS.has(key)) continue;
    rest[key] = record[key];
  }

  const restJson = Object.keys(rest).length ? JSON.stringify(rest) : null;
  const text = String(record.text ?? '');
  const direction = record.direction === 'out' ? 'out' : 'in';
  const haystack = `${text}\n${record.senderName}`.toLowerCase();

  return {
    values: [
      String(record.conversationKey),
      Number(record.ts),
      direction,
      text,
      dedupeId,
      status,
      kind,
      peerId,
      sessionId,
      senderId,
      senderName,
      at,
      seq,
      isOwner,
      isSelf,
      messageKind,
      errorText,
      extraJson,
      restJson,
      mask,
    ],
    fts: encodeSearchText(haystack),
  };
}

function rowToRecord(row) {
  const mask = Number(row.present_mask) || 0;
  const rec = { v: 1, ts: Number(row.ts) };
  if (mask & F_AT) rec.at = row.at;
  rec.conversationKey = row.conversation_key;
  if (mask & F_KIND) rec.kind = row.kind;
  if (mask & F_PEER_ID) rec.peerId = row.peer_id;
  if (mask & F_SESSION_ID) rec.sessionId = row.session_id;
  rec.direction = row.direction;
  if (mask & F_STATUS) rec.status = row.status;
  if (mask & F_MESSAGE_ID) rec.messageId = row.message_id;
  if (mask & F_SEQ) rec.seq = row.seq;
  if (mask & F_SENDER_ID) rec.senderId = row.sender_id;
  if (mask & F_SENDER_NAME) rec.senderName = row.sender_name;
  if (mask & F_IS_OWNER) rec.isOwner = row.is_owner === null ? null : !!row.is_owner;
  if (mask & F_IS_SELF) rec.isSelf = row.is_self === null ? null : !!row.is_self;
  if (mask & F_MESSAGE_KIND) rec.messageKind = row.message_kind;
  rec.text = row.text;
  if (mask & F_ERROR) rec.error = row.error_text;
  if (mask & F_EXTRA) {
    try {
      rec.extra = row.extra_json == null ? null : JSON.parse(row.extra_json);
    } catch {
      rec.extra = null;
    }
  }
  if (row.rest_json) {
    try {
      const rest = JSON.parse(row.rest_json);
      if (rest && typeof rest === 'object') Object.assign(rec, rest);
    } catch {}
  }
  return rec;
}

function isCorruptError(error) {
  const code = Number(error?.errcode ?? error?.errno ?? 0);
  if (code === 11 || code === 26) return true;
  const msg = String(error?.message ?? error ?? '');
  return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i.test(msg);
}

function isBusyError(error) {
  const code = Number(error?.errcode ?? error?.errno ?? 0);
  if (code && ((code & 0xff) === 5 || (code & 0xff) === 6)) return true;
  const msg = String(error?.message ?? error ?? '');
  return /SQLITE_BUSY|SQLITE_LOCKED|database (?:table )?is locked/i.test(msg);
}

function describeError(error, prefix = '目录不可用') {
  const code = Number(error?.errcode ?? error?.errno ?? 0);
  const msg = String(error?.message ?? error ?? 'unknown error');
  if (code === 13 || /SQLITE_FULL|database or disk is full/i.test(msg)) return `${prefix}：磁盘已满（${msg}）`;
  if (code === 5 || code === 6 || /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg)) return `${prefix}：数据库忙（${msg}）`;
  if (code === 8 || /SQLITE_READONLY|readonly/i.test(msg)) return `${prefix}：只读（${msg}）`;
  return `${prefix}：${msg}`;
}

function rebuildSignal(reason) {
  const error = new Error(reason);
  error.code = 'HISTORY_INDEX_REBUILD';
  error.reason = reason;
  return error;
}

function schemaSignal(reason) {
  const error = new Error(reason);
  error.code = 'HISTORY_INDEX_SCHEMA';
  error.reason = reason;
  return error;
}

function isRebuildSignal(error) {
  return error?.code === 'HISTORY_INDEX_REBUILD' || error?.code === 'HISTORY_INDEX_SCHEMA';
}

function staleHandleSignal(reason) {
  const error = new Error(reason);
  error.code = 'HISTORY_INDEX_STALE';
  error.reason = reason;
  return error;
}

function isStaleSignal(error) {
  return error?.code === 'HISTORY_INDEX_STALE';
}

function fileIdentityOf(stat) {
  return `${stat.dev ?? ''}:${stat.ino ?? ''}`;
}

function sleepSyncMs(ms) {
  if (!(ms > 0)) return;
  try { Atomics.wait(tailWaitCell, 0, 0, ms); } catch {}
}

function isRecentTimestampNs(valueNs, nowNs) {
  if (valueNs == null) return true;
  let ns;
  try {
    ns = typeof valueNs === 'bigint' ? valueNs : BigInt(valueNs);
  } catch {
    return true;
  }
  if (ns <= 0n) return true;
  const diff = nowNs - ns;
  return diff < RACY_WINDOW_NS && diff > -RACY_WINDOW_NS;
}

function readLastByteAt(fd, size) {
  if (size <= 0) return -1;
  const last = Buffer.allocUnsafe(1);
  const got = fs.readSync(fd, last, 0, 1, size - 1);
  return got === 1 ? last[0] : -1;
}

const dbIdentities = new WeakMap();
const dbPaths = new WeakMap();
const dbFileStates = new WeakMap();
const dbEntries = new WeakMap();
const connectionPool = new Map();
const rawFilePool = new Map();
let poolClock = 0;
let activeTemporaryConnections = 0;

function statFileSignature(stat) {
  return `${stat.dev ?? ''}:${stat.ino ?? ''}:${stat.size ?? ''}:${stat.mtimeNs ?? ''}:${stat.ctimeNs ?? ''}`;
}

function readDbFileSignature(indexFile) {
  try {
    return statFileSignature(fs.statSync(indexFile, { bigint: true }));
  } catch {
    return '';
  }
}

function updateDbFileState(db, indexFile = dbPaths.get(db)) {
  if (!db || !indexFile) return;
  const signature = readDbFileSignature(indexFile);
  if (signature) dbFileStates.set(db, signature);
  else dbFileStates.delete(db);
}

function rememberDbIdentity(db, indexFile) {
  try {
    const st = fs.statSync(indexFile, { bigint: true });
    dbIdentities.set(db, fileIdentityOf(st));
    dbPaths.set(db, indexFile);
    dbFileStates.set(db, statFileSignature(st));
  } catch {}
}

function assertDbFileCurrent(db, indexFile = dbPaths.get(db)) {
  const expected = dbIdentities.get(db);
  if (!expected || !indexFile) return;
  let current = '';
  try {
    current = fileIdentityOf(fs.statSync(indexFile, { bigint: true }));
  } catch {
    throw staleHandleSignal('index file was removed or replaced by a rebuild');
  }
  if (current !== expected) {
    throw staleHandleSignal('index file was replaced by a rebuild');
  }
}

function closeDb(db) {
  if (!db) return;
  try { db.close(); } catch {}
}

function poolKeyFor(indexFile) {
  return path.resolve(indexFile);
}

function normalizePathForCompare(value) {
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function closeRawEntry(entry) {
  if (!entry) return;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  if (entry.closed) return;
  entry.closed = true;
  if (rawFilePool.get(entry.key) === entry) rawFilePool.delete(entry.key);
  try { fs.closeSync(entry.fd); } catch {}
}

function scheduleRawIdleClose(entry) {
  if (!entry || entry.closed || entry.idleTimer) return;
  const timer = setTimeout(() => {
    entry.idleTimer = null;
    if (!entry.closed) closeRawEntry(entry);
  }, IDLE_CLOSE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  entry.idleTimer = timer;
}

function enforceRawPoolLimit() {
  if (rawFilePool.size <= MAX_POOLED_CONNECTIONS) return;
  const candidates = Array.from(rawFilePool.values())
    .filter((entry) => !entry.closed && entry.idleTimer)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  for (const entry of candidates) {
    if (rawFilePool.size <= MAX_POOLED_CONNECTIONS) break;
    closeRawEntry(entry);
  }
}

function acquireRawAppendHandle(rawFile) {
  const key = poolKeyFor(rawFile);
  let st = null;
  try {
    st = fs.statSync(rawFile, { bigint: true });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  let entry = rawFilePool.get(key);
  if (entry) {
    const same = !entry.closed && st && entry.identity === fileIdentityOf(st);
    if (!same) {
      closeRawEntry(entry);
      entry = null;
    }
  }
  if (!entry) {
    let fd;
    try {
      fd = fs.openSync(rawFile, 'a+');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        fs.mkdirSync(path.dirname(rawFile), { recursive: true });
        fd = fs.openSync(rawFile, 'a+');
      } else {
        throw error;
      }
    }
    try {
      st = fs.statSync(rawFile, { bigint: true });
    } catch (error) {
      try { fs.closeSync(fd); } catch {}
      throw error;
    }
    entry = {
      key,
      path: rawFile,
      fd,
      identity: fileIdentityOf(st),
      idleTimer: null,
      closed: false,
      lastUsed: ++poolClock,
    };
    rawFilePool.set(key, entry);
    enforceRawPoolLimit();
  }
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  entry.lastUsed = ++poolClock;
  return { entry, st };
}

function releaseRawAppendHandle(entry) {
  if (!entry || entry.closed) return;
  entry.lastUsed = ++poolClock;
  scheduleRawIdleClose(entry);
}

function closeRawFileHandle(rawFile) {
  const entry = rawFilePool.get(poolKeyFor(rawFile));
  if (entry) closeRawEntry(entry);
}

function finalizeEntryClose(entry) {
  if (!entry || entry.closed) return;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  entry.closed = true;
  if (entry.temporary) activeTemporaryConnections = Math.max(0, activeTemporaryConnections - 1);
  if (entry.db) dbEntries.delete(entry.db);
  closeDb(entry.db);
}

function evictPoolEntry(entry) {
  if (!entry) return;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  if (connectionPool.get(entry.key) === entry) connectionPool.delete(entry.key);
  if (entry.closed) return;
  // 外层正在使用这个连接时只能摘下池，等它 release 后再关，绝不能在半途 finalize 语句。
  if (entry.inUse > 0) {
    entry.closeWhenIdle = true;
    return;
  }
  finalizeEntryClose(entry);
}

function evictPooledByPath(indexFile) {
  const entry = connectionPool.get(poolKeyFor(indexFile));
  if (entry) evictPoolEntry(entry);
}

function evictPooledByDb(db) {
  const entry = dbEntries.get(db);
  if (entry) evictPoolEntry(entry);
}

function scheduleIdleClose(entry) {
  if (!entry || entry.closed || entry.inUse > 0 || entry.idleTimer) return;
  const timer = setTimeout(() => {
    entry.idleTimer = null;
    if (entry.closed || entry.inUse > 0) return;
    evictPoolEntry(entry);
  }, IDLE_CLOSE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  entry.idleTimer = timer;
}

function enforcePoolLimit() {
  if (connectionPool.size <= MAX_POOLED_CONNECTIONS) return;
  const candidates = Array.from(connectionPool.values())
    .filter((entry) => entry.inUse === 0 && !entry.closed)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  for (const entry of candidates) {
    if (connectionPool.size <= MAX_POOLED_CONNECTIONS) break;
    evictPoolEntry(entry);
  }
}

function createTemporaryDatabase(indexFile, timeout, rawFile = '') {
  const db = openDatabase(indexFile, timeout);
  const entry = {
    key: poolKeyFor(indexFile),
    path: indexFile,
    rawPath: rawFile || '',
    db,
    inUse: 1,
    lastUsed: ++poolClock,
    idleTimer: null,
    closed: false,
    closeWhenIdle: false,
    busyTimeoutMs: timeout,
    lastNotice: null,
    temporary: true,
  };
  dbEntries.set(db, entry);
  activeTemporaryConnections += 1;
  return entry;
}

function acquirePooledDatabase(indexFile, busyTimeoutMs, rawFile = '') {
  const key = poolKeyFor(indexFile);
  const timeout = Number.isFinite(Number(busyTimeoutMs))
    ? Math.max(0, Math.trunc(Number(busyTimeoutMs)))
    : DEFAULT_BUSY_TIMEOUT_MS;
  let entry = connectionPool.get(key);
  if (entry && !entry.closed && entry.inUse > 0) {
    // 同一连接正在被外层使用：内层另开临时连接，避免语句/临时表/错误互相打断。
    return createTemporaryDatabase(indexFile, timeout, rawFile);
  }
  if (entry && entry.closed) {
    if (connectionPool.get(key) === entry) connectionPool.delete(key);
    entry = null;
  }
  let forceRebuild = false;
  if (entry) {
    let current = !entry.closed;
    if (current) {
      try {
        assertDbFileCurrent(entry.db, indexFile);
      } catch (error) {
        if (!isStaleSignal(error)) throw error;
        current = false;
      }
    }
    if (current) {
      const expectedState = dbFileStates.get(entry.db);
      const currentState = readDbFileSignature(indexFile);
      if (!expectedState || !currentState || expectedState !== currentState) {
        current = false;
        try {
          const st = fs.statSync(indexFile, { bigint: true });
          if (Number(st.size) > 0) {
            const fd = fs.openSync(indexFile, 'r');
            try {
              const header = Buffer.alloc(16);
              const got = fs.readSync(fd, header, 0, 16, 0);
              if (got < 16 || header.toString('latin1') !== 'SQLite format 3\u0000') forceRebuild = true;
            } finally {
              fs.closeSync(fd);
            }
          }
        } catch {
          forceRebuild = true;
        }
      }
    }
    if (!current) {
      evictPoolEntry(entry);
      entry = null;
    }
  }
  if (!entry) {
    if (forceRebuild) {
      try { removeIndexFiles(indexFile); } catch {}
    }
    const db = openDatabase(indexFile, timeout);
    entry = {
      key,
      path: indexFile,
      rawPath: rawFile || '',
      db,
      inUse: 1,
      lastUsed: ++poolClock,
      idleTimer: null,
      closed: false,
      closeWhenIdle: false,
      busyTimeoutMs: timeout,
      lastNotice: forceRebuild ? '[history] 索引文件损坏，正在重建' : null,
    };
    connectionPool.set(key, entry);
    dbEntries.set(db, entry);
    // 先占用再清理超限：新连接 inUse=1，不会成为被清理的候选。
    enforcePoolLimit();
    return entry;
  }
  if (entry.busyTimeoutMs !== timeout) {
    entry.db.exec(`PRAGMA busy_timeout = ${timeout}`);
    entry.busyTimeoutMs = timeout;
  }
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  entry.inUse += 1;
  entry.lastUsed = ++poolClock;
  enforcePoolLimit();
  return entry;
}

function releasePooledDatabase(entry) {
  if (!entry || entry.closed) return;
  entry.inUse = Math.max(0, entry.inUse - 1);
  entry.lastUsed = ++poolClock;
  if (entry.inUse > 0) return;
  if (entry.temporary) {
    finalizeEntryClose(entry);
    return;
  }
  updateDbFileState(entry.db, entry.path);
  if (entry.closeWhenIdle) {
    entry.closeWhenIdle = false;
    evictPoolEntry(entry);
    return;
  }
  scheduleIdleClose(entry);
  enforcePoolLimit();
}

function closePooledDatabase(indexFile) {
  const entry = connectionPool.get(poolKeyFor(indexFile));
  if (!entry) return;
  evictPoolEntry(entry);
}

/**
 * 立刻关掉本进程对某个历史文件（原始文件或索引文件）的连接和文件句柄；
 * 不传 file 时关掉全部。不会等待空闲定时器。
 */
export function closeHistoryIndexes(file) {
  const hasTarget = file != null && String(file) !== '';
  let targetNorm = '';
  let indexNorm = '';
  let rawNorm = '';
  if (hasTarget) {
    const resolved = path.resolve(String(file));
    const isIndexPath = resolved.endsWith(INDEX_SUFFIX);
    rawNorm = normalizePathForCompare(isIndexPath ? resolved.slice(0, -INDEX_SUFFIX.length) : resolved);
    indexNorm = normalizePathForCompare(isIndexPath ? resolved : indexFileFor(resolved));
    targetNorm = normalizePathForCompare(resolved);
  }
  let closed = 0;
  for (const entry of Array.from(connectionPool.values())) {
    if (entry.closed) continue;
    if (hasTarget) {
      const entryPathNorm = normalizePathForCompare(entry.path);
      const entryRawNorm = entry.rawPath ? normalizePathForCompare(entry.rawPath) : '';
      const matches = entryPathNorm === targetNorm || entryPathNorm === indexNorm
        || (entryRawNorm && (entryRawNorm === rawNorm || entryRawNorm === targetNorm));
      if (!matches) continue;
    }
    evictPoolEntry(entry);
    closed += 1;
  }
  for (const entry of Array.from(rawFilePool.values())) {
    if (entry.closed) continue;
    if (hasTarget && normalizePathForCompare(entry.path) !== rawNorm) continue;
    closeRawEntry(entry);
    closed += 1;
  }
  return closed;
}

function openDatabase(indexFile, busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS) {
  const db = new DatabaseSync(indexFile);
  try {
    const timeout = Math.max(0, Math.trunc(Number(busyTimeoutMs) || 0));
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
    // 目录可从原始 JSONL 完整重建；NORMAL 在 WAL 下崩溃安全且不会像 OFF 那样丢库。
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA cache_size = -16000');
    db.exec('PRAGMA temp_store = FILE');
    const jmRow = db.prepare('PRAGMA journal_mode').get();
    const jm = String(jmRow?.journal_mode ?? '').toLowerCase();
    if (jm !== 'wal') db.exec('PRAGMA journal_mode = WAL');
    rememberDbIdentity(db, indexFile);
    return db;
  } catch (error) {
    closeDb(db);
    throw error;
  }
}

function removeIndexFiles(indexFile) {
  evictPooledByPath(indexFile);
  const files = [indexFile, `${indexFile}-wal`, `${indexFile}-shm`, `${indexFile}-journal`];
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    lastError = null;
    let anyLeft = false;
    for (const target of files) {
      try {
        fs.rmSync(target, { force: true });
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          lastError = error;
          anyLeft = true;
        }
      }
      if (fs.existsSync(target)) anyLeft = true;
    }
    if (!anyLeft) return;
    if (attempt < 2) {
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); } catch {}
    }
  }
  if (lastError) throw lastError;
}

function resetIndexInPlace(indexFile, busyTimeoutMs = BUILD_BUSY_TIMEOUT_MS) {
  evictPooledByPath(indexFile);
  const db = new DatabaseSync(indexFile);
  try {
    const timeout = Number.isFinite(Number(busyTimeoutMs))
      ? Math.max(0, Math.trunc(Number(busyTimeoutMs)))
      : BUILD_BUSY_TIMEOUT_MS;
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DROP TABLE IF EXISTS records_fts');
      db.exec('DROP TABLE IF EXISTS records');
      db.exec('DROP TABLE IF EXISTS meta');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    closeDb(db);
  }
}

// 删除索引文件；Windows 上别的进程还开着有效索引时删不掉，退而清空表后原地重建。
function resetOrRemoveIndexFiles(indexFile, busyTimeoutMs = BUILD_BUSY_TIMEOUT_MS) {
  try {
    removeIndexFiles(indexFile);
    return { removed: true, inPlace: false };
  } catch (error) {
    if (fs.existsSync(indexFile)) {
      try {
        resetIndexInPlace(indexFile, busyTimeoutMs);
        return { removed: false, inPlace: true };
      } catch {}
    }
    throw error;
  }
}

function readMeta(db) {
  const out = {};
  const rows = db.prepare('SELECT key, value FROM meta').all();
  for (const row of rows) out[row.key] = row.value;
  return out;
}

function readSchemaState(db) {
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map((r) => r.name)
  );
  if (!tables.has('meta')) return { state: 'missing', tables };
  const versionRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  if (!versionRow || Number(versionRow.value) !== SCHEMA_VERSION) {
    return { state: 'mismatch', reason: `schema version mismatch: ${versionRow?.value ?? 'missing'}` };
  }
  if (!tables.has('records') || !tables.has('records_fts')) {
    return { state: 'mismatch', reason: 'missing records tables' };
  }
  return { state: 'ok' };
}

function ensureSchema(db) {
  const quick = readSchemaState(db);
  if (quick.state === 'ok') return { created: false };
  if (quick.state === 'mismatch') throw schemaSignal(quick.reason);
  assertDbFileCurrent(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const recheck = readSchemaState(db);
    if (recheck.state === 'ok') {
      db.exec('COMMIT');
      return { created: false };
    }
    if (recheck.state === 'mismatch') throw schemaSignal(recheck.reason);
    db.exec(SCHEMA_DDL);
    const setMeta = db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
    setMeta.run('schema_version', String(SCHEMA_VERSION));
    setMeta.run('raw_offset', '0');
    setMeta.run('record_count', '0');
    setMeta.run('malformed', '0');
    setMeta.run('head_len', '0');
    setMeta.run('head_hash', sha1(Buffer.alloc(0)));
    setMeta.run('tail_len', '0');
    setMeta.run('tail_hash', sha1(Buffer.alloc(0)));
    setMeta.run('tail_ends_nl', '1');
    setMeta.run('file_dev_ino', '');
    setMeta.run('file_mtime_ns', '0');
    setMeta.run('file_ctime_ns', '0');
    setMeta.run('indexes_ready', '0');
    setMeta.run('fts_optimized', '0');
    setMeta.run('ts_monotonic', '1');
    setMeta.run('last_ts', '0');
    db.exec('COMMIT');
    return { created: true };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

function ensureIndexesReady(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'indexes_ready'").get();
  if (row && row.value === '1') return;
  let shouldOptimize = false;
  assertDbFileCurrent(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const recheck = db.prepare("SELECT value FROM meta WHERE key = 'indexes_ready'").get();
    if (!recheck || recheck.value !== '1') {
      db.exec(CREATE_INDEXES_SQL);
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('indexes_ready', '1')").run();
    }
    const optRow = db.prepare("SELECT value FROM meta WHERE key = 'fts_optimized'").get();
    const countRow = db.prepare("SELECT value FROM meta WHERE key = 'record_count'").get();
    if (!optRow || optRow.value !== '1') {
      if ((Number(countRow?.value) || 0) > 0) shouldOptimize = true;
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('fts_optimized', '1')").run();
    }
    assertDbFileCurrent(db);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
  if (shouldOptimize) {
    try {
      db.exec("INSERT INTO records_fts(records_fts) VALUES('optimize')");
    } catch {}
  }
}

function readUpTo(fd, position, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, buf, got, length - got, position + got);
    if (n <= 0) break;
    got += n;
  }
  return got === length ? buf : buf.subarray(0, got);
}

function parseRecordChunk(chunk) {
  const text = chunk.toString('utf8');
  const lines = text.split('\n');
  const records = [];
  let malformedInc = 0;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      malformedInc += 1;
      continue;
    }
    if (!record || record.v !== 1) continue;
    const key = normalizeKey(record.conversationKey);
    if (!key) continue;
    const ts = Number(record.ts);
    if (!Number.isSafeInteger(ts) || ts <= 0) continue;
    records.push({
      ...record,
      conversationKey: key,
      ts,
      direction: record.direction === 'out' ? 'out' : 'in',
      text: String(record.text ?? ''),
    });
  }
  return { records, malformedInc };
}

function parseRawLineBuffer(buf) {
  const trimmed = buf.toString('utf8').trim();
  if (!trimmed) return null;
  let record;
  try {
    record = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!record || record.v !== 1) return null;
  const key = normalizeKey(record.conversationKey);
  if (!key) return null;
  const ts = Number(record.ts);
  if (!Number.isSafeInteger(ts) || ts <= 0) return null;
  return {
    ...record,
    conversationKey: key,
    ts,
    direction: record.direction === 'out' ? 'out' : 'in',
    text: String(record.text ?? ''),
  };
}

function scanRawLines(file, onLine) {
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd, { bigint: true });
    const size = Number(st.size);
    if (size <= 0) return;
    const chunkSize = 1024 * 1024;
    let pos = 0;
    let carry = Buffer.alloc(0);
    while (pos < size) {
      const want = Math.min(chunkSize, size - pos);
      const buf = readUpTo(fd, pos, want);
      if (!buf.length) break;
      const data = carry.length ? Buffer.concat([carry, buf]) : buf;
      const base = pos - carry.length;
      let from = 0;
      while (true) {
        const nl = data.indexOf(0x0a, from);
        if (nl < 0) break;
        onLine(data.subarray(from, nl), base + from);
        from = nl + 1;
      }
      carry = Buffer.from(data.subarray(from));
      pos += buf.length;
    }
    if (carry.length) onLine(carry, pos - carry.length);
  } finally {
    fs.closeSync(fd);
  }
}

function countRawValidRecords(file) {
  let count = 0;
  try {
    scanRawLines(file, (lineBuf) => {
      if (parseRawLineBuffer(lineBuf)) count += 1;
    });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return count;
}

function readRawWithPooledFd(file, position, length) {
  if (length <= 0) return Buffer.alloc(0);
  const entry = rawFilePool.get(poolKeyFor(file));
  if (entry && !entry.closed) {
    let st = null;
    try { st = fs.statSync(file, { bigint: true }); } catch {}
    if (st && entry.identity === fileIdentityOf(st)) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      entry.lastUsed = ++poolClock;
      try {
        return readUpTo(entry.fd, position, length);
      } finally {
        scheduleRawIdleClose(entry);
      }
    }
    closeRawEntry(entry);
  }
  const fd = fs.openSync(file, 'r');
  try {
    return readUpTo(fd, position, length);
  } finally {
    fs.closeSync(fd);
  }
}

function readTailBefore(file, offset, maxBytes = TAIL_BYTES) {
  const len = Math.min(Math.max(0, Number(offset) || 0), maxBytes);
  if (len <= 0) return Buffer.alloc(0);
  return readRawWithPooledFd(file, offset - len, len);
}

function readByteAt(file, position) {
  const buf = readRawWithPooledFd(file, position, 1);
  return buf.length === 1 ? buf[0] : -1;
}

function validateIndexFingerprint(db, rawFile, stat, meta) {
  const offset = Number(meta.raw_offset) || 0;
  const size = Number(stat.size) || 0;
  if (size < offset) throw rebuildSignal('raw file shrunk below indexed offset');
  if (offset <= 0) return;

  const identity = fileIdentityOf(stat);
  const storedIdentity = String(meta.file_dev_ino || '');
  if (storedIdentity && storedIdentity !== identity) {
    throw rebuildSignal('raw file identity changed (inode)');
  }
  const storedMtimeNs = String(meta.file_mtime_ns ?? '');
  const mtimeNs = String(stat.mtimeNs ?? '');
  const storedCtimeNs = String(meta.file_ctime_ns ?? '');
  const ctimeNs = String(stat.ctimeNs ?? '');
  if (size === offset && storedMtimeNs && storedMtimeNs !== '0') {
    if (mtimeNs !== storedMtimeNs) {
      throw rebuildSignal('raw file modified in place (mtime changed)');
    }
    if (!storedCtimeNs || storedCtimeNs === '0' || ctimeNs !== storedCtimeNs) {
      throw rebuildSignal('raw file modified in place (ctime changed)');
    }
    if (storedIdentity && storedIdentity === identity) {
      const nowNs = BigInt(Date.now()) * 1_000_000n;
      const racy = isRecentTimestampNs(stat.mtimeNs, nowNs)
        || isRecentTimestampNs(stat.ctimeNs, nowNs);
      // 时间戳远离现在且大小、inode、mtime、ctime 都没变，才敢跳过内容哈希。
      // 处在 racy 窗口内时必须继续往下比对开头和末尾哈希。
      if (!racy) return;
    }
  }

  const oldHeadLen = Number(meta.head_len) || 0;
  if (oldHeadLen > 0) {
    const len = Math.min(oldHeadLen, size);
    const cur = readRawWithPooledFd(rawFile, 0, len);
    if (cur.length < oldHeadLen || sha1(cur) !== String(meta.head_hash || '')) {
      throw rebuildSignal('raw file prefix changed');
    }
  }

  const expectedTailLen = Math.min(offset, TAIL_BYTES);
  const storedTailLen = Number(meta.tail_len);
  if (!meta.tail_hash || !Number.isFinite(storedTailLen) || storedTailLen !== expectedTailLen) {
    throw rebuildSignal('raw file tail marker missing or length changed');
  }
  const tail = readTailBefore(rawFile, offset, expectedTailLen);
  if (tail.length !== expectedTailLen || sha1(tail) !== String(meta.tail_hash)) {
    throw rebuildSignal('raw file content before indexed offset changed');
  }
  if (meta.tail_ends_nl === '1') {
    if (tail[tail.length - 1] !== 0x0a) {
      throw rebuildSignal('indexed offset is not at a line end');
    }
  } else if (meta.tail_ends_nl === '0' && size > offset) {
    if (readByteAt(rawFile, offset) !== 0x0a) {
      throw rebuildSignal('raw file line boundary changed after indexed tail');
    }
  }
}

function syncIndex(db, rawFile) {
  let stat;
  try {
    stat = fs.statSync(rawFile, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  let meta = readMeta(db);
  const quickOffset = Number(meta.raw_offset) || 0;
  if (Number(stat.size) < quickOffset) throw rebuildSignal('raw file shrunk below indexed offset');
  validateIndexFingerprint(db, rawFile, stat, meta);
  if (Number(stat.size) === quickOffset) return;

  const startOffset = Number(meta.raw_offset) || 0;
  const oldHeadLen = Number(meta.head_len) || 0;
  const oldHeadHash = String(meta.head_hash || '');

  try {
    stat = fs.statSync(rawFile, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  const initialSize = Number(stat.size);
  if (initialSize < startOffset) throw rebuildSignal('raw file shrunk below indexed offset');
  if (oldHeadLen > 0 && initialSize < oldHeadLen) throw rebuildSignal('raw file shorter than indexed prefix');
  if (initialSize === startOffset) return;

  let headBuf = Buffer.alloc(0);
  if (initialSize > 0) {
    const readLen = Math.min(HEAD_BYTES, initialSize);
    headBuf = readRawWithPooledFd(rawFile, 0, readLen);
  }
  if (oldHeadLen > 0) {
    const current = headBuf.subarray(0, Math.min(oldHeadLen, headBuf.length));
    if (current.length < oldHeadLen || sha1(current) !== oldHeadHash) {
      throw rebuildSignal('raw file prefix changed');
    }
  }
  const newHeadLen = Math.min(HEAD_BYTES, headBuf.length);
  const newHeadHash = sha1(headBuf.subarray(0, newHeadLen));

  const initialIdentity = fileIdentityOf(stat);
  let tailBuf = readTailBefore(rawFile, startOffset, Math.min(startOffset, TAIL_BYTES));
  const fd = fs.openSync(rawFile, 'r');
  try {
    let curOffset = startOffset;
    while (true) {
      let fdStat;
      try {
        fdStat = fs.fstatSync(fd, { bigint: true });
      } catch (error) {
        if (error?.code === 'ENOENT') throw rebuildSignal('raw file disappeared during sync');
        throw error;
      }
      let sizeNow = Number(fdStat.size);
      if (sizeNow < curOffset) throw rebuildSignal('raw file shrunk during sync');
      if (sizeNow <= curOffset) break;

      const want = Math.min(BATCH_READ_BYTES, sizeNow - curOffset);
      let buf = readUpTo(fd, curOffset, want);
      if (!buf.length) break;

      let lastNl = buf.lastIndexOf(0x0a);
      let completeLen = lastNl + 1;
      if (completeLen === 0 && curOffset + buf.length < sizeNow && buf.length < MAX_SINGLE_LINE_BYTES) {
        while (lastNl < 0 && curOffset + buf.length < sizeNow && buf.length < MAX_SINGLE_LINE_BYTES) {
          const remaining = Math.min(BATCH_READ_BYTES, sizeNow - curOffset - buf.length);
          if (remaining <= 0) break;
          const more = readUpTo(fd, curOffset + buf.length, remaining);
          if (!more.length) break;
          buf = Buffer.concat([buf, more]);
          lastNl = buf.lastIndexOf(0x0a);
          completeLen = lastNl + 1;
        }
      }

      if (completeLen === 0) {
        // 无换行：若已到当前可见 EOF，只有完整合法 JSON 或纯空白才推进；否则当作半行保留。
        if (curOffset + buf.length >= sizeNow) {
          const tail = buf.toString('utf8').trim();
          if (!tail) {
            completeLen = buf.length;
          } else {
            try {
              JSON.parse(tail);
              completeLen = buf.length;
            } catch {
              completeLen = 0;
            }
          }
        }
      }
      if (completeLen <= 0) break;

      const chunk = buf.subarray(0, completeLen);
      const nextOffset = curOffset + completeLen;
      const { records, malformedInc } = parseRecordChunk(chunk);
      let nextTailBuf = Buffer.concat([tailBuf, chunk]);
      if (nextTailBuf.length > TAIL_BYTES) nextTailBuf = nextTailBuf.subarray(nextTailBuf.length - TAIL_BYTES);
      const nextTailHash = sha1(nextTailBuf);
      const nextTailEndsNl = chunk.length > 0 && chunk[chunk.length - 1] === 0x0a ? '1' : '0';

      assertDbFileCurrent(db);
      db.exec('BEGIN IMMEDIATE');
      try {
        assertDbFileCurrent(db);
        const offsetRow = db.prepare("SELECT value FROM meta WHERE key = 'raw_offset'").get();
        const dbOffset = Number(offsetRow?.value) || 0;
        if (dbOffset !== curOffset) {
          db.exec('ROLLBACK');
          curOffset = dbOffset;
          tailBuf = readTailBefore(rawFile, curOffset, Math.min(curOffset, TAIL_BYTES));
          continue;
        }
        const insertRecord = db.prepare(INSERT_RECORD_SQL);
        const insertFts = db.prepare('INSERT INTO records_fts(rowid, chars) VALUES (?, ?)');
        let inserted = 0;
        for (const record of records) {
          const prepared = recordToRow(record);
          const info = insertRecord.run(...prepared.values);
          insertFts.run(Number(info.lastInsertRowid), prepared.fts);
          inserted += 1;
        }
        const currentMeta = readMeta(db);
        const setMeta = db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
        let mono = currentMeta.ts_monotonic === '1';
        let lastTs = Number(currentMeta.last_ts) || 0;
        for (const record of records) {
          if (lastTs && record.ts < lastTs) mono = false;
          if (record.ts > lastTs) lastTs = record.ts;
        }
        const stNow = fs.statSync(rawFile, { bigint: true });
        if (fileIdentityOf(stNow) !== initialIdentity) {
          db.exec('ROLLBACK');
          throw rebuildSignal('raw file identity changed during sync');
        }
        setMeta.run('raw_offset', String(nextOffset));
        setMeta.run('record_count', String((Number(currentMeta.record_count) || 0) + inserted));
        setMeta.run('malformed', String((Number(currentMeta.malformed) || 0) + malformedInc));
        setMeta.run('head_len', String(newHeadLen));
        setMeta.run('head_hash', newHeadHash);
        setMeta.run('tail_len', String(nextTailBuf.length));
        setMeta.run('tail_hash', nextTailHash);
        setMeta.run('tail_ends_nl', nextTailEndsNl);
        setMeta.run('file_dev_ino', initialIdentity);
        setMeta.run('file_mtime_ns', String(stNow.mtimeNs ?? '0'));
        setMeta.run('file_ctime_ns', String(stNow.ctimeNs ?? '0'));
        setMeta.run('ts_monotonic', mono ? '1' : '0');
        setMeta.run('last_ts', String(lastTs));
        assertDbFileCurrent(db);
        db.exec('COMMIT');
        curOffset = nextOffset;
        tailBuf = nextTailBuf;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

function resolveKeys(conversationKeys) {
  const list = Array.isArray(conversationKeys) ? conversationKeys : (conversationKeys ? [conversationKeys] : []);
  const keys = new Set();
  for (const raw of list) {
    const key = normalizeKey(raw);
    if (key) keys.add(key);
  }
  return keys;
}

function matches(record, { keys, terms, since, until, direction, statuses }) {
  if (keys.size && !keys.has(record.conversationKey)) return false;
  if (since != null && record.ts < since) return false;
  if (until != null && record.ts > until) return false;
  if (direction && record.direction !== direction) return false;
  if (statuses.size && !statuses.has(record.status)) return false;
  if (terms.length) {
    const haystack = `${record.text}\n${record.senderName}`.toLowerCase();
    for (const term of terms) if (!haystack.includes(term)) return false;
  }
  return true;
}

function makeCoverage(from, to, count) {
  const fromTs = Number(from) || 0;
  const toTs = Number(to) || 0;
  return {
    from: fromTs,
    to: toTs,
    fromIso: fromTs ? new Date(fromTs).toISOString() : null,
    toIso: toTs ? new Date(toTs).toISOString() : null,
    count,
  };
}

function compareAsc(a, b) {
  const tsDiff = a.rec.ts - b.rec.ts;
  if (tsDiff) return tsDiff;
  const ma = a.rec.messageId || '';
  const mb = b.rec.messageId || '';
  const cmp = String(ma).localeCompare(String(mb));
  if (cmp) return cmp;
  return a.id - b.id;
}

class TopK {
  constructor(limit, compare) {
    this.limit = Math.max(0, Math.trunc(limit));
    this.compare = compare;
    this.heap = [];
  }

  push(item) {
    if (this.limit <= 0) return;
    const heap = this.heap;
    const compare = this.compare;
    if (heap.length < this.limit) {
      heap.push(item);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (compare(heap[i], heap[p]) > 0) {
          [heap[i], heap[p]] = [heap[p], heap[i]];
          i = p;
        } else break;
      }
      return;
    }
    if (compare(item, heap[0]) < 0) {
      heap[0] = item;
      let i = 0;
      const n = heap.length;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let worst = i;
        if (l < n && compare(heap[l], heap[worst]) > 0) worst = l;
        if (r < n && compare(heap[r], heap[worst]) > 0) worst = r;
        if (worst === i) break;
        [heap[i], heap[worst]] = [heap[worst], heap[i]];
        i = worst;
      }
    }
  }

  sorted() {
    return this.heap.slice().sort(this.compare);
  }
}

function buildSqlSpec({ keys, terms, since, until, direction, statuses }, { useTempIds = false } = {}) {
  const fromParts = [];
  const where = [];
  const binds = [];
  if (terms.length && useTempIds) {
    fromParts.push('temp.__mid_ids JOIN records r ON r.id = temp.__mid_ids.id');
  } else if (terms.length) {
    fromParts.push('records_fts JOIN records r ON r.id = records_fts.rowid');
    where.push('records_fts MATCH ?');
    binds.push(makeFtsQuery(terms));
  } else {
    fromParts.push('records r');
  }
  if (keys.size) {
    where.push(`r.conversation_key IN (${Array.from(keys).map(() => '?').join(', ')})`);
    binds.push(...keys);
  }
  if (since != null) {
    where.push('r.ts >= ?');
    binds.push(since);
  }
  if (until != null) {
    where.push('r.ts <= ?');
    binds.push(until);
  }
  if (direction) {
    where.push('r.direction = ?');
    binds.push(direction);
  }
  if (statuses.size) {
    where.push(`r.status IN (${Array.from(statuses).map(() => '?').join(', ')})`);
    binds.push(...statuses);
  }
  return {
    fromSql: fromParts.join(' '),
    whereSql: where.length ? where.join(' AND ') : '1 = 1',
    binds,
  };
}

function getScopeCoverage(db, keys, meta) {
  if (!keys.size) {
    const total = Number(meta.record_count) || 0;
    let from = 0;
    let to = 0;
    if (total > 0) {
      from = Number(db.prepare('SELECT MIN(ts) AS mn FROM records').get()?.mn) || 0;
      to = Number(db.prepare('SELECT MAX(ts) AS mx FROM records').get()?.mx) || 0;
    }
    return { scanned: total, coverage: makeCoverage(from, to, total) };
  }
  const list = Array.from(keys);
  const ph = list.map(() => '?').join(', ');
  const row = db.prepare(`SELECT COUNT(*) AS c, MIN(ts) AS mn, MAX(ts) AS mx FROM records WHERE conversation_key IN (${ph})`).get(...list);
  const count = Number(row?.c) || 0;
  return { scanned: count, coverage: makeCoverage(row?.mn, row?.mx, count) };
}

function selectAllRows(db, spec) {
  const sql = `SELECT r.* FROM ${spec.fromSql} WHERE ${spec.whereSql}`;
  const rows = db.prepare(sql).all(...spec.binds);
  return rows.map((row) => ({ id: Number(row.id), rec: rowToRecord(row) }));
}

function countRows(db, spec, p = null) {
  if (
    p && p.terms.length && !p.keys.size && p.since == null && p.until == null
    && !p.direction && !p.statuses.size
  ) {
    return Number(db.prepare('SELECT COUNT(*) AS c FROM records_fts WHERE records_fts MATCH ?').get(makeFtsQuery(p.terms))?.c) || 0;
  }
  const sql = `SELECT COUNT(*) AS c FROM ${spec.fromSql} WHERE ${spec.whereSql}`;
  return Number(db.prepare(sql).get(...spec.binds)?.c) || 0;
}

function makeTempMatchIds(db, terms) {
  db.exec('DROP TABLE IF EXISTS temp.__mid_ids');
  db.exec('CREATE TEMP TABLE __mid_ids (id INTEGER PRIMARY KEY)');
  const info = db.prepare('INSERT INTO temp.__mid_ids(id) SELECT rowid FROM records_fts WHERE records_fts MATCH ?').run(makeFtsQuery(terms));
  return Number(info.changes) || 0;
}

function fetchPageByGroupsInfo(db, spec, { desc, start, max, orderByRowid = false }) {
  if (max <= 0) return { items: [], totalKnown: null };
  const dirSql = desc ? 'DESC' : 'ASC';
  const orderSql = orderByRowid ? `records_fts.rowid ${dirSql}` : `r.ts ${dirSql}, r.id ${dirSql}`;
  const chunkSize = Math.max(256, Math.min(4096, Math.max(256, start + max + 32)));
  let cursor = 0;
  let skip = Math.max(0, Math.trunc(start));
  const out = [];
  let currentTs = null;
  let currentRows = [];
  let totalKnown = null;

  function consumeGroup(rows) {
    if (!rows.length) return false;
    if (rows.length === 1) {
      if (skip > 0) {
        skip -= 1;
        return false;
      }
      out.push(rowToRecord(rows[0]));
      return out.length >= max;
    }
    const items = rows.map((row) => ({ id: Number(row.id), rec: rowToRecord(row) }));
    items.sort((a, b) => {
      const ma = a.rec.messageId || '';
      const mb = b.rec.messageId || '';
      const cmp = String(ma).localeCompare(String(mb));
      if (desc) return (-cmp) || (b.id - a.id);
      return cmp || (a.id - b.id);
    });
    if (skip >= items.length) {
      skip -= items.length;
      return false;
    }
    for (let i = skip; i < items.length && out.length < max; i += 1) out.push(items[i].rec);
    skip = 0;
    return out.length >= max;
  }

  while (true) {
    const sql = `SELECT r.* FROM ${spec.fromSql} WHERE ${spec.whereSql} ORDER BY ${orderSql} LIMIT ? OFFSET ?`;
    const rows = db.prepare(sql).all(...spec.binds, chunkSize, cursor);
    if (!rows.length) {
      totalKnown = cursor;
      consumeGroup(currentRows);
      break;
    }
    cursor += rows.length;
    const exhaustedChunk = rows.length < chunkSize;
    if (exhaustedChunk) totalKnown = cursor;
    for (const row of rows) {
      const ts = Number(row.ts);
      if (currentTs === null) currentTs = ts;
      if (ts !== currentTs) {
        const filled = consumeGroup(currentRows);
        currentRows = [];
        currentTs = ts;
        if (filled) return { items: out, totalKnown };
      }
      currentRows.push(row);
    }
    if (out.length >= max) return { items: out, totalKnown };
    if (exhaustedChunk) {
      consumeGroup(currentRows);
      currentRows = [];
      break;
    }
  }
  return { items: out, totalKnown };
}

function fetchPageByGroups(db, spec, opts) {
  return fetchPageByGroupsInfo(db, spec, opts).items;
}

function collectParams(params = {}) {
  const {
    conversationKeys = [], keyword = '', since = null, until = null,
    direction = '', status = '', order = 'desc', hidden = null,
  } = params;
  const keys = resolveKeys(conversationKeys);
  const terms = String(keyword ?? '').toLowerCase().split(/\s+/).map((x) => x.trim()).filter(Boolean);
  const statuses = new Set(
    (Array.isArray(status) ? status : String(status ?? '').split(','))
      .map((x) => String(x).trim()).filter(Boolean)
  );
  const isHidden = typeof hidden === 'function' ? hidden : null;
  return { keys, terms, since, until, direction, statuses, order, isHidden };
}

function canUseSqlParams(p) {
  if (p.since != null && (typeof p.since !== 'number' || !Number.isFinite(p.since))) return false;
  if (p.until != null && (typeof p.until !== 'number' || !Number.isFinite(p.until))) return false;
  if (p.direction && typeof p.direction !== 'string') return false;
  if (p.keys.size > 900 || p.statuses.size > 900) return false;
  return true;
}

  // 多词查询时把更长的词放前面：编码后每个字符都是一个 token，更长/更具体的词通常更稀有。
  // 不在这里查询 fts5vocab：在 1 GB 索引上它会扫描全部 segment（实测约 1-4 秒）。
  function orderTermsForFts(db, terms) {
    if (terms.length <= 1) return terms;
    return terms.slice().sort((a, b) => (b.length - a.length) || a.localeCompare(b));
  }

  function runCollect(db, params, meta, { scanMode = false } = {}) {
  const p = collectParams(params);
  const order = p.order === 'asc' ? 'asc' : 'desc';
  const desc = order !== 'asc';
  if (canUseSqlParams(p) && p.terms.length > 1) p.terms = orderTermsForFts(db, p.terms);
  const scope = canUseSqlParams(p)
    ? getScopeCoverage(db, p.keys, meta)
    : getScopeCoverage(db, new Set(), meta);
  const totalStore = Number(meta.record_count) || 0;

  let items = [];
  let total = 0;

  if (canUseSqlParams(p)) {
    const spec = buildSqlSpec(p);
    if (p.isHidden) {
      const finalCmp = desc ? (a, b) => -compareAsc(a, b) : compareAsc;
      const start = scanMode ? 0 : Math.max(0, Math.trunc(Number(params.offset) || 0));
      const max = scanMode ? 20000 : Math.min(500, Math.max(1, Number(params.limit) || 50));
      const need = Math.trunc(Number(max) || 0);
      const keep = start + need;
      const top = new TopK(keep, finalCmp);
      const stmt = db.prepare(`SELECT r.* FROM ${spec.fromSql} WHERE ${spec.whereSql}`);
      for (const row of stmt.iterate(...spec.binds)) {
        const rec = rowToRecord(row);
        if (p.isHidden(rec)) continue;
        total += 1;
        top.push({ id: Number(row.id), rec });
      }
      const sorted = top.sorted();
      if (scanMode) {
        items = sorted.slice(0, 20000).map((x) => x.rec);
      } else {
        const startInt = Math.max(0, Math.trunc(Number(params.offset) || 0));
        items = sorted.slice(startInt, startInt + Math.trunc(need)).map((x) => x.rec);
      }
    } else if (p.terms.length) {
      if (meta.ts_monotonic === '1') {
        const start = scanMode ? 0 : Math.max(0, Number(params.offset) || 0);
        const max = scanMode ? 20000 : Math.min(500, Math.max(1, Number(params.limit) || 50));
        const pageInfo = fetchPageByGroupsInfo(db, spec, { desc, start, max, orderByRowid: true });
        items = pageInfo.items;
        total = pageInfo.totalKnown != null ? pageInfo.totalKnown : countRows(db, spec, p);
      } else {
        const inserted = makeTempMatchIds(db, p.terms);
        const tempSpec = buildSqlSpec(p, { useTempIds: true });
        const hasFilters = p.keys.size || p.since != null || p.until != null || p.direction || p.statuses.size;
        total = hasFilters ? countRows(db, tempSpec, null) : inserted;
        if (total > 0) {
          if (total <= FETCH_ALL_LIMIT) {
            const all = selectAllRows(db, tempSpec);
            const finalCmp = desc ? (a, b) => -compareAsc(a, b) : compareAsc;
            all.sort(finalCmp);
            if (scanMode) {
              items = all.slice(0, 20000).map((x) => x.rec);
            } else {
              const start = Math.max(0, Number(params.offset) || 0);
              const max = Math.min(500, Math.max(1, Number(params.limit) || 50));
              items = all.slice(start, start + max).map((x) => x.rec);
            }
          } else if (scanMode) {
            items = fetchPageByGroups(db, tempSpec, { desc, start: 0, max: 20000 });
          } else {
            const start = Math.max(0, Number(params.offset) || 0);
            const max = Math.min(500, Math.max(1, Number(params.limit) || 50));
            items = fetchPageByGroups(db, tempSpec, { desc, start, max });
          }
        }
      }
    } else {
      total = countRows(db, spec, p);
      if (total > 0) {
        if (total <= 256) {
          const all = selectAllRows(db, spec);
          const finalCmp = desc ? (a, b) => -compareAsc(a, b) : compareAsc;
          all.sort(finalCmp);
          if (scanMode) {
            items = all.slice(0, 20000).map((x) => x.rec);
          } else {
            const start = Math.max(0, Number(params.offset) || 0);
            const max = Math.min(500, Math.max(1, Number(params.limit) || 50));
            items = all.slice(start, start + max).map((x) => x.rec);
          }
        } else if (scanMode) {
          items = fetchPageByGroups(db, spec, { desc, start: 0, max: 20000 });
        } else {
          const start = Math.max(0, Number(params.offset) || 0);
          const max = Math.min(500, Math.max(1, Number(params.limit) || 50));
          items = fetchPageByGroups(db, spec, { desc, start, max });
        }
      }
    }
    return { p, scope, totalStore, total, items };
  }

  // 罕见参数类型（非数字时间等）退回全量 JS 语义，保持与原实现完全一致。
  const allRows = db.prepare('SELECT r.* FROM records r').all();
  const filtered = [];
  let scanned = 0;
  let coverageFrom = 0;
  let coverageTo = 0;
  for (const row of allRows) {
    const rec = rowToRecord(row);
    if (p.keys.size && !p.keys.has(rec.conversationKey)) continue;
    scanned += 1;
    if (!coverageFrom || rec.ts < coverageFrom) coverageFrom = rec.ts;
    if (!coverageTo || rec.ts > coverageTo) coverageTo = rec.ts;
    if (p.isHidden && p.isHidden(rec)) continue;
    if (!matches(rec, {
      keys: p.keys, terms: p.terms, since: p.since, until: p.until,
      direction: p.direction, statuses: p.statuses,
    })) continue;
    filtered.push(rec);
  }
  filtered.sort((a, b) => (a.ts - b.ts) || ((a.messageId || '').localeCompare(b.messageId || '')));
  if (order !== 'asc') filtered.reverse();
  total = filtered.length;
  if (scanMode) {
    items = filtered.slice(0, 20000);
  } else {
    const start = Math.max(0, Number(params.offset) || 0);
    const max = Math.min(500, Math.max(1, Number(params.limit) || 50));
    items = filtered.slice(start, start + max);
  }
  return {
    p,
    scope: { scanned, coverage: makeCoverage(coverageFrom, coverageTo, scanned) },
    totalStore: allRows.length,
    total,
    items,
  };
}

/**
 * @param {{file:string, indexFile?:string, log?:(...args:any[])=>void, maxText?:number, busyTimeoutMs?:number}} opts
 */
export function createMessageHistory({
  file,
  indexFile = '',
  log = () => {},
  maxText = DEFAULT_MAX_TEXT,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  hidden = null,
  sealedFile = '',
  stateDir = '',
  dbPath = '',
  memoryV2 = false,
  sealedEnabled = true,
  forgetEnabled = true,
} = {}) {
  if (!file) throw new Error('message-history: file 不能为空');
  // M4: the sealed/forgot list is separate; when it is empty this predicate is null
  // and every existing query/scan/iterate path remains untouched.
  const m4Checker = createHiddenChecker({
    sealedFile,
    stateDir,
    dbPath,
    historyFile: file,
    log,
    memoryV2,
    sealed: sealedEnabled === false ? { enabled: false } : undefined,
    forget: forgetEnabled === false ? { enabled: false } : undefined,
  });
  const constructorHidden = typeof hidden === 'function' ? hidden : null;
  function effectiveHidden(perCall) {
    // Fast path for the default empty list: only touch disk again when the list
    // already existed or has appeared; otherwise repeat queries stay allocation-free.
    const snap = m4Checker.snapshot();
    if (!snap || snap.exists || (snap.file && fs.existsSync(snap.file))) {
      try { m4Checker.refresh(); } catch {}
    }
    const m4Active = m4Checker.unreadable() || m4Checker.hasEntries();
    const per = typeof perCall === 'function' ? perCall : null;
    if (!m4Active && !constructorHidden && !per) return null;
    return (rec) => {
      if (m4Active) {
        try { if (m4Checker(rec)) return true; } catch { return true; }
      }
      if (constructorHidden) {
        try { if (constructorHidden(rec) === true) return true; } catch {}
      }
      if (per) {
        // Preserve the existing query/scan contract: a caller-supplied hidden
        // predicate that throws makes that read report unavailable.
        if (per(rec) === true) return true;
      }
      return false;
    };
  }
  const dbFile = indexFileFor(file, indexFile);
  const sqliteBusyTimeoutMs = Number.isFinite(Number(busyTimeoutMs))
    ? Math.max(0, Math.trunc(Number(busyTimeoutMs)))
    : DEFAULT_BUSY_TIMEOUT_MS;

  function emitLog(message) {
    try { log(message); } catch {}
  }

  function markUnavailable(result, reason) {
    if (!result || typeof result !== 'object') return result;
    result.unavailable = true;
    result.unavailableReason = reason;
    result.reason = reason;
    if ('emptyStore' in result) result.emptyStore = false;
    return result;
  }

  function markIncomplete(result, info) {
    if (!result || typeof result !== 'object') return result;
    if (result.unavailable) return result;
    result.incomplete = true;
    result.partial = true;
    result.stale = true;
    result.incompleteReason = info?.reason || '索引暂时落后于原始文件';
    if (info?.pendingBytes != null) result.pendingBytes = info.pendingBytes;
    if ('emptyStore' in result) result.emptyStore = false;
    return result;
  }

  function statRaw() {
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) return { exists: true, error: '原始路径不是普通文件' };
      return { exists: true, size: st.size };
    } catch (error) {
      if (error?.code === 'ENOENT') return { exists: false, size: 0 };
      return { exists: false, error: String(error?.message ?? error) };
    }
  }

  function canReadRaw() {
    try {
      fs.accessSync(file, fs.constants.R_OK);
      return null;
    } catch (error) {
      return String(error?.message ?? error);
    }
  }

  // 索引打不开/被锁时用原始文件本身做「会话 + 编号」去重。
  // 只缓存每条消息在原始文件中的偏移，避免重复扫描整份历史。
  let rawDedupeCache = null;

  function refreshRawDedupeCache() {
    let st;
    try {
      st = fs.statSync(file, { bigint: true });
    } catch {
      rawDedupeCache = null;
      return null;
    }
    const identity = fileIdentityOf(st);
    const size = Number(st.size);
    const mtimeNs = String(st.mtimeNs ?? '');
    const ctimeNs = String(st.ctimeNs ?? '');
    if (
      rawDedupeCache
      && rawDedupeCache.identity === identity
      && rawDedupeCache.size === size
      && rawDedupeCache.mtimeNs === mtimeNs
      && rawDedupeCache.ctimeNs === ctimeNs
    ) {
      return rawDedupeCache;
    }
    const map = new Map();
    try {
      scanRawLines(file, (lineBuf, lineOffset) => {
        const rec = parseRawLineBuffer(lineBuf);
        if (!rec) return;
        const id = rec.messageId != null ? String(rec.messageId).trim() : '';
        if (!id) return;
        map.set(`${rec.conversationKey}\u0000${id}`, lineOffset);
      });
    } catch {
      rawDedupeCache = null;
      return null;
    }
    rawDedupeCache = { identity, size, mtimeNs, ctimeNs, map };
    return rawDedupeCache;
  }

  function readRawRecordAtOffset(offset) {
    const fd = fs.openSync(file, 'r');
    try {
      const st = fs.fstatSync(fd, { bigint: true });
      const size = Number(st.size);
      if (offset < 0 || offset >= size) return null;
      const parts = [];
      let pos = offset;
      const step = 64 * 1024;
      let total = 0;
      while (pos < size && total < MAX_SINGLE_LINE_BYTES) {
        const want = Math.min(step, size - pos);
        const buf = Buffer.allocUnsafe(want);
        const got = fs.readSync(fd, buf, 0, want, pos);
        if (got <= 0) break;
        const slice = buf.subarray(0, got);
        const nl = slice.indexOf(0x0a);
        if (nl >= 0) {
          parts.push(slice.subarray(0, nl));
          break;
        }
        parts.push(slice);
        total += got;
        pos += got;
        if (got < want) break;
      }
      if (!parts.length) return null;
      return parseRawLineBuffer(Buffer.concat(parts));
    } finally {
      fs.closeSync(fd);
    }
  }

  function findRawDuplicate(conversationKey, messageId) {
    if (!messageId) return null;
    const id = String(messageId).trim();
    if (!id) return null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const cache = refreshRawDedupeCache();
      if (!cache) return null;
      const lineOffset = cache.map.get(`${conversationKey}\u0000${id}`);
      if (lineOffset == null) return null;
      const rec = readRawRecordAtOffset(lineOffset);
      if (rec && rec.conversationKey === conversationKey
        && String(rec.messageId ?? '').trim() === id) {
        return rec;
      }
      // 文件在两次读取之间变过：刷新一次再判断。
      rawDedupeCache = null;
    }
    return null;
  }

  function noteRawAppend(appendInfo, conversationKey, messageId) {
    if (!rawDedupeCache) return;
    if (rawDedupeCache.identity !== appendInfo.identity
      || rawDedupeCache.size !== appendInfo.sizeBefore) {
      rawDedupeCache = null;
      return;
    }
    const id = messageId != null ? String(messageId).trim() : '';
    if (id) rawDedupeCache.map.set(`${conversationKey}\u0000${id}`, appendInfo.lineOffset);
    rawDedupeCache.size = appendInfo.sizeAfter;
    rawDedupeCache.mtimeNs = appendInfo.mtimeNs;
    rawDedupeCache.ctimeNs = appendInfo.ctimeNs;
  }

  function appendRecordLine(record) {
    const { entry, st: statBefore } = acquireRawAppendHandle(file);
    const fd = entry.fd;
    let sizeBefore = statBefore ? Number(statBefore.size) : 0;
    let prefix = '';
    try {
      if (sizeBefore > 0) {
        let lastByte = readLastByteAt(fd, sizeBefore);
        if (lastByte >= 0 && lastByte !== 0x0a) {
          // 末尾不是换行：可能是另一进程正写到一半，先短暂等待再复查大小和最后一个字节；
          // 只有等完仍不是换行（真正的半行）才补换行，避免并发写时多插空行。
          const deadline = performance.now() + TAIL_RECHECK_MAX_MS;
          while (true) {
            const remaining = deadline - performance.now();
            if (remaining <= 0) break;
            sleepSyncMs(Math.min(TAIL_RECHECK_INTERVAL_MS, remaining));
            const stNow = fs.fstatSync(fd, { bigint: true });
            sizeBefore = Number(stNow.size);
            if (sizeBefore <= 0) {
              lastByte = -1;
              break;
            }
            lastByte = readLastByteAt(fd, sizeBefore);
            if (lastByte === 0x0a) break;
          }
          if (sizeBefore > 0 && lastByte >= 0 && lastByte !== 0x0a) prefix = '\n';
        }
      }
      const line = JSON.stringify(record) + '\n';
      const payload = prefix + line;
      const buf = Buffer.from(payload, 'utf8');
      let written = 0;
      while (written < buf.length) {
        written += fs.writeSync(fd, buf, written, buf.length - written);
      }
      const st = fs.fstatSync(fd, { bigint: true });
      const sizeAfter = Number(st.size);
      const mtimeNs = String(st.mtimeNs ?? '');
      const ctimeNs = String(st.ctimeNs ?? '');
      const identity = fileIdentityOf(st);
      const lineOffset = sizeBefore + Buffer.byteLength(prefix, 'utf8');
      return { line: payload, lineJson: line, buf, sizeBefore, sizeAfter, mtimeNs, ctimeNs, identity, lineOffset };
    } finally {
      releaseRawAppendHandle(entry);
    }
  }

  function tryDirectIndexAppend(db, record, lineBuf, oldHeadBuf, expectedNewSize) {
    const prepared = recordToRow(record);
    assertDbFileCurrent(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      assertDbFileCurrent(db);
      const metaMap = readMeta(db);
      const oldOffset = Number(metaMap.raw_offset) || 0;
      if (oldOffset + lineBuf.length !== expectedNewSize || (oldOffset < HEAD_BYTES && oldHeadBuf.length !== oldOffset)) {
        db.exec('ROLLBACK');
        return { ok: false, reason: 'offset-moved' };
      }
      const newSize = expectedNewSize;
      const info = db.prepare(INSERT_RECORD_SQL).run(...prepared.values);
      db.prepare('INSERT INTO records_fts(rowid, chars) VALUES (?, ?)').run(Number(info.lastInsertRowid), prepared.fts);
      const setMeta = db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
      setMeta.run('raw_offset', String(newSize));
      setMeta.run('record_count', String((Number(metaMap.record_count) || 0) + 1));
      let mono = metaMap.ts_monotonic === '1';
      let lastTs = Number(metaMap.last_ts) || 0;
      const recordTs = Number(record.ts) || 0;
      if (lastTs && recordTs < lastTs) mono = false;
      if (recordTs > lastTs) lastTs = recordTs;
      setMeta.run('ts_monotonic', mono ? '1' : '0');
      setMeta.run('last_ts', String(lastTs));
      if (oldOffset < HEAD_BYTES) {
        const nextHead = Buffer.concat([oldHeadBuf, lineBuf]).subarray(0, HEAD_BYTES);
        setMeta.run('head_len', String(nextHead.length));
        setMeta.run('head_hash', sha1(nextHead));
      }
      const prevTail = readTailBefore(file, oldOffset, Math.min(oldOffset, TAIL_BYTES));
      let nextTail = Buffer.concat([prevTail, lineBuf]);
      if (nextTail.length > TAIL_BYTES) nextTail = nextTail.subarray(nextTail.length - TAIL_BYTES);
      const stAfter = fs.statSync(file, { bigint: true });
      setMeta.run('tail_len', String(nextTail.length));
      setMeta.run('tail_hash', sha1(nextTail));
      setMeta.run('tail_ends_nl', lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0a ? '1' : '0');
      setMeta.run('file_dev_ino', fileIdentityOf(stAfter));
      setMeta.run('file_mtime_ns', String(stAfter.mtimeNs ?? '0'));
      setMeta.run('file_ctime_ns', String(stAfter.ctimeNs ?? '0'));
      assertDbFileCurrent(db);
      db.exec('COMMIT');
      return { ok: true };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  function withSession(handler, { fallback = null, createOnMissingRaw = false, allowNullHandler = false } = {}) {
    let rebuildAttempts = 0;
    let staleAttempts = 0;
    while (true) {
      let db = null;
      let lease = null;
      let unavailableReason = null;
      let incompleteInfo = null;
      let rawInfo = { exists: false, size: 0 };

      const takeDb = () => {
        lease = acquirePooledDatabase(dbFile, sqliteBusyTimeoutMs, file);
        db = lease.db;
        if (lease.lastNotice) {
          const notice = lease.lastNotice;
          lease.lastNotice = null;
          emitLog(notice);
        }
        return db;
      };
      const dropDb = () => {
        if (lease) {
          const oldLease = lease;
          lease = null;
          db = null;
          evictPoolEntry(oldLease);
          releasePooledDatabase(oldLease);
        } else if (db) {
          closeDb(db);
          db = null;
        }
      };

      const busyIncomplete = (error, prefix) => ({
        reason: describeError(error, prefix),
        busy: true,
        pendingBytes: (() => {
          try {
            if (!db) return undefined;
            const meta = readMeta(db);
            const offset = Number(meta.raw_offset) || 0;
            const size = Number(statRaw().size) || 0;
            return Math.max(0, size - offset);
          } catch {
            return undefined;
          }
        })(),
      });

      try {
        rawInfo = statRaw();
        if (rawInfo.error) {
          unavailableReason = `原始文件读取失败：${rawInfo.error}`;
          emitLog(`[history] ${unavailableReason}`);
          if (fs.existsSync(dbFile)) {
            try {
              takeDb();
              ensureSchema(db);
            } catch (error) {
              dropDb();
              unavailableReason = describeError(error, '目录不可用');
              emitLog(`[history] ${unavailableReason}`);
            }
          }
        } else if (!rawInfo.exists && !createOnMissingRaw) {
          if (!fs.existsSync(dbFile)) {
            if (allowNullHandler) return handler(null, { rawMissing: true, rawInfo, unavailableReason: null });
            return handler(null, { rawMissing: true, rawInfo, unavailableReason: null });
          }
          takeDb();
          ensureSchema(db);
          const meta = readMeta(db);
          if ((Number(meta.record_count) || 0) > 0) {
            unavailableReason = '原始文件不存在，但目录里仍有记录';
            emitLog(`[history] ${unavailableReason}`);
          }
        } else {
          if (rawInfo.exists) {
            const readErr = canReadRaw();
            if (readErr) {
              unavailableReason = `原始文件读取失败：${readErr}`;
              emitLog(`[history] ${unavailableReason}`);
            }
          }
          if (!rawInfo.exists && createOnMissingRaw) {
            // record() 在空库上首次写入：创建空目录后再追加。
            rawInfo = { exists: false, size: 0 };
          }
          if (!fs.existsSync(dbFile)) {
            if (unavailableReason && !createOnMissingRaw) {
              // 原始文件不可读且没有目录；仍建立空目录以便明确返回 unavailable，而不是伪装空库。
              takeDb();
              ensureSchema(db);
            } else {
              takeDb();
              ensureSchema(db);
              if (rawInfo.exists && !unavailableReason) {
                try {
                  syncIndex(db, file);
                } catch (error) {
                  if (isCorruptError(error) || isRebuildSignal(error) || isStaleSignal(error)) throw error;
                  if (isBusyError(error)) {
                    incompleteInfo = busyIncomplete(error, '目录同步失败');
                    emitLog(`[history] ${incompleteInfo.reason}；先返回已有索引（不完整）`);
                  } else {
                    unavailableReason = describeError(error, '目录同步失败');
                    emitLog(`[history] ${unavailableReason}`);
                  }
                }
              }
            }
          } else {
            takeDb();
            let needsRebuild = false;
            let rebuildReason = '';
            try {
              ensureSchema(db);
              if (rawInfo.exists && !unavailableReason) {
                try {
                  syncIndex(db, file);
                } catch (error) {
                  if (isCorruptError(error) || isRebuildSignal(error) || isStaleSignal(error)) throw error;
                  if (isBusyError(error)) {
                    incompleteInfo = busyIncomplete(error, '目录同步失败');
                    emitLog(`[history] ${incompleteInfo.reason}；先返回已有索引（不完整）`);
                  } else {
                    unavailableReason = describeError(error, '目录同步失败');
                    emitLog(`[history] ${unavailableReason}`);
                  }
                }
              }
            } catch (error) {
              if (isCorruptError(error) || isRebuildSignal(error)) {
                needsRebuild = true;
                rebuildReason = error?.reason || error?.message || 'corrupt';
              } else if (isStaleSignal(error)) {
                throw error;
              } else if (isBusyError(error)) {
                incompleteInfo = incompleteInfo || busyIncomplete(error, '目录同步失败');
                emitLog(`[history] ${incompleteInfo.reason}；先返回已有索引（不完整）`);
              } else {
                unavailableReason = describeError(error, '目录不可用');
                emitLog(`[history] ${unavailableReason}`);
              }
            }
            if (needsRebuild) {
              dropDb();
              if (rebuildReason !== 'missing') {
                emitLog(`[history] 目录缺失或损坏，正在重建：${rebuildReason}`);
              }
              resetOrRemoveIndexFiles(dbFile, sqliteBusyTimeoutMs);
              takeDb();
              try {
                ensureSchema(db);
                if (rawInfo.exists) syncIndex(db, file);
              } catch (error) {
                if (isStaleSignal(error)) throw error;
                if ((isCorruptError(error) || isRebuildSignal(error)) && rebuildAttempts < 1) {
                  dropDb();
                  rebuildAttempts += 1;
                  try { resetOrRemoveIndexFiles(dbFile, sqliteBusyTimeoutMs); } catch {}
                  continue;
                }
                if (isBusyError(error)) {
                  incompleteInfo = busyIncomplete(error, '目录重建同步失败');
                  emitLog(`[history] ${incompleteInfo.reason}；先返回已有索引（不完整）`);
                } else {
                  unavailableReason = describeError(error, '目录重建失败');
                  emitLog(`[history] ${unavailableReason}`);
                  if (isCorruptError(error)) {
                    dropDb();
                  }
                }
              }
            }
          }
        }

        if (db && !unavailableReason && !incompleteInfo?.busy) {
          try {
            ensureIndexesReady(db);
          } catch (error) {
            if (isCorruptError(error) || isRebuildSignal(error) || isStaleSignal(error)) throw error;
            if (isBusyError(error)) {
              incompleteInfo = incompleteInfo || busyIncomplete(error, '目录建索引失败');
              emitLog(`[history] ${incompleteInfo.reason}；先返回已有索引（不完整）`);
            } else {
              unavailableReason = describeError(error, '目录建索引失败');
              emitLog(`[history] ${unavailableReason}`);
            }
          }
        }

        if (!db) {
          const reason = unavailableReason || '目录不可用';
          if (allowNullHandler) {
            const ctx = { rawInfo, unavailableReason: reason };
            const res = handler(null, ctx);
            return markUnavailable(res, reason);
          }
          if (fallback) return markUnavailable(fallback(reason), reason);
          const error = new Error(reason);
          error.historyUnavailable = true;
          throw error;
        }

        let result;
        const ctx = {
          rawInfo,
          unavailableReason,
          incomplete: Boolean(incompleteInfo),
          incompleteReason: incompleteInfo?.reason || '',
          pendingBytes: incompleteInfo?.pendingBytes,
          syncBusy: Boolean(incompleteInfo?.busy),
        };
        try {
          result = handler(db, ctx);
        } catch (error) {
          if (isStaleSignal(error) && staleAttempts < 2) {
            staleAttempts += 1;
            dropDb();
            continue;
          }
          if ((isCorruptError(error) || isRebuildSignal(error)) && rebuildAttempts < 1) {
            dropDb();
            rebuildAttempts += 1;
            emitLog(`[history] 索引读取损坏，正在重建：${error.message ?? error}`);
            try { resetOrRemoveIndexFiles(dbFile, sqliteBusyTimeoutMs); } catch {}
            continue;
          }
          throw error;
        }
        if (unavailableReason) markUnavailable(result, unavailableReason);
        if (incompleteInfo) markIncomplete(result, incompleteInfo);
        return result;
      } catch (error) {
        dropDb();
        if (error?.historyCallbackError) throw error;
        if (isStaleSignal(error) && staleAttempts < 2) {
          staleAttempts += 1;
          continue;
        }
        if ((isCorruptError(error) || isRebuildSignal(error)) && rebuildAttempts < 1) {
          rebuildAttempts += 1;
          emitLog(`[history] 索引损坏，正在重建：${error.message ?? error}`);
          try { resetOrRemoveIndexFiles(dbFile, sqliteBusyTimeoutMs); } catch {}
          continue;
        }
        const reason = describeError(error, '目录不可用');
        emitLog(`[history] ${reason}`);
        if (allowNullHandler) {
          const res = handler(null, { rawInfo, unavailableReason: reason });
          return markUnavailable(res, reason);
        }
        if (fallback) return markUnavailable(fallback(reason), reason);
        throw error;
      } finally {
        if (lease) releasePooledDatabase(lease);
      }
    }
  }

  function emptyQueryResult(params, { scanMode = false } = {}) {
    const p = collectParams(params);
    const order = p.order === 'asc' ? 'asc' : 'desc';
    const coverage = makeCoverage(0, 0, 0);
    if (scanMode) {
      return {
        items: [],
        total: 0,
        scanned: 0,
        truncated: false,
        coverage,
        emptyStore: true,
      };
    }
    const start = Math.max(0, Number(params.offset) || 0);
    const max = Math.min(500, Math.max(1, Number(params.limit) || 50));
    return {
      items: [],
      total: 0,
      scanned: 0,
      offset: start,
      limit: max,
      truncated: false,
      order,
      coverage,
      emptyStore: true,
    };
  }

  function load() {
    return withSession((db, ctx) => {
      if (!db) return { loaded: true, records: 0, malformed: 0 };
      const meta = readMeta(db);
      return {
        loaded: true,
        records: Number(meta.record_count) || 0,
        malformed: Number(meta.malformed) || 0,
      };
    }, {
      fallback: (reason) => markUnavailable({ loaded: true, records: 0, malformed: 0 }, reason),
    });
  }

  function append(record) {
    return appendRecordLine(record).line;
  }

  /**
   * 追加一条。messageId 相同视为同一条消息（补历史/重连会重复拉到），直接跳过。
   * 返回 {recorded, duplicate, record}。
   */
  function record(input = {}) {
    function buildRecordObject() {
      const conversationKey = normalizeKey(input.conversationKey ?? input.key);
      if (!conversationKey) return { error: 'invalid-conversation-key' };
      const direction = input.direction === 'out' ? 'out' : 'in';
      const messageId = input.messageId != null && String(input.messageId).trim() !== ''
        ? String(input.messageId).trim()
        : null;
      const text = normalizeText(input.text, maxText);
      const ts = Math.trunc(Number(input.time ?? input.ts) || Date.now());
      const [kind, peerId] = conversationKey.split(':');
      const recordObj = {
        v: 1,
        ts,
        at: new Date(ts).toISOString(),
        conversationKey,
        kind,
        peerId,
        sessionId: input.sessionId ? String(input.sessionId) : null,
        direction,
        status: String(input.status || (direction === 'out' ? 'sent' : 'received')),
        messageId,
        seq: toPositiveInt(input.seq),
        senderId: input.senderId != null ? String(input.senderId) : null,
        senderName: normalizeText(input.senderName ?? input.sender ?? '', 64),
        isOwner: input.isOwner === true,
        isSelf: input.isSelf === true || direction === 'out',
        messageKind: String(input.messageKind || 'text').slice(0, 20),
        text,
      };
      if (input.error) recordObj.error = normalizeText(input.error, DEFAULT_MAX_ERROR);
      if (input.extra && typeof input.extra === 'object') {
        const extra = {};
        for (const [k, v] of Object.entries(input.extra)) {
          if (v == null) continue;
          if (typeof v === 'string') extra[k] = normalizeText(v, 200);
          else if (typeof v === 'number' || typeof v === 'boolean') extra[k] = v;
        }
        if (Object.keys(extra).length) recordObj.extra = extra;
      }
      return { recordObj, conversationKey, messageId };
    }

    return withSession((db, ctx) => {
      const built = buildRecordObject();
      if (built.error) return { recorded: false, duplicate: false, error: built.error };
      const { recordObj, conversationKey, messageId } = built;

      const rawExists = Boolean(ctx?.rawInfo?.exists);
      const needsRawDedupe = !db || !rawExists || ctx?.incomplete || ctx?.syncBusy
        || Boolean(ctx?.unavailableReason);
      if (messageId && needsRawDedupe) {
        const rawDup = findRawDuplicate(conversationKey, messageId);
        if (rawDup) {
          return { recorded: false, duplicate: true, record: rawDup };
        }
      }
      // 索引没跟上原始文件（或原始文件不在）时只按原始文件判断重复，不能凭旧索引跳过写入。
      if (db && messageId && !needsRawDedupe) {
        const row = db.prepare(
          'SELECT * FROM records WHERE conversation_key = ? AND message_id = ? ORDER BY id DESC LIMIT 1'
        ).get(conversationKey, messageId);
        if (row) {
          return { recorded: false, duplicate: true, record: rowToRecord(row) };
        }
      }

      let oldHeadBuf = Buffer.alloc(0);
      if (db) {
        try {
          let beforeSize = 0;
          try { beforeSize = fs.statSync(file).size; } catch {}
          if (beforeSize > 0 && beforeSize < HEAD_BYTES) {
            oldHeadBuf = readRawWithPooledFd(file, 0, Math.min(HEAD_BYTES, beforeSize));
          }
        } catch {}
      }

      let appendInfo;
      try {
        appendInfo = appendRecordLine(recordObj);
      } catch (error) {
        emitLog(`[history] 写入失败（不影响收发）：${error?.message ?? error}`);
        const result = { recorded: false, duplicate: false, error: 'write-failed' };
        if (ctx?.unavailableReason) markUnavailable(result, ctx.unavailableReason);
        return result;
      }
      noteRawAppend(appendInfo, conversationKey, messageId);

      let indexErrorReason = ctx?.unavailableReason || null;
      let indexDeferred = false;
      if (ctx?.syncBusy || ctx?.incomplete) {
        indexErrorReason = ctx.incompleteReason || ctx.unavailableReason || '索引暂时不可用（目录忙），稍后补齐';
        indexDeferred = true;
      } else if (db) {
        try {
          const lineBuf = appendInfo.buf;
          const newSize = appendInfo.sizeAfter;
          let updated = false;
          if (newSize > 0) {
            const direct = tryDirectIndexAppend(db, recordObj, lineBuf, oldHeadBuf, newSize);
            updated = direct.ok;
          }
          if (!updated) syncIndex(db, file);
        } catch (error) {
          if (isStaleSignal(error)) {
            // 别的进程刚重建了索引：旧连接不能写已删除文件，改用新索引补齐这一条。
            evictPooledByDb(db);
            let freshLease = null;
            try {
              freshLease = acquirePooledDatabase(dbFile, sqliteBusyTimeoutMs, file);
              const freshDb = freshLease.db;
              ensureSchema(freshDb);
              ensureIndexesReady(freshDb);
              syncIndex(freshDb, file);
              indexErrorReason = null;
            } catch (retryError) {
              indexErrorReason = describeError(retryError, '索引已重建，稍后补齐');
              emitLog(`[history] 原始记录已写入，但新索引暂时无法补齐：${indexErrorReason}`);
            } finally {
              if (freshLease) releasePooledDatabase(freshLease);
            }
          } else {
            indexErrorReason = describeError(error, '索引更新失败');
            if (isBusyError(error)) indexDeferred = true;
            emitLog(`[history] 原始记录已写入，但索引更新失败：${indexErrorReason}`);
          }
        }
      }
      const result = { recorded: true, duplicate: false, record: recordObj };
      if (indexErrorReason) {
        markUnavailable(result, indexErrorReason);
        if (indexDeferred) {
          result.indexDeferred = true;
          result.incomplete = true;
          result.incompleteReason = indexErrorReason;
        }
      }
      return result;
    }, {
      createOnMissingRaw: true,
      allowNullHandler: true,
      fallback: (reason) => {
        // 目录不可用但原始文件仍可写时，不阻断收发；仍按原始文件去重。
        const built = buildRecordObject();
        if (built.error) return markUnavailable({ recorded: false, duplicate: false, error: built.error }, reason);
        if (built.messageId) {
          const rawDup = findRawDuplicate(built.conversationKey, built.messageId);
          if (rawDup) {
            return markUnavailable({ recorded: false, duplicate: true, record: rawDup }, reason);
          }
        }
        try {
          const appendInfo = appendRecordLine(built.recordObj);
          noteRawAppend(appendInfo, built.conversationKey, built.messageId);
        } catch (error) {
          emitLog(`[history] 写入失败（不影响收发）：${error?.message ?? error}`);
          return markUnavailable({ recorded: false, duplicate: false, error: 'write-failed' }, reason);
        }
        return markUnavailable({ recorded: true, duplicate: false, record: built.recordObj }, reason);
      },
    });
  }

  /**
   * 只读检索。默认按时间倒序（最新在前），offset/limit 分页。
   * coverage 是「命中的会话范围内」最早/最晚记录时间，用来区分「没记录」和「记录范围没覆盖」。
   */
  function query({ limit = 50, offset = 0, ...params } = {}) {
    const start = Math.max(0, Number(offset) || 0);
    const max = Math.min(500, Math.max(1, Number(limit) || 50));
    const order = params.order === 'asc' ? 'asc' : 'desc';
    return withSession((db, ctx) => {
      if (!db) return emptyQueryResult({ ...params, limit, offset }, { scanMode: false });
      if (ctx?.rawMissing) return emptyQueryResult({ ...params, limit, offset }, { scanMode: false });
      const meta = readMeta(db);
      const effHidden = effectiveHidden(params.hidden);
      const collected = runCollect(db, { ...params, hidden: effHidden, limit, offset }, meta, { scanMode: false });
      const page = collected.items.map(publicRecord);
      return {
        items: page,
        total: collected.total,
        scanned: collected.scope.scanned,
        offset: start,
        limit: max,
        truncated: start + page.length < collected.total,
        order,
        coverage: collected.scope.coverage,
        emptyStore: collected.totalStore === 0,
      };
    }, {
      allowNullHandler: true,
      fallback: (reason) => markUnavailable({
        items: [],
        total: 0,
        scanned: 0,
        offset: start,
        limit: max,
        truncated: false,
        order,
        coverage: makeCoverage(0, 0, 0),
        emptyStore: false,
      }, reason),
    });
  }

  /** 不过滤分页地返回命中记录（仅供本机校验/内部使用，最多 20000 条防止内存尖峰）。 */
  function scan(params = {}) {
    return withSession((db, ctx) => {
      if (!db || ctx?.rawMissing) {
        return {
          items: [],
          total: 0,
          scanned: 0,
          truncated: false,
          coverage: makeCoverage(0, 0, 0),
          emptyStore: true,
        };
      }
      const meta = readMeta(db);
      const effHidden = effectiveHidden(params.hidden);
      const collected = runCollect(db, { ...params, hidden: effHidden }, meta, { scanMode: true });
      return {
        items: collected.items.map(publicRecord),
        total: collected.total,
        scanned: collected.scope.scanned,
        truncated: collected.total > 20000,
        coverage: collected.scope.coverage,
        emptyStore: collected.totalStore === 0,
      };
    }, {
      allowNullHandler: true,
      fallback: (reason) => markUnavailable({
        items: [],
        total: 0,
        scanned: 0,
        truncated: false,
        coverage: makeCoverage(0, 0, 0),
        emptyStore: false,
      }, reason),
    });
  }

  /** 某会话（或全部）的记录范围。 */
  function coverage(conversationKeys = []) {
    return withSession((db, ctx) => {
      if (!db || ctx?.rawMissing) return makeCoverage(0, 0, 0);
      const meta = readMeta(db);
      const keys = resolveKeys(conversationKeys);
      return getScopeCoverage(db, keys, meta).coverage;
    }, {
      allowNullHandler: true,
      fallback: (reason) => markUnavailable(makeCoverage(0, 0, 0), reason),
    });
  }

  function stats() {
    return withSession((db, ctx) => {
      if (!db || ctx?.rawMissing) return { file, records: 0, malformed: 0 };
      const meta = readMeta(db);
      return {
        file,
        records: Number(meta.record_count) || 0,
        malformed: Number(meta.malformed) || 0,
      };
    }, {
      allowNullHandler: true,
      fallback: (reason) => markUnavailable({ file, records: 0, malformed: 0 }, reason),
    });
  }

  const ITERATE_FIELD_COLUMNS = {
    time: 'r.ts',
    iso: 'r.at',
    conversationKey: 'r.conversation_key',
    direction: 'r.direction',
    text: 'r.text',
    isOwner: 'r.is_owner',
    extra: 'r.extra_json',
    status: 'r.status',
    messageId: 'r.message_id',
    senderId: 'r.sender_id',
    senderName: 'r.sender_name',
    kind: 'r.kind',
    peerId: 'r.peer_id',
    sessionId: 'r.session_id',
    seq: 'r.seq',
    isSelf: 'r.is_self',
    messageKind: 'r.message_kind',
    error: 'r.error_text',
  };

  function lightRecordFromRow(row, fields) {
    const out = {};
    for (const field of fields) {
      switch (field) {
        case 'time': out.time = Number(row.ts); break;
        case 'iso': out.iso = row.at; break;
        case 'conversationKey': out.conversationKey = row.conversation_key; break;
        case 'direction': out.direction = row.direction; break;
        case 'text': out.text = row.text; break;
        case 'isOwner': out.isOwner = !!row.is_owner; break;
        case 'isSelf': out.isSelf = !!row.is_self; break;
        case 'seq': out.seq = row.seq; break;
        case 'status': out.status = row.status; break;
        case 'messageId': out.messageId = row.message_id; break;
        case 'senderId': out.senderId = row.sender_id; break;
        case 'senderName': out.senderName = row.sender_name; break;
        case 'kind': out.kind = row.kind; break;
        case 'peerId': out.peerId = row.peer_id; break;
        case 'sessionId': out.sessionId = row.session_id; break;
        case 'messageKind': out.messageKind = row.message_kind || 'text'; break;
        case 'error': if (row.error_text != null) out.error = row.error_text; break;
        case 'extra': {
          if (row.extra_json != null) {
            try {
              const value = JSON.parse(row.extra_json);
              if (value && typeof value === 'object') out.extra = value;
            } catch {}
          }
          break;
        }
        default: break;
      }
    }
    return out;
  }

  /**
   * 流式按与 query 相同的顺序遍历记录（单次会话、按键集继续读，不会每页重数）。
   * visitor 返回 false 时立即停止。适合「从最新往前找够 N 条就停」的调用方。
   * options.fields 可只构造调用方需要的公开字段，跳过整行 JSON 解析。
   */
  function iterate(params = {}, visitor = () => {}, options = {}) {
    if (typeof visitor !== 'function') throw new Error('message-history.iterate: visitor 必须是函数');
    const requestedFields = Array.isArray(options?.fields) ? options.fields : null;
    return withSession((db, ctx) => {
      if (!db || ctx?.rawMissing) {
        return { scanned: 0, yielded: 0, stopped: false, emptyStore: true };
      }
      const meta = readMeta(db);
      const p = collectParams({ ...params, hidden: effectiveHidden(params.hidden) });
      const order = p.order === 'asc' ? 'asc' : 'desc';
      const desc = order !== 'asc';
      const spec = buildSqlSpec(p);
      const lightFields = requestedFields && !p.isHidden ? requestedFields : null;
      let selectSql = 'r.*';
      if (lightFields) {
        const cols = new Set(['r.id', 'r.ts', 'r.message_id']);
        for (const field of lightFields) {
          const col = ITERATE_FIELD_COLUMNS[field];
          if (col) cols.add(col);
        }
        selectSql = Array.from(cols).join(', ');
      }
      const baseSql = `SELECT ${selectSql} FROM ${spec.fromSql} WHERE ${spec.whereSql} ORDER BY r.ts ${desc ? 'DESC' : 'ASC'}, r.id ${desc ? 'DESC' : 'ASC'}`;
      let groupTs = null;
      let groupRows = [];
      let yielded = 0;
      let scanned = 0;
      let stopped = false;

      const emitRow = (item) => {
        scanned += 1;
        const fullRec = lightFields ? null : item.rec;
        if (p.isHidden && p.isHidden(fullRec)) return true;
        yielded += 1;
        const pub = lightFields ? lightRecordFromRow(item.row, lightFields) : publicRecord(fullRec);
        let keep;
        try {
          keep = visitor(pub);
        } catch (error) {
          error.historyCallbackError = true;
          throw error;
        }
        if (keep === false) {
          stopped = true;
          return false;
        }
        return true;
      };

      const flushGroup = () => {
        if (!groupRows.length) return true;
        const rows = groupRows;
        groupRows = [];
        rows.sort((a, b) => {
          const ma = a.messageId || '';
          const mb = b.messageId || '';
          const cmp = String(ma).localeCompare(String(mb));
          if (cmp) return desc ? -cmp : cmp;
          return desc ? (b.id - a.id) : (a.id - b.id);
        });
        for (const item of rows) {
          if (!emitRow(item)) return false;
        }
        return true;
      };

      const stmt = db.prepare(baseSql);
      for (const row of stmt.iterate(...spec.binds)) {
        const id = Number(row.id);
        const ts = Number(row.ts);
        const messageId = row.message_id != null ? String(row.message_id) : '';
        if (groupTs === null) groupTs = ts;
        if (ts !== groupTs) {
          if (!flushGroup()) break;
          groupTs = ts;
        }
        if (lightFields) {
          groupRows.push({ id, ts, messageId, row });
        } else {
          groupRows.push({ id, ts, messageId, rec: rowToRecord(row) });
        }
      }
      if (!stopped) flushGroup();
      return {
        scanned,
        yielded,
        total: yielded,
        stopped,
        order,
        emptyStore: (Number(meta.record_count) || 0) === 0,
      };
    }, {
      allowNullHandler: true,
      fallback: (reason) => markUnavailable({
        scanned: 0, yielded: 0, total: 0, stopped: false, emptyStore: false,
      }, reason),
    });
  }

  /**
   * 按编号取原始记录（使用现有 SQLite 索引，不读取整份 JSONL）。
   * 供 M4-R2 的封存/忘掉补全原文和时间使用；不做可见性过滤。
   */
  function lookupByMessageIds(ids = [], options = {}) {
    const list = (Array.isArray(ids) ? ids : [ids])
      .map((value) => String(value ?? '').trim())
      .filter(Boolean);
    if (!list.length) return [];
    const wanted = [...new Set(list)];
    const keySet = new Set();
    const addKey = (value) => {
      const key = normalizeKey(value);
      if (key) keySet.add(key);
    };
    if (options?.conversationKey !== undefined && options.conversationKey !== null) addKey(options.conversationKey);
    if (options?.key !== undefined && options.key !== null) addKey(options.key);
    if (Array.isArray(options?.conversationKeys)) for (const value of options.conversationKeys) addKey(value);
    else if (options?.conversationKeys) addKey(options.conversationKeys);
    const keys = [...keySet];
    return withSession((db, ctx) => {
      if (!db || ctx?.rawMissing) return [];
      const out = [];
      for (let i = 0; i < wanted.length; i += 400) {
        const chunk = wanted.slice(i, i + 400);
        const placeholders = chunk.map(() => '?').join(', ');
        const binds = [...chunk];
        let sql = `SELECT r.* FROM records r WHERE r.message_id IN (${placeholders})`;
        if (keys.length) {
          sql += ` AND r.conversation_key IN (${keys.map(() => '?').join(', ')})`;
          binds.push(...keys);
        }
        sql += ' ORDER BY r.id ASC';
        try {
          for (const row of db.prepare(sql).all(...binds)) out.push(rowToRecord(row));
        } catch {}
      }
      return out;
    }, {
      allowNullHandler: true,
      fallback: () => [],
    });
  }

  function readRawRecords({ since = null, until = null } = {}) {
    const result = withSession((db, ctx) => {
      if (!db || ctx?.rawMissing) return [];
      const where = [];
      const binds = [];
      if (since != null) {
        where.push('ts >= ?');
        binds.push(since);
      }
      if (until != null) {
        where.push('ts <= ?');
        binds.push(until);
      }
      const sql = `SELECT r.* FROM records r${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY r.id ASC`;
      const rows = db.prepare(sql).all(...binds);
      const out = rows.map(rowToRecord);
      out.sort((a, b) => a.ts - b.ts);
      return out;
    }, {
      allowNullHandler: true,
      fallback: (reason) => { throw new Error(reason); },
    });
    if (result && result.unavailable) {
      throw new Error(result.unavailableReason || result.reason || 'history unavailable');
    }
    const effHidden = effectiveHidden(null);
    if (!effHidden) return result;
    return result.filter((rec) => !effHidden(rec));
  }

  function close() {
    rawDedupeCache = null;
    closePooledDatabase(dbFile);
    closeRawFileHandle(file);
  }

  const api = { load, record, query, scan, coverage, stats, iterate, lookupByMessageIds, close };
  Object.defineProperty(api, '__readRawRecords', { value: readRawRecords, enumerable: false });
  return api;
}

export function checkAndRepairHistoryIndex({
  file,
  indexFile = '',
  log = () => {},
  busyTimeoutMs = BUILD_BUSY_TIMEOUT_MS,
} = {}) {
  if (!file) throw new Error('checkAndRepairHistoryIndex: file 不能为空');
  const dbFile = indexFileFor(file, indexFile);
  const emit = (message) => {
    try { log(message); } catch {}
  };
  const timeout = Number.isFinite(Number(busyTimeoutMs))
    ? Math.max(0, Math.trunc(Number(busyTimeoutMs)))
    : BUILD_BUSY_TIMEOUT_MS;
  // 同进程里的复用连接可能还开着旧文件；先关掉再检查/重建，Windows 上换文件才不会被占住。
  evictPooledByPath(dbFile);

  function inspect() {
    const problems = [];
    let records = null;
    let ftsRows = null;
    let metaOffset = null;
    let integrity = null;
    let db = null;
    if (!fs.existsSync(dbFile)) {
      problems.push('index-missing');
    } else {
      try {
        db = new DatabaseSync(dbFile);
        db.exec(`PRAGMA busy_timeout = ${timeout}`);
        const ic = db.prepare('PRAGMA integrity_check').all()
          .map((row) => String(row.integrity_check ?? ''));
        integrity = ic;
        if (!(ic.length === 1 && ic[0] === 'ok')) {
          problems.push(`integrity_check: ${ic.join('; ').slice(0, 300)}`);
        }
        const schema = readSchemaState(db);
        if (schema.state !== 'ok') {
          problems.push(`schema: ${schema.reason || schema.state}`);
        } else {
          records = Number(db.prepare('SELECT COUNT(*) AS c FROM records').get()?.c) || 0;
          const meta = readMeta(db);
          metaOffset = Number(meta.raw_offset) || 0;
          const metaCount = Number(meta.record_count) || 0;
          if (metaCount !== records) {
            problems.push(`meta record_count ${metaCount} != records ${records}`);
          }
          try {
            db.exec("INSERT INTO records_fts(records_fts) VALUES('integrity-check')");
          } catch (error) {
            problems.push(`fts integrity-check failed: ${error?.message ?? error}`);
          }
          try {
            ftsRows = Number(db.prepare('SELECT COUNT(*) AS c FROM records_fts').get()?.c) || 0;
            if (ftsRows !== records) {
              problems.push(`fts row count ${ftsRows} != records ${records}`);
            }
            const missing = Number(db.prepare(
              'SELECT COUNT(*) AS c FROM records r LEFT JOIN records_fts f ON f.rowid = r.id WHERE f.rowid IS NULL'
            ).get()?.c) || 0;
            if (missing) problems.push(`fts missing ${missing} records`);
            const orphan = Number(db.prepare(
              'SELECT COUNT(*) AS c FROM records_fts f LEFT JOIN records r ON r.id = f.rowid WHERE r.id IS NULL'
            ).get()?.c) || 0;
            if (orphan) problems.push(`fts has ${orphan} orphan rows`);
          } catch (error) {
            problems.push(`fts check failed: ${error?.message ?? error}`);
          }
        }
      } catch (error) {
        problems.push(`open/integrity: ${error?.message ?? error}`);
      } finally {
        closeDb(db);
      }
    }

    let rawSize = 0;
    let rawRecords = 0;
    try {
      rawSize = fs.statSync(file).size;
      rawRecords = countRawValidRecords(file);
    } catch (error) {
      if (error?.code !== 'ENOENT') problems.push(`raw read: ${error?.message ?? error}`);
    }
    if (records != null) {
      if (rawRecords !== records) problems.push(`raw record count ${rawRecords} != records ${records}`);
      if (metaOffset != null && metaOffset !== rawSize) {
        problems.push(`indexed offset ${metaOffset} != raw size ${rawSize}`);
      }
    }
    return {
      ok: problems.length === 0,
      problems,
      records,
      rawRecords,
      ftsRows,
      rawSize,
      metaOffset,
      integrity,
    };
  }

  const before = inspect();
  if (before.ok) return { ...before, rebuilt: false };

  emit(`[history] 索引检查未通过，正在重建：${before.problems.join('; ')}`);
  try {
    resetOrRemoveIndexFiles(dbFile, timeout);
  } catch (error) {
    emit(`[history] 重建前清理索引失败：${error?.message ?? error}`);
  }
  const store = createMessageHistory({ file, indexFile: dbFile, log, busyTimeoutMs: timeout });
  const load = store.load();
  try { store.close(); } catch {}
  const after = inspect();
  const ok = after.ok && load?.loaded === true && !load?.unavailable;
  return {
    ...after,
    ok,
    rebuilt: true,
    problems: before.problems,
    after,
    load,
  };
}

export const __test = {
  normalizeKey,
  normalizeText,
  publicRecord,
  poolSize: () => connectionPool.size,
  rawPoolSize: () => rawFilePool.size,
  tempConnectionCount: () => activeTemporaryConnections,
};
