/**
 * Denia 推特近期记忆与简报模块（twitter-memory.js）。
 *
 * 对齐 src/bili-memory.js：
 *   - 持久化最近 40 条推文摘要到 <stateDir>/twitter-memory.json；
 *   - briefBlock() 仅用于主人私聊或日记素材注入；
 *   - recallBlock() 仅在受众隔离放行（allowRecall === true）时按关键词被动召回。
 */

import fs from 'node:fs';
import path from 'node:path';

const MAX_STORED_ENTRIES = 40;
const SUMMARY_MAX_CHARS = 220;

function compactSummary(text, maxChars = SUMMARY_MAX_CHARS) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1)}…`;
}

function formatShortTime(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr).slice(0, 16);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}Z`;
}

function normalizeStoredEntry(tweet, fallbackChannel = '') {
  if (!tweet || !tweet.id) return null;
  const text = String(tweet.text ?? '').trim();
  const createdAt = String(tweet.createdAt || '').trim();
  const createdAtMs = Number(tweet.createdAtMs) || (createdAt ? Date.parse(createdAt) || 0 : 0);
  const screenName = String(tweet.author?.screenName || tweet.screenName || '').trim();
  const authorName = String(tweet.author?.name || tweet.authorName || screenName).trim();

  return {
    id: String(tweet.id),
    url: String(tweet.url || `https://x.com/${screenName || 'i'}/status/${tweet.id}`),
    authorName,
    screenName,
    text,
    summary: compactSummary(tweet.summary || text),
    createdAt,
    createdAtMs,
    likes: Number(tweet.stats?.likes ?? tweet.likes) || 0,
    retweets: Number(tweet.stats?.retweets ?? tweet.retweets) || 0,
    hasMedia: Array.isArray(tweet.media) ? tweet.media.length > 0 : Boolean(tweet.hasMedia),
    sourceChannel: String(tweet.sourceChannel || fallbackChannel || ''),
    savedAt: String(tweet.savedAt || new Date().toISOString()),
  };
}

function extractQueryTerms(queryText) {
  const raw = String(queryText ?? '').toLowerCase();
  const terms = new Set();

  const latinMatches = raw.match(/@?[a-z0-9_]{2,}/g) || [];
  for (const token of latinMatches) {
    terms.add(token.replace(/^@+/, ''));
  }

  const cjkRuns = raw.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    terms.add(run);
    if (run.length > 2) {
      for (let i = 0; i <= run.length - 2; i += 1) {
        terms.add(run.slice(i, i + 2));
      }
    }
  }

  return Array.from(terms);
}

/**
 * 创建推特近期记忆存储与简报/召回生成器。
 */
