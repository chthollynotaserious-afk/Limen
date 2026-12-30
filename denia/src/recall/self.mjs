// M5: Denia's own experiences from her own messages, diaries, and LifeSim.
// Message experiences are indexed incrementally into SQLite; the chat path
// only reads those tables and never re-reads the full chat history file.
import { createRequire } from 'node:module';
import { __m5Shared, ownerCorroborates } from './profile.mjs';
import { createHiddenChecker } from './sealed.mjs';

const {
  normalizeKey,
  parseTime,
  localDateString,
  splitSentences,
  meaningfulTokensM5,
  extractView,
  hasQuestionForm,
  isHypothetical,
  isJokeOrSarcasm,
} = __m5Shared;

const DAY_MS = 24 * 60 * 60 * 1000;
const SELF_ROWS_CACHE = new WeakMap();
const SELF_MARKS_CACHE = new WeakMap();
const SELF_DB_STMTS = new WeakMap();

const GENERIC_CLAIM_TOKENS = new Set([
  '去了', '来了', '做了', '看了', '买了', '吃了', '喝了', '玩了', '聊了', '见了', '回了', '到了',
  '起去', '起了', '去了', '了去', '了一', '一下', '一个', '我们', '咱们', '一起', '主人', '今天',
  '昨天', '明天', '后来', '然后', '当时', '一起', '我们', '自己', '事情', '时候', '地方',
]);

function classifyStatus(text, origin = '') {
  const s = String(text ?? '');
  const failed = /(?:没去成|没做成|没办成|没完成|没成功|没赶上|没买到|没抢到|没拿到|没吃成|没看成|没学成|没弄成|没弄好|没做好|泡汤|落空|被取消|取消了|被拒|搞砸|做砸|弄砸|做坏|弄坏|翻车|白跑|白做|白费|错过了?|失败|黄了|吹了|放弃了|半途而废|没去|没做|没办|没买|没看|没吃|没喝|没能|去不了|做不了|办不了|来不及|赶不上|被放鸽子|临时有事去不了|没去上|没戏了|糊了|烤糊|烧糊|煮糊|煎糊|炒糊|蒸糊|烧焦|烤焦|煎焦|炒焦|焦了)/;
  const completed = /(?:去了|来过|来了|到了|回到|回家|做了|做完|做了个|完成|写完了|写完|写了|吃了|喝过|喝了|看过|看了|买了|买到|逛了|跑了|散步|散了步|散了会儿步|洗了|收拾了|收拾完|整理完|修了|修好|交了|拿到|拿到了|通过了|开始了|结束了|学会了|弄好|搞定|办完|遇到|发现|收到|记下了|参加了|开了会|开完会|上了课|上完课|见了|见了面|聊了|玩了|试了|游了|游完|骑了|骑完|画了|弹了|练了|种了|浇了|喂了|遛了|做了饭|打扫了|打扫完|住过|睡了一觉|醒了|起床了|出门了|回来了|到过|拜访了|参观了|考完|面完|体检了|复诊了|买过|吃过|喝过|看过|去过|能去了|可以去了|做成了|弄成了|烤好|烤完|煮了|煮好|煎了|煎好|炒了|炒好|蒸了|炖了|烤了|擦了|擦了擦|抹了|扫了|拖了|摘了|采了|爬了|登了|唱了|跳了|拍了|寄了|取了|搬了|搬完|找到|睡着了|睡醒|坐了|坐了一会儿|坐了会儿|坐了半天|坐了坐|站了|待了|呆了|躺了|歇了|休息了|发了?会儿?呆|发了呆|吹了?会儿?风|晒了?会儿?太阳|听了?会儿?|看了?会儿?|玩了?会儿?|走了一会儿|走了走)/;
  const planned = /(?:打算|计划|准备去|准备要|准备|想去|要去|明天去|后天去|下次去|下次|以后去|约好|说好|定好|决定去|本来要|本来想|将会|到时候|希望能|将要去|预计|争取|想明天|想周末|安排在|计划在|准备在)/;
  if (failed.test(s)) return 'failed';
  const isDone = completed.test(s);
  const isPlan = planned.test(s);
  if (isPlan && !isDone) return 'planned';
  if (isDone) return 'completed';
  if (isPlan && isDone) return 'completed';
  if (origin === 'diary') return 'completed';
  return null;
}

