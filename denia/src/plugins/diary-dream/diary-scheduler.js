// 自主日记调度器：每天一个时间点，让 Denia 在没有 QQ 消息的情况下自行评估
// “今天有没有值得留下的事”。提示词走桥接的 silent 投递，不会向 QQ 发送任何文本。
//
// 安全边界：
//   · 只投递提示词；写不写日记由模型决定，调度器不伪造成功。
//   · 同一天同一个时间点只跑一次；有暂停开关、每日次数上限、失败重试、重启补跑。
//   · 投递后用文件系统复核有没有真的新增日记/草稿，并把观察结果写进状态，便于审计。
//   · 不调用 QQ 发送、不发布 QQ 空间；草稿工具只写本地文件。
import path from 'node:path';
import {
  appendLog, atomicWriteJson, ensureLayout, listDrafts, listEntries, loadDiaryConfig,
  localDateKey, readJsonSafe, resolveDiaryRoot,
} from '../../diary-store.js';

const STATE_NAME = 'scheduler.json';
const STATE_VERSION = 1;

function emptyState() {
  return {
    version: STATE_VERSION,
    lastSlot: '',
    lastRunAt: '',
    lastResult: '',
    lastError: '',
    lastDiaryId: '',
    lastDraftIds: [],
    slots: {},
    runsByDate: {},
    wakesByDate: {},
  };
}

function statePath(root) {
  return path.join(resolveDiaryRoot(root), 'state', STATE_NAME);
}

function readState(root) {
  const raw = readJsonSafe(statePath(root), null);
  const st = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return st;
  return {
    ...st,
    ...raw,
    slots: raw.slots && typeof raw.slots === 'object' && !Array.isArray(raw.slots) ? raw.slots : {},
    runsByDate: raw.runsByDate && typeof raw.runsByDate === 'object' && !Array.isArray(raw.runsByDate) ? raw.runsByDate : {},
    wakesByDate: raw.wakesByDate && typeof raw.wakesByDate === 'object' && !Array.isArray(raw.wakesByDate) ? raw.wakesByDate : {},
    lastDraftIds: Array.isArray(raw.lastDraftIds) ? raw.lastDraftIds : [],
  };
}

function saveState(root, state) {
  const now = Date.now();
  const cutoff = new Date(now - 60 * 86400000).toISOString().slice(0, 10);
  for (const key of Object.keys(state.slots)) {
    if (key.slice(0, 10) < cutoff) delete state.slots[key];
  }
  for (const key of Object.keys(state.runsByDate)) {
    if (key < cutoff) delete state.runsByDate[key];
  }
  for (const key of Object.keys(state.wakesByDate)) {
    if (key < cutoff) delete state.wakesByDate[key];
  }
  atomicWriteJson(statePath(root), state);
}

function clockParts(text) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(text ?? ''));
  return m ? { hh: Number(m[1]), mm: Number(m[2]) } : { hh: 22, mm: 30 };
}

export function inQuietHours(nowMs, cfg) {
  const s = clockParts(cfg.scheduler.quietStart);
  const e = clockParts(cfg.scheduler.quietEnd);
  const sMin = s.hh * 60 + s.mm;
  const eMin = e.hh * 60 + e.mm;
  if (sMin === eMin) return false;
  const d = new Date(nowMs);
  const m = d.getHours() * 60 + d.getMinutes();
  return sMin < eMin ? (m >= sMin && m < eMin) : (m >= sMin || m < eMin);
}

function nextOccurrence(nowMs, timeText) {
  const { hh, mm } = clockParts(timeText);
  const d = new Date(nowMs);
  d.setHours(hh, mm, 0, 0);
  if (d.getTime() <= nowMs + 1000) d.setDate(d.getDate() + 1);
  return d.getTime();
}