export function createTwitterMemory({ stateDir, client, log } = {}) {
  if (!stateDir) {
    throw new Error('createTwitterMemory 需要传入 stateDir');
  }
  const filePath = path.join(stateDir, 'twitter-memory.json');
  const logger = typeof log === 'function' ? log : () => {};

  let state = {
    version: 1,
    updatedAt: '',
    lastRefreshAtMs: 0,
    lastChannel: '',
    entries: [],
  };
  let loaded = false;

  function load({ force = false } = {}) {
    if (loaded && !force) return state;
    loaded = true;
    try {
      if (!fs.existsSync(filePath)) return state;
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      const entries = Array.isArray(parsed?.entries)
        ? parsed.entries.map((e) => normalizeStoredEntry(e)).filter(Boolean)
        : [];
      entries.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
      state = {
        version: 1,
        updatedAt: String(parsed?.updatedAt || ''),
        lastRefreshAtMs: Number(parsed?.lastRefreshAtMs) || 0,
        lastChannel: String(parsed?.lastChannel || ''),
        entries: entries.slice(0, MAX_STORED_ENTRIES),
      };
    } catch (err) {
      logger(`[twitter-memory] 读取失败: ${err?.message ?? err}`);
    }
    return state;
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.tmp-${process.pid}`;
      fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      logger(`[twitter-memory] 落盘失败: ${err?.message ?? err}`);
    }
  }

  /**
   * 将推文数组去重合并到近期记忆（最多保留 40 条）并落盘。
   */
  function ingestTweets(tweets = [], { sourceChannel = '' } = {}) {
    load();
    if (!Array.isArray(tweets) || !tweets.length) {
      return { added: 0, totalStored: state.entries.length };
    }

    const byId = new Map(state.entries.map((e) => [e.id, e]));
    let added = 0;

    for (const raw of tweets) {
      const normalized = normalizeStoredEntry(raw, sourceChannel);
      if (!normalized) continue;
      if (!byId.has(normalized.id)) added += 1;
      byId.set(normalized.id, normalized);
    }

    const merged = Array.from(byId.values());
    merged.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));

    state.entries = merged.slice(0, MAX_STORED_ENTRIES);
    state.updatedAt = new Date().toISOString();
    if (sourceChannel) state.lastChannel = String(sourceChannel);
    save();

    return {
      added,
      totalStored: state.entries.length,
      updatedAt: state.updatedAt,
    };
  }

  /**
   * 调用客户端拉取最新推文并更新近期记忆。
   */
  async function refresh({ force = false, count = 15, mode = 'auto' } = {}) {
    load();
    if (!client || typeof client.getLatestFeed !== 'function') {
      return { ok: false, error: '未提供有效的 twitter client', totalStored: state.entries.length };
    }

    const clientStatus = typeof client.getStatus === 'function' ? client.getStatus() : {};
    const ttlMs = Number(clientStatus.cacheTtlMs) || 60_000;
    const now = Date.now();
    if (!force && state.lastRefreshAtMs && now - state.lastRefreshAtMs < ttlMs && state.entries.length > 0) {
      return {
        ok: true,
        cached: true,
        count: state.entries.length,
        totalStored: state.entries.length,
        updatedAt: state.updatedAt,
      };
    }

    const res = await client.getLatestFeed({ mode, count });
    if (!res?.ok) {
      return {
        ok: false,
        code: res?.code || 'REFRESH_FAILED',
        error: res?.error || '拉取推特最新动态失败',
        totalStored: state.entries.length,
      };
    }

    state.lastRefreshAtMs = now;
    const merged = ingestTweets(res.tweets || [], { sourceChannel: res.sourceChannel || res.mode || '' });
    return {
      ok: true,
      cached: false,
      count: (res.tweets || []).length,
      added: merged.added,
      totalStored: merged.totalStored,
      updatedAt: state.updatedAt,
    };
  }

  /**
   * 生成仅供主人私聊与日记素材使用的简报文本块。
   */
  function briefBlock({ maxItems = 4 } = {}) {
    load();
    if (!state.entries.length) return '';
    const limit = Math.max(1, Math.min(10, Number(maxItems) || 4));
    const lines = ['【近期推特关注动态】'];
    for (const entry of state.entries.slice(0, limit)) {
      const handle = entry.screenName ? `@${entry.screenName}` : '推特用户';
      const authorPart = entry.authorName && entry.authorName !== entry.screenName
        ? `${handle} (${entry.authorName})`
        : handle;
      const timePart = formatShortTime(entry.createdAt);
      const suffix = timePart ? ` [${timePart}]` : '';
      lines.push(`- ${authorPart}: ${entry.summary || '(无正文)'}${suffix}`);
    }
    return lines.join('\n');
  }

  /**
   * 按关键词匹配已缓存推文（仅在受众允许被动检索时调用）。
   */
  function recallBlock(queryText, { maxItems = 3 } = {}) {
    load();
    if (!state.entries.length) return '';
    const terms = extractQueryTerms(queryText);
    if (!terms.length) return '';

    const scored = [];
    for (let idx = 0; idx < state.entries.length; idx += 1) {
      const entry = state.entries[idx];
      const handleLower = entry.screenName.toLowerCase();
      const authorLower = entry.authorName.toLowerCase();
      const textLower = entry.text.toLowerCase();
      let score = 0;

      for (const term of terms) {
        if (handleLower && handleLower === term) {
          score += 5;
        } else if (handleLower.includes(term) || authorLower.includes(term)) {
          score += 3;
        }
        if (textLower.includes(term)) {
          score += term.length >= 4 ? 3 : 2;
        }
      }

      if (score > 0) {
        scored.push({ entry, score, recencyRank: -idx });
      }
    }

    if (!scored.length) return '';
    scored.sort((a, b) => (b.score - a.score) || (b.recencyRank - a.recencyRank));

    const limit = Math.max(1, Math.min(8, Number(maxItems) || 3));
    const lines = ['【推特相关记忆】'];
    for (const { entry } of scored.slice(0, limit)) {
      const handle = entry.screenName ? `@${entry.screenName}` : (entry.authorName || '推特用户');
      lines.push(`- ${handle}: ${entry.summary || '(无正文)'} (${entry.url})`);
    }
    return lines.join('\n');
  }

  function status() {
    load();
    return {
      file: filePath,
      updatedAt: state.updatedAt,
      totalEntries: state.entries.length,
      lastChannel: state.lastChannel,
    };
  }

  return {
    load,
    ingestTweets,
    refresh,
    briefBlock,
    recallBlock,
    status,
  };
}