function isGuessLike(text) {
  return /(?:我猜|猜你|猜测|估计|我觉得|不确定|不知道|该不会|会不会是|好像是|好像|可能是因为|可能|也许|大概|或许|说不定)/.test(String(text ?? ''));
}

function isSelfQuestion(text) {
  const s = String(text ?? '');
  if (/[?？]/.test(s)) return true;
  if (hasQuestionForm(s)) return true;
  if (/(?:对吧|是吧|对吗|好吗|行吗|可以吗|是不是|有没有|能不能|会不会|要不要|可不可以|记得吗|还记得|你猜|猜猜|好不好|行不行)/.test(s)) return true;
  if (/(?:吗|呢|嘛)\s*[。！!]?$/.test(s)) return true;
  return false;
}

function sentenceSubjectIsSelf(sentence) {
  const t = String(sentence ?? '').trim();
  if (!t) return false;
  const otherSubjectRe = /(?:^|[，,；;：:])\s*(?:你|您|你们|他|她|他们|她们|它|它们|别人|大家|有人)/;
  const selfSubjectRe = /(?:^|[，,；;：:])\s*(?:我|我们|咱们|咱|自己|本人)/;
  const firstOther = t.search(otherSubjectRe);
  const firstSelf = t.search(selfSubjectRe);
  if (firstOther >= 0 && (firstSelf < 0 || firstOther <= firstSelf)) return false;
  const lead = t.replace(/^(?:(?:今天|昨天|前天|明天|后天|今晚|明晚|昨晚|今早|明早|早上|早晨|上午|中午|下午|晚上|夜里|凌晨|刚才|刚刚|最近|上周|下周|周末|周[一二三四五六日天]|后来|然后|结果|最后|当时|那次|这回|那回|那天|[0-9零一二两三四五六七八九十]+\s*点(?:半|钟)?)[，,\s]*)+/, '');
  if (/^(?:你|您|他|她|它|他们|她们|它们|别人|大家|有人)/.test(lead)) return false;
  if (/^(?:我|我们|咱们|咱|自己|本人)/.test(lead)) {
    if (/^我(?:的)?(?:妈妈|妈|爸爸|爸|朋友|同事|同学|哥哥|姐姐|弟弟|妹妹|家人|孩子|儿子|女儿|老公|老婆|对象|男朋友|女朋友|男友|女友|猫|狗|宠物)/.test(lead)) return false;
    return true;
  }
  if (selfSubjectRe.test(t)) return true;
  if (!lead) return false;
  if (/(?:你|您|他|她|它|他们|她们|它们|别人|大家)/.test(t)) return false;
  if (/(?:吧|啊|呀|哦|嘛|呢)\s*[。！!]?$/.test(t)) return false;
  if (/^(?:本来|原本|打算|准备|计划|决定|想|去|来|到|回|出|进|上|下|做|写|看|读|买|吃|喝|跑|逛|参加|完成|结束|失败|没|自己|出门|回家|散步|散|游|骑|弹|画|练|种|浇|喂|遛|收拾|打扫|洗|预约|体检|复诊|见|聊|玩|试|考|面|找|搬|修|交|取|送|接|办|弄|搞|学|复习|备考|在[^，。]{0,8}(?:看书|工作|吃饭|休息|写|学习|上课|上班|睡觉|待|呆|坐|躺|等|做))(?:[\p{Script=Han}A-Za-z0-9]|$)/u.test(lead)) return true;
  if (/^(?:和|跟|与)[^，。]{1,10}(?:一起)?(?:去|到|做|看|吃|喝|买|逛|玩|散步|跑|游|骑|弹|画|练|学|复习|考|见|聊|参加)/.test(lead)) return true;
  return false;
}

function claimsTogether(text) {
  const s = String(text ?? '');
  return /(?:和|跟|与|同)主人|主人.{0,6}(?:一起|和|跟|与)|(?:我们|咱们)[^，。！？]{0,10}一起|一起[^，。！？]{0,6}(?:我们|咱们)/.test(s);
}