function clockText(nowMs) {
  const d = new Date(nowMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function shortText(value, max) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function buildDiaryPrompt({
  nowMs = Date.now(),
  recent = [],
  materials = '',
} = {}) {
  const d = new Date(nowMs);
  const date = localDateKey(d);
  const time = clockText(nowMs);
  const lines = [];
  lines.push(`【自主日记 · 每日评估】${date} ${time}`);
  lines.push('这是你自己的定时整理，不是主人或群友发来的消息。不要调用任何 QQ 发送、回复、点赞、评论或空间发布工具；这一轮不需要对任何人说话。');
  lines.push('');
  if (recent.length) {
    lines.push('【最近几篇日记（只看日期和主题，避免重复）】');
    for (const e of recent.slice(0, 4)) {
      const topics = Array.isArray(e.topics) && e.topics.length ? `主题：${e.topics.join('、')}` : '';
      lines.push(`- ${e.date}${topics ? ` · ${topics}` : ''}`);
    }
    lines.push('');
  }
  if (materials) {
    lines.push('【你最近实际看过的公开内容（只作为回忆线索，不要照抄）】');
    lines.push(shortText(materials, 1800));
    lines.push('');
  }
  lines.push('【怎么做】');
  lines.push('1. 只写你确实知道的事：今天真实发生过的对话、你实际看过的公开内容、记忆卡里已有的信息。不要编造现实经历，不要把想象写成事实。');
  lines.push('2. 先判断今天有没有值得留给自己的一件事。没有就什么都不写，直接结束；不要为了完成任务硬写。');
  lines.push('3. 如果有，调用 mcp__diary-space-safe__write_diary 写一篇第一人称日记，100~600 字，trigger 用 "scheduler"，topics 2~5 个。写完以工具返回的真实路径为准。');
  lines.push('4. 可选：如果其中有一小段确实适合以后公开，调用 mcp__diary-space-safe__qzone_draft_create 生成本地草稿。source 用 "diary" 或 "bili"；不要包含私聊内容、他人隐私、QQ 号、真实姓名或编造的经历。草稿不会发布。');
  lines.push('5. 如果工具报错或不可用，照实说明，不要假装已经写了或发布了。最后用一句话报告你实际做了什么。');
  return lines.join('\n');
}

/**
 * @param {{
 *   root?: string,
 *   ownerKey: string,
 *   deliverPrompt: (key: string, text: string, opts?: object) => Promise<any>,
 *   log?: (...args:any[])=>void,
 *   getMaterials?: () => string,
 *   isBusy?: () => boolean,
 *   now?: () => number,
 *   schedule?: (fn: () => void, ms: number) => any,
 *   cancel?: (handle:any)=>void,
 * }} options
 */
export function createDiaryScheduler({
  root = '',
  ownerKey,
  deliverPrompt,
  log = () => {},
  getMaterials = () => '',
  isBusy = () => false,
  now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms),
  cancel = (handle) => clearTimeout(handle),
} = {}) {
  const base = resolveDiaryRoot(root);
  let timer = null;
  let retryTimer = null;
  let started = false;
  let running = false;

  function logLine(level, payload) {
    try {
      appendLog(base, 'scheduler', { level, ...payload });
    } catch {}
  }

  function scheduleNext() {
    if (timer) cancel(timer);
    const cfg = loadDiaryConfig(base);
    const next = nextOccurrence(now(), cfg.scheduler.time);
    const delay = Math.max(1000, next - now());
    timer = schedule(() => {
      timer = null;
      void fire({ reason: 'scheduled' }).finally(() => {
        if (started) scheduleNext();
      });
    }, delay);
    timer?.unref?.();
  }

  function scheduleRetry(delayMs, reason) {
    if (retryTimer) cancel(retryTimer);
    retryTimer = schedule(() => {
      retryTimer = null;
      if (!started) return;
      void fire({ reason }).finally(() => {
        if (started) scheduleNext();
      });
    }, Math.max(1000, delayMs));
    retryTimer?.unref?.();
  }

  // 投递后复核：模型可能在忙（比如正在 qq_wait_for_messages），提示词会排队，
  // 90 秒内不一定跑完。没看到新文件就按 3/5/10 分钟再查几次，最后一次才记 no-entry；
  // 避免把「还没轮到」误记成「她选择不写」。
  const VERIFY_RETRY_DELAYS = [3 * 60 * 1000, 5 * 60 * 1000, 10 * 60 * 1000];

  function verifyOutcome(startedAtIso, slotKey, attempt = 0) {
    const startedAt = Date.parse(startedAtIso);
    if (!Number.isFinite(startedAt)) return;
    try {
      const entries = listEntries(base, { limit: 5 });
      const fresh = entries.ok
        ? entries.entries.find((e) => Number.isFinite(Date.parse(e.createdAt)) && Date.parse(e.createdAt) >= startedAt)
        : null;
      const drafts = listDrafts(base, { limit: 5 });
      const freshDrafts = drafts.ok
        ? drafts.drafts.filter((x) => Number.isFinite(Date.parse(x.createdAt)) && Date.parse(x.createdAt) >= startedAt)
        : [];
      const found = Boolean(fresh?.id || freshDrafts.length);
      const finalAttempt = attempt >= VERIFY_RETRY_DELAYS.length;
      const st = readState(base);
      const slot = st.slots[slotKey] ?? {};
      st.slots[slotKey] = {
        ...slot,
        observedAt: new Date().toISOString(),
        observedDiaryId: fresh?.id ?? '',
        observedDraftIds: freshDrafts.map((x) => x.id),
      };
      if (fresh?.id) st.lastDiaryId = fresh.id;
      if (freshDrafts.length) st.lastDraftIds = freshDrafts.map((x) => x.id);
      // 只有最终确认没有文件才写 no-entry；中间态写 pending，便于状态接口区分。
      st.lastResult = fresh?.id ? 'diary-written' : found ? 'draft-only' : finalAttempt ? 'no-entry' : 'pending';
      saveState(base, st);
      logLine('info', {
        event: 'verify', slot: slotKey, attempt, diaryId: fresh?.id ?? '', draftIds: freshDrafts.map((x) => x.id),
      });
      log(`[自主日记] ${slotKey} 复核（第 ${attempt + 1} 次）：${fresh?.id ? `已写入 ${fresh.id}` : found ? `只有草稿 ${freshDrafts.length} 条` : finalAttempt ? '没有新增日记' : '暂时没有文件，稍后再查'}${freshDrafts.length ? `；草稿 ${freshDrafts.length} 条` : ''}`);
      if (!found && !finalAttempt && started) {
        const delay = VERIFY_RETRY_DELAYS[attempt];
        const h = schedule(() => verifyOutcome(startedAtIso, slotKey, attempt + 1), delay);
        h?.unref?.();
      }
    } catch (error) {
      log(`[自主日记] 复核失败：${error?.message ?? error}`);
    }
  }

  async function fire({ manual = false, force = false, reason = '' } = {}) {
    if (running) return { ok: false, skipped: true, why: 'running' };
    const cfg = loadDiaryConfig(base);
    const nowMs = now();
    const date = localDateKey(new Date(nowMs));
    const slotKey = `${date} ${cfg.scheduler.time}`;
    const st = readState(base);
    const slot = st.slots[slotKey] ?? {};

    if (!manual && !cfg.scheduler.enabled) {
      logLine('info', { event: 'skip', slot: slotKey, why: 'disabled' });
      return { ok: false, skipped: true, why: 'disabled' };
    }
    if (!force && slot.deliveredAt) {
      return { ok: true, skipped: true, why: 'already-ran', slot: slotKey };
    }
    if (!manual && !force && Number(st.runsByDate[date] ?? 0) >= cfg.scheduler.maxRunsPerDay) {
      return { ok: false, skipped: true, why: 'daily-run-limit' };
    }
    if (!manual && Number(st.wakesByDate[date] ?? 0) >= cfg.scheduler.maxWakesPerDay) {
      return { ok: false, skipped: true, why: 'daily-wake-limit' };
    }
    if (!manual && inQuietHours(nowMs, cfg)) {
      logLine('info', { event: 'skip', slot: slotKey, why: 'quiet-hours' });
      return { ok: false, skipped: true, why: 'quiet-hours' };
    }
    if (!manual && isBusy()) {
      logLine('info', { event: 'skip', slot: slotKey, why: 'busy' });
      scheduleRetry(15 * 60 * 1000, 'busy-retry');
      return { ok: false, skipped: true, why: 'busy' };
    }

    running = true;
    const startedAt = new Date(nowMs).toISOString();
    const attempts = Number(slot.attempts ?? 0) + 1;
    try {
      const recent = listEntries(base, { limit: 4 });
      let materials = '';
      try { materials = String(getMaterials() ?? ''); } catch {}
      const prompt = buildDiaryPrompt({
        nowMs,
        recent: recent.ok ? recent.entries : [],
        materials,
      });
      const result = await deliverPrompt(ownerKey, prompt, { silent: true });
      if (!result || result.ok !== true) {
        throw new Error(result?.error || '投递被拒绝');
      }
      st.slots[slotKey] = {
        ...slot,
        attempts,
        deliveredAt: new Date().toISOString(),
        result: result.queued ? 'queued' : 'delivered',
        reason: reason || (manual ? 'manual' : 'scheduled'),
        observedAt: '',
        observedDiaryId: '',
        observedDraftIds: [],
      };
      st.lastSlot = slotKey;
      st.lastRunAt = new Date().toISOString();
      st.lastResult = result.queued ? 'queued' : 'delivered';
      st.lastError = '';
      st.runsByDate[date] = Number(st.runsByDate[date] ?? 0) + 1;
      st.wakesByDate[date] = Number(st.wakesByDate[date] ?? 0) + 1;
      saveState(base, st);
      logLine('info', {
        event: 'delivered', slot: slotKey, attempts, queued: result.queued === true,
        promptChars: prompt.length, reason: reason || (manual ? 'manual' : 'scheduled'),
      });
      log(`[自主日记] ${slotKey} 提示词已投递（${result.queued ? '本地模型暂不可用，已排队' : 'silent'}）`);
      if (cfg.scheduler.verifyDelayMs > 0) {
        const h = schedule(() => verifyOutcome(startedAt, slotKey), cfg.scheduler.verifyDelayMs);
        h?.unref?.();
      }
      return { ok: true, slot: slotKey, attempts, queued: result.queued === true, promptChars: prompt.length };
    } catch (error) {
      const msg = String(error?.message ?? error).slice(0, 300);
      st.slots[slotKey] = { ...slot, attempts, lastError: msg, lastAttemptAt: new Date().toISOString() };
      st.lastError = msg;
      st.lastResult = 'failed';
      st.lastRunAt = new Date().toISOString();
      saveState(base, st);
      logLine('error', { event: 'failed', slot: slotKey, attempts, error: msg });
      log(`[自主日记] ${slotKey} 投递失败（第 ${attempts} 次）：${msg}`);
      if (attempts < cfg.scheduler.maxAttempts) {
        const delay = cfg.scheduler.retryDelayMs;
        log(`[自主日记] ${Math.round(delay / 60000)} 分钟后重试`);
        scheduleRetry(delay, 'retry');
      }
      return { ok: false, error: msg, attempts };
    } finally {
      running = false;
    }
  }

  function start() {
    if (started) return;
    ensureLayout(base);
    started = true;
    const cfg = loadDiaryConfig(base);
    const st = readState(base);
    log(`[自主日记] 已启动：每天 ${cfg.scheduler.time}；暂停开关 ${cfg.scheduler.enabled ? '开' : '关'}；目录 ${base}`);
    // 重启补跑：错过时间点但仍在补跑窗口内，且今天还没跑过，就补一次。
    try {
      if (cfg.scheduler.enabled && cfg.scheduler.catchUpWindowMs > 0) {
        const nowMs = now();
        const { hh, mm } = clockParts(cfg.scheduler.time);
        const slot = new Date(nowMs);
        slot.setHours(hh, mm, 0, 0);
        const delta = nowMs - slot.getTime();
        const date = localDateKey(new Date(nowMs));
        if (delta > 60 * 1000 && delta <= cfg.scheduler.catchUpWindowMs
            && !st.slots[`${date} ${cfg.scheduler.time}`]?.deliveredAt
            && Number(st.runsByDate[date] ?? 0) < cfg.scheduler.maxRunsPerDay) {
          log(`[自主日记] 启动补跑：${date} ${cfg.scheduler.time}（已过点 ${Math.round(delta / 60000)} 分钟）`);
          const h = schedule(() => { void fire({ reason: 'catch-up' }).finally(() => { if (started) scheduleNext(); }); }, 3000);
          h?.unref?.();
        }
      }
    } catch (error) {
      log(`[自主日记] 补跑检查失败：${error?.message ?? error}`);
    }
    scheduleNext();
  }

  function stop() {
    started = false;
    if (timer) cancel(timer);
    if (retryTimer) cancel(retryTimer);
    timer = null;
    retryTimer = null;
  }

  function status() {
    const cfg = loadDiaryConfig(base);
    const st = readState(base);
    // 从磁盘实时对账：定时复核可能还在重试期间，状态接口也不能把已有文件说成没有。
    const deliveredAt = Date.parse(st.slots[st.lastSlot]?.deliveredAt || '');
    let liveDiaryId = '';
    let liveDraftIds = [];
    if (Number.isFinite(deliveredAt)) {
      try {
        const entries = listEntries(base, { limit: 5 });
        liveDiaryId = entries.ok
          ? entries.entries.find((e) => Number.isFinite(Date.parse(e.createdAt)) && Date.parse(e.createdAt) >= deliveredAt)?.id ?? ''
          : '';
        const drafts = listDrafts(base, { limit: 5 });
        liveDraftIds = drafts.ok
          ? drafts.drafts.filter((x) => Number.isFinite(Date.parse(x.createdAt)) && Date.parse(x.createdAt) >= deliveredAt).map((x) => x.id)
          : [];
      } catch {}
    }
    return {
      root: base,
      ownerKey,
      enabled: cfg.scheduler.enabled,
      time: cfg.scheduler.time,
      running,
      started,
      nextAt: new Date(nextOccurrence(now(), cfg.scheduler.time)).toISOString(),
      lastSlot: st.lastSlot,
      lastRunAt: st.lastRunAt,
      lastResult: liveDiaryId ? 'diary-written' : (st.lastResult === 'no-entry' && liveDraftIds.length ? 'draft-only' : st.lastResult),
      lastError: st.lastError,
      lastDiaryId: st.lastDiaryId,
      lastDraftIds: st.lastDraftIds,
      liveDiaryId,
      liveDraftIds,
      runsToday: Number(st.runsByDate[localDateKey(new Date(now()))] ?? 0),
      wakesToday: Number(st.wakesByDate[localDateKey(new Date(now()))] ?? 0),
    };
  }

  return { start, stop, fire, status };
}