const SELF_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS self_experiences (
  conversation_key TEXT NOT NULL,
  exp_id TEXT NOT NULL,
  gist TEXT NOT NULL,
  at INTEGER NOT NULL,
  status TEXT NOT NULL,
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  origin TEXT NOT NULL DEFAULT 'message',
  PRIMARY KEY(conversation_key, exp_id)
);
CREATE INDEX IF NOT EXISTS idx_self_experiences_conv_time ON self_experiences(conversation_key, at);
CREATE TABLE IF NOT EXISTS self_pending (
  conversation_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sentence_index INTEGER NOT NULL,
  at INTEGER NOT NULL,
  gist TEXT NOT NULL,
  status TEXT NOT NULL,
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  origin TEXT NOT NULL DEFAULT 'message',
  PRIMARY KEY(conversation_key, message_id, sentence_index)
);
CREATE INDEX IF NOT EXISTS idx_self_pending_conv_time ON self_pending(conversation_key, at);
`;

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(String(name)));
  } catch {
    return false;
  }
}

export function ensureSelfSchema(db, { resetBuiltMeta = true } = {}) {
  if (!db || typeof db.exec !== 'function') return;
  const missing = !tableExists(db, 'self_experiences') || !tableExists(db, 'self_pending');
  if (missing && resetBuiltMeta) {
    try {
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('m5_built', '0')").run();
    } catch {}
  }
  db.exec(SELF_SCHEMA_SQL);
  try { selfStmtsFor(db); } catch {}
}

export function resetSelfTables(db) {
  if (!db || typeof db.exec !== 'function') return;
  try {
    db.exec('DELETE FROM self_experiences; DELETE FROM self_pending;');
  } catch {}
  SELF_DB_STMTS.delete(db);
}

function selfStmtsFor(db) {
  let st = SELF_DB_STMTS.get(db);
  if (st) return st;
  st = {
    insertExp: db.prepare(
      `INSERT OR IGNORE INTO self_experiences(conversation_key, exp_id, gist, at, status, source_ids_json, origin)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ),
    insertPending: db.prepare(
      `INSERT OR REPLACE INTO self_pending(conversation_key, message_id, sentence_index, at, gist, status, source_ids_json, origin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ),
    pendingRange: db.prepare(
      'SELECT * FROM self_pending WHERE conversation_key = ? AND at >= ? AND at <= ? ORDER BY at ASC, message_id ASC, sentence_index ASC'
    ),
    deletePending: db.prepare('DELETE FROM self_pending WHERE conversation_key = ? AND message_id = ? AND sentence_index = ?'),
    rowsByConv: db.prepare('SELECT * FROM self_experiences WHERE conversation_key = ? ORDER BY at ASC, exp_id ASC'),
  };
  SELF_DB_STMTS.set(db, st);
  return st;
}

function parseJsonArray(value) {
  try {
    const arr = JSON.parse(String(value || '[]'));
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}

function acceptPendingForOwner(db, key, ownerAt) {
  const st = selfStmtsFor(db);
  const from = ownerAt - 2 * DAY_MS;
  const to = ownerAt + 2 * DAY_MS;
  const rows = st.pendingRange.all(key, from, to);
  for (const row of rows) {
    if (!ownerCorroborates(db, key, row.gist, Number(row.at) || ownerAt)) continue;
    st.insertExp.run(
      key,
      `${row.message_id}:${row.sentence_index}`,
      String(row.gist || ''),
      Number(row.at) || ownerAt,
      String(row.status || 'completed'),
      String(row.source_ids_json || JSON.stringify([String(row.message_id)])),
      String(row.origin || 'message')
    );
    st.deletePending.run(key, row.message_id, row.sentence_index);
  }
}

export function indexSelfMessage(db, message, options = {}) {
  if (!db || !message || typeof message !== 'object') return false;
  const key = normalizeKey(message.key ?? message.conversationKey);
  const id = String(message.id ?? message.messageId ?? '').trim();
  const at = Number(message.at);
  if (!key || !id || !Number.isFinite(at) || at <= 0) return false;
  const m5 = message.m5;
  if (!m5 || !m5.quoteValid) return false;
  const ownText = String(m5.ownText || message.text || '').trim();
  if (!ownText) return false;
  const author = String(m5.author || message.speaker || '');
  if (author === 'owner') {
    acceptPendingForOwner(db, key, at);
    return true;
  }
  if (author !== 'self') return false;
  const st = selfStmtsFor(db);
  const sentences = splitSentences(ownText);
  for (let i = 0; i < sentences.length; i += 1) {
    const sentence = String(sentences[i] || '').trim();
    if (!sentence) continue;
    if (isGuessLike(sentence)) continue;
    if (isSelfQuestion(sentence)) continue;
    if (isHypothetical(sentence) || isJokeOrSarcasm(sentence)) continue;
    if (!sentenceSubjectIsSelf(sentence)) continue;
    const view = extractView(sentence) || sentence;
    const status = classifyStatus(sentence, 'message');
    if (!status) continue;
    const expId = `${id}:${i}`;
    const sourceIds = [id];
    const gist = view || sentence;
    if (claimsTogether(sentence)) {
      if (ownerCorroborates(db, key, gist, at)) {
        st.insertExp.run(key, expId, gist, at, status, JSON.stringify(sourceIds), 'message');
      } else {
        st.insertPending.run(key, id, i, at, gist, status, JSON.stringify(sourceIds), 'message');
      }
    } else {
      st.insertExp.run(key, expId, gist, at, status, JSON.stringify(sourceIds), 'message');
    }
  }
  return true;
}

function loadSelfMarks(store, key) {
  const blocked = new Set();
  const remembered = new Set();
  if (!store || !store.db) return { blocked, remembered };
  const rev = Number.isFinite(Number(store.m5Revision)) ? Number(store.m5Revision) : -1;
  let cache = SELF_MARKS_CACHE.get(store);
  if (!cache || cache.rev !== rev) {
    cache = { rev, byKey: new Map() };
    SELF_MARKS_CACHE.set(store, cache);
  }
  let entry = cache.byKey.get(key);
  if (entry) return entry;
  entry = { blocked, remembered };
  try {
    const rows = store.db.prepare('SELECT kind, message_id FROM marks WHERE conversation_key = ?').all(key);
    for (const row of rows) {
      if (row.kind === 'forget' || row.kind === 'disputed') blocked.add(String(row.message_id));
      else if (row.kind === 'remember') remembered.add(String(row.message_id));
    }
  } catch {}
  cache.byKey.set(key, entry);
  return entry;
}

function tableExperiences(store, key) {
  if (!store || !store.db) return [];
  const rev = Number.isFinite(Number(store.m5Revision)) ? Number(store.m5Revision) : -1;
  let cache = SELF_ROWS_CACHE.get(store);
  if (!cache || cache.rev !== rev) {
    cache = { rev, byKey: new Map() };
    SELF_ROWS_CACHE.set(store, cache);
  }
  if (cache.byKey.has(key)) return cache.byKey.get(key);
  let rows = [];
  try {
    rows = selfStmtsFor(store.db).rowsByConv.all(key);
  } catch {
    rows = [];
  }
  cache.byKey.set(key, rows);
  return rows;
}

function buildChatExperiences(store, key, opts = {}) {
  const rows = tableExperiences(store, key);
  const markInfo = loadSelfMarks(store, key);
  const checker = opts.checker || null;
  const out = [];
  for (const row of rows) {
    const at = Number(row.at) || 0;
    const gist = String(row.gist || '').trim();
    if (!gist) continue;
    if (checker) {
      if (checker({ key, at, text: gist })) continue;
      if (typeof checker.isTextHidden === 'function' && checker.isTextHidden(gist, key, at)) continue;
    }
    let sourceIds = parseJsonArray(row.source_ids_json).filter((id) => !markInfo.blocked.has(id));
    if (checker) {
      sourceIds = sourceIds.filter((id) => !checker({ key, messageId: String(id), at, text: gist }));
    }
    if (!sourceIds.length) continue;
    if (at > Number(opts.now ?? Date.now())) continue;
    out.push({
      kind: 'self',
      gist,
      at,
      status: String(row.status || 'completed'),
      sourceIds,
      origin: String(row.origin || 'message'),
    });
  }
  return out;
}

function getChatExperiences(store, key, opts) {
  return buildChatExperiences(store, key, opts);
}

function loadDiaryStore() {
  const require = createRequire(import.meta.url);
  return require('../diary-store.js');
}

function awaitImportFs() {
  const require = createRequire(import.meta.url);
  return require('node:fs');
}
function awaitImportPath() {
  const require = createRequire(import.meta.url);
  return require('node:path');
}

function fallbackDiaryEntries(root) {
  const fs = awaitImportFs();
  const path = awaitImportPath();
  const base = path.resolve(String(root || ''));
  const files = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith('.md')) files.push(full);
    }
  };
  walk(path.join(base, 'entries'));
  files.sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
  const out = [];
  for (const file of files) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
    if (!m) continue;
    const meta = {};
    for (const line of m[1].split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx < 0) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (!k) continue;
      try { meta[k] = JSON.parse(v); } catch { meta[k] = v.replace(/^["']|["']$/g, ''); }
    }
    const id = String(meta.id || path.basename(file, '.md')).trim();
    out.push({
      id,
      date: String(meta.date || id.slice(0, 10)),
      time: String(meta.time || ''),
      createdAt: meta.createdAt,
      body: m[2] || '',
    });
  }
  return out;
}

function entryAt(entry) {
  const created = parseTime(entry?.createdAt);
  if (Number.isFinite(created)) return created;
  const date = String(entry?.date || '').trim();
  if (!date) return NaN;
  const time = String(entry?.time || '12:00:00').trim();
  const parsed = Date.parse(`${date}T${time}`);
  if (Number.isFinite(parsed)) return parsed;
  return Date.parse(`${date}T12:00:00Z`);
}

function readDiaryExperiences(diaryRoot, now, store, key, opts = {}) {
  const root = String(diaryRoot || '').trim();
  if (!root) return [];
  let entries = [];
  let mod = null;
  try {
    mod = loadDiaryStore();
  } catch {}
  if (mod) {
    try {
      const listed = mod.listEntries(root, { limit: 100 });
      if (listed?.ok && Array.isArray(listed.entries)) {
        for (const item of listed.entries) {
          let got;
          try { got = mod.readEntry(root, { id: item.id }); } catch { continue; }
          if (!got?.ok || !got.entry) continue;
          entries.push(got.entry);
        }
      }
    } catch {}
  }
  if (!entries.length) {
    try { entries = fallbackDiaryEntries(root); } catch { entries = []; }
  }
  if (!entries.length) return [];
  const out = [];
  for (const entry of entries) {
    const body = String(entry.body || '').trim();
    if (!body) continue;
    if (isGuessLike(body)) continue;
    if (isSelfQuestion(body)) continue;
    if (isHypothetical(body) || isJokeOrSarcasm(body)) continue;
    const at = entryAt(entry);
    if (!Number.isFinite(at) || at <= 0) continue;
    if (Number.isFinite(now) && at > now) continue;
    if (claimsTogether(body) && store?.db) {
      if (!ownerCorroborates(store.db, key, body, at)) continue;
    }
    const status = classifyStatus(body, 'diary');
    if (!status) continue;
    out.push({
      kind: 'self',
      gist: body,
      at,
      status,
      sourceIds: [String(entry.id)],
      origin: 'diary',
    });
  }
  return out;
}

function readLifesimExperiences(lifesim, now, store, key, opts = {}) {
  const list = Array.isArray(lifesim)
    ? lifesim
    : (lifesim && Array.isArray(lifesim.items) ? lifesim.items : []);
  if (!list.length) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const text = String(item.text ?? '').trim();
    if (!text) continue;
    const id = item.id != null ? String(item.id).trim() : '';
    if (!id) continue;
    const at = parseTime(item.at);
    if (!Number.isFinite(at) || at <= 0) continue;
    if (Number.isFinite(now) && at > now) continue;
    let status = String(item.status ?? '').trim();
    if (!['completed', 'planned', 'failed'].includes(status)) {
      status = classifyStatus(text, 'lifesim') || '';
    }
    if (!status) continue;
    if (claimsTogether(text) && store?.db) {
      if (!ownerCorroborates(store.db, key, text, at)) continue;
    }
    out.push({
      kind: 'self',
      gist: text,
      at,
      status,
      sourceIds: [id],
      origin: 'lifesim',
    });
  }
  return out;
}

export function createSelf(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const store = opts.store || null;
  const ownerQQ = opts.ownerQQ != null ? String(opts.ownerQQ).trim() : String(store?.options?.ownerQQ || '').trim();
  const timeZone = typeof opts.timeZone === 'string' && opts.timeZone.trim()
    ? opts.timeZone.trim()
    : (store?.options?.timeZone || 'Europe/London');
  const ownerPrivateKey = String(
    opts.ownerKey
    || store?.ownerKey
    || (ownerQQ ? `private:${ownerQQ}` : '')
  ).trim();
  const diaryRoot = opts.diaryRoot;
  const lifesim = opts.lifesim;
  let hiddenChecker = null;
  const getHiddenChecker = () => {
    if (typeof opts.__sharedHiddenChecker === 'function') return opts.__sharedHiddenChecker;
    if (!hiddenChecker) {
      hiddenChecker = createHiddenChecker({
        ...opts,
        store,
        dbPath: opts.dbPath || store?.dbPath,
        stateDir: opts.stateDir || store?.options?.stateDir,
        historyFile: opts.historyFile || store?.options?.historyFile,
        ownerQQ,
        timeZone,
      });
    } else if (typeof hiddenChecker.refresh === 'function') {
      hiddenChecker.refresh();
    }
    return hiddenChecker;
  };
  return {
    experiences(args = {}) {
      const key = normalizeKey(args.key ?? args.conversationKey ?? args.conversation_key);
      if (!key) return attachItems([]);
      const now = Number.isFinite(Number(args.now)) ? Number(args.now) : Date.now();
      const checker = getHiddenChecker();
      const merged = { ...opts, ...args, store, ownerQQ, timeZone, ownerPrivateKey, checker };
      const out = [];
      if (store && store.db) {
        try {
          out.push(...getChatExperiences(store, key, { ...merged, now }));
        } catch {}
      }
      if (ownerPrivateKey && key === ownerPrivateKey) {
        try {
          out.push(...readDiaryExperiences(diaryRoot, now, store, key, merged));
        } catch {}
        try {
          out.push(...readLifesimExperiences(lifesim, now, store, key, merged));
        } catch {}
      }
      const seen = new Set();
      const filtered = [];
      for (const item of out) {
        if (!item || !item.gist) continue;
        const at = Number(item.at) || 0;
        if (at > now) continue;
        if (checker({ key, at, text: String(item.gist) })) continue;
        if (typeof checker.isTextHidden === 'function' && checker.isTextHidden(String(item.gist), key, at)) continue;
        const ids = (item.sourceIds || []).map(String);
        if (ids.length && ids.every((id) => checker({ key, messageId: id, at, text: String(item.gist) }))) continue;
        const keyId = `${item.origin}|${ids[0] || ''}|${item.gist}`;
        if (seen.has(keyId)) continue;
        seen.add(keyId);
        filtered.push({
          kind: 'self',
          gist: String(item.gist),
          at,
          status: item.status,
          sourceIds: ids.filter((id) => !checker({ key, messageId: id, at, text: String(item.gist) })),
          origin: String(item.origin || 'message'),
        });
      }
      const kept = filtered.filter((item) => item.sourceIds.length);
      kept.sort((a, b) => (b.at - a.at) || String(a.gist).localeCompare(String(b.gist)));
      return attachItems(kept);
    },
  };
}

function attachItems(items, extra = null) {
  const arr = Array.isArray(items) ? items : [];
  try {
    Object.defineProperty(arr, 'items', { value: arr, enumerable: false, configurable: true });
    if (extra && typeof extra === 'object') {
      for (const [k, v] of Object.entries(extra)) {
        Object.defineProperty(arr, k, { value: v, enumerable: false, configurable: true });
      }
    }
  } catch {}
  return arr;
}

// Pre-compile self-experience rule regexes at import time.
try {
  const samples = [
    '我今天去了图书馆。',
    '我本来想去看展，结果没做成。',
    '我猜可能是这样。',
    '你昨天去了图书馆对吧。',
    '我今天自己去了图书馆。',
    '我们一起去了植物园。',
  ];
  for (let i = 0; i < 50; i += 1) {
    for (const sample of samples) {
      classifyStatus(sample, 'message');
      isGuessLike(sample);
      isSelfQuestion(sample);
      sentenceSubjectIsSelf(sample);
    }
    claimsTogether(samples[i % samples.length]);
  }
} catch {}

export default createSelf;
