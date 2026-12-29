import { dataPath } from '../../paths.mjs';
/**
 * 余额查询、充值提示与到账通知（src/billing-watch.js）。
 *
 * 主人私聊命令（固定命令，不经过模型）：
 *   /余额                        DeepSeek 与千问（千问AI平台）当前余额 + 按近 7 天实际变化估算还能用几天
 *   /充值                        选平台
 *   /充值 ds [金额] [微信|支付宝]  DeepSeek：发官方充值页链接 + 链接二维码（官方没有创建订单的接口），盯到账
 *   /充值 千问 [金额]             千问：用官方 CLI 创建支付宝订单 → 先让主人确认 → /充值 确认 → 发付款码，盯到账
 *   /充值 确认 | 状态 | 取消
 *   /千问登录                     千问官方 CLI 的登录（设备流）过期时重新登录
 *
 * 边界（涉及钱，写死）：
 *   · 她永远不付款：付款只发生在主人手机上的支付宝/官方页面里；没有任何支付凭据经过这里。
 *   · 千问：官方 CLI（@qianwenai/qianwen-cli）跑在单独的低权限用户 qwcli 下，登录令牌只在那个用户的目录里；
 *     创建订单前必须主人再确认一次（显示金额和打码的账户），一次确认只创建一张单；
 *     付款链接只认 CLI 返回、且域名在白名单（account.qianwenai.com / cashier.alipay.com / excashier.alipay.com /
 *     qr.alipay.com，与 CLI 自带的白名单一致）的那一条，绝不自己拼。
 *   · DeepSeek：没有官方的创建订单接口，二维码编码的是官方充值页链接（维持原样，主人确认）。
 *   · 全部是固定命令，不是模型可调用的工具，网页/群聊里的内容没法诱导她发起充值。
 *   · 到账靠轮询余额判断，不依赖支付回调；不花一个 token。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import yaml from 'js-yaml';
import qrcode from 'qrcode-generator';

export const DEFAULT_CREDENTIALS_PATH = dataPath('private/.credentials.yaml');
export const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';
export const PRESETS = Object.freeze([10, 20, 50, 100, 200]);

export const DEFAULTS = Object.freeze({
  deepseekLowCny: 10,
  qwenLowCny: 5,
  pollPendingMs: 15_000,
  pollIdleMs: 10 * 60_000,
  orderTtlMs: 30 * 60_000,
  confirmTtlMs: 5 * 60_000,
  arrivalMinDelta: 0.5,
  unexpectedMinDelta: 1,
  alertCooldownMs: 24 * 3600_000,
  authAlertCooldownMs: 12 * 3600_000,
  historyKeepMs: 14 * 24 * 3600_000,
  urls: Object.freeze({
    deepseek: 'https://platform.deepseek.com/top_up',
    qwen: 'https://platform.qianwenai.com/',
  }),
});

const PLATFORM_NAMES = { deepseek: 'DeepSeek', qwen: '千问' };
const PAY_METHODS = ['微信', '支付宝', '银行卡', 'paypal'];
const OFFICIAL_PAGE_HOSTS = new Set(['platform.deepseek.com', 'platform.qianwenai.com', 'www.qianwenai.com']);
const PAYMENT_LINK_HOSTS = new Set(['account.qianwenai.com', 'cashier.alipay.com', 'excashier.alipay.com', 'qr.alipay.com']);
const LOGIN_URL_HOSTS = new Set(['account.qianwenai.com', 'www.qianwenai.com', 'platform.qianwenai.com']);

// ── 小工具 ────────────────────────────────────────────────────────────────────

export function parseMoney(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  const raw = String(v ?? '').replace(/[,\s¥￥]/g, '');
  if (!raw) return NaN; // 缺字段不能被当成 0：否则会误报「余额只剩 ¥0」
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

export const fmt = (n) => `¥${(Math.round(Number(n) * 100) / 100).toFixed(2)}`;

export function parsePlatform(token) {
  const t = String(token ?? '').trim().toLowerCase();
  if (['ds', 'deepseek', '深度求索', 'deep'].includes(t)) return 'deepseek';
  if (['千问', 'qwen', '通义', 'qw', '百炼'].includes(t)) return 'qwen';
  return '';
}

function httpsHost(url) {
  try {
    const u = new URL(url);
    return typeof url==='string' && url.length<=1400 && !/[\s\u0000-\u001f"'<>\\]/u.test(url) &&
      u.protocol === 'https:' && !u.port && !u.username && !u.password && !u.hash ? u.hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

/** 官方「充值页 / 账单页」链接（用于二维码和提示）：只允许官方域名。 */
export function isAllowedPayUrl(url) {
  return OFFICIAL_PAGE_HOSTS.has(httpsHost(url));
}

/** CLI 返回的付款链接：只允许 CLI 自带白名单里的域名。 */
export function isAllowedPaymentLink(url) {
  return PAYMENT_LINK_HOSTS.has(httpsHost(url));
}

/** 从 CLI 输出里取第一条白名单内的付款链接（逐词扫描，不拼接、不改写）。 */
export function pickPaymentUrl(text) {
  for (const m of String(text ?? '').matchAll(/https:\/\/[^\s"'<>)\]]+/g)) {
    if (isAllowedPaymentLink(m[0])) return m[0];
  }
  return '';
}

export function maskAccount(name) {
  const s = String(name ?? '').trim();
  if (!s) return '（未知账户）';
  if (s.length <= 2) return `${s[0]}*`;
  return `${s[0]}${'*'.repeat(Math.min(6, s.length - 2))}${s[s.length - 1]}`;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function scrub(text, ...secrets) {
  let s = String(text ?? '');
  for (const x of secrets) if (x && String(x).length >= 6) s = s.split(String(x)).join('***');
  return s.replace(/\s+/g, ' ').trim().slice(0, 160);
}

// ── 凭据（只剩 DeepSeek 的密钥；千问的登录令牌在 qwcli 用户自己的目录里）──────────

export function readBillingCreds({ credentialsPath = DEFAULT_CREDENTIALS_PATH, env = {} } = {}) {
  let refs = {};
  try {
    const doc = yaml.load(fs.readFileSync(credentialsPath, 'utf8'));
    refs = (doc && typeof doc === 'object' && doc.refs && typeof doc.refs === 'object') ? doc.refs : {};
  } catch {}
  return { deepseekKey: String(env?.DEEPSEEK_API_KEY || refs.DEEPSEEK_API_KEY || '').trim() };
}

// ── DeepSeek 余额 ─────────────────────────────────────────────────────────────

export async function fetchDeepSeekBalance({ apiKey, fetchImpl, timeoutMs = 15_000, url = DEEPSEEK_BALANCE_URL } = {}) {
  if (!apiKey) return { ok: false, platform: 'deepseek', error: '没有配置 DeepSeek 密钥' };
  try {
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    const j = await res.json().catch(() => null);
    if (!res.ok) return { ok: false, platform: 'deepseek', error: `HTTP ${res.status}` };
    const infos = Array.isArray(j?.balance_infos) ? j.balance_infos : [];
    const cny = infos.find((x) => x?.currency === 'CNY') || infos[0];
    if (!cny || cny.currency!=='CNY') return { ok: false, platform: 'deepseek', error: '返回里没有余额信息' };
    const total = parseMoney(cny.total_balance);
    if (!Number.isFinite(total)) return { ok: false, platform: 'deepseek', error: '余额字段无法解析' };
    return {
      ok: true,
      platform: 'deepseek',
      currency: String(cny.currency || 'CNY'),
      available: j?.is_available !== false,
      total,
      toppedUp: parseMoney(cny.topped_up_balance),
      granted: parseMoney(cny.granted_balance),
    };
  } catch (error) {
    return { ok: false, platform: 'deepseek', error: scrub(error?.message ?? error, apiKey) };
  }
}

// Billing providers are injected. No account discovery or implicit shell execution.
const unavailableQwen=async()=>({code:1,stdout:'',stderr:'千问账单服务未接入'});
const unavailablePayment=async()=>({ok:false,error:'未接入支付服务'});

const AUTH_PROBLEM_RE = /unauthori|not logged|not authenticated|login|expired|credential|token|401|未登录|过期/i;

export async function fetchQwenBalance({ run }) {
  const r = await run(['billing', 'balance', 'summary', '--format', 'json']);
  const text = `${r.stdout}\n${r.stderr}`;
  if (r.code !== 0) {
    return { ok: false, platform: 'qwen', error: scrub(text) || `CLI 退出码 ${r.code}`, authProblem: AUTH_PROBLEM_RE.test(text) };
  }
  let j = null;
  try { j = JSON.parse(r.stdout); } catch {}
  const available = parseMoney(j?.availableAmount);
  if (!Number.isFinite(available) || (j.currency && j.currency!=='CNY')) return { ok: false, platform: 'qwen', error: '余额字段无法解析', authProblem: false };
  return { ok: true, platform: 'qwen', currency: String(j?.currency || 'CNY'), available };
}

// ── 二维码（把链接编码成 PNG）──────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export function renderQrPng(text, { scale = 8, margin = 4 } = {}) {
  const qr = qrcode(0, 'M');
  qr.addData(String(text));
  qr.make();
  const n = qr.getModuleCount();
  const size = (n + margin * 2) * scale;
  const rowLen = size + 1;
  const raw = Buffer.alloc(rowLen * size, 0xff);
  for (let y = 0; y < size; y += 1) {
    raw[y * rowLen] = 0;
    const my = Math.floor(y / scale) - margin;
    for (let x = 0; x < size; x += 1) {
      const mx = Math.floor(x / scale) - margin;
      if (my >= 0 && my < n && mx >= 0 && mx < n && qr.isDark(my, mx)) raw[y * rowLen + 1 + x] = 0x00;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ── 消耗估算 ──────────────────────────────────────────────────────────────────

/** 用余额快照历史估算日均消耗：只累加下降量（充值造成的上升不算），至少要覆盖 6 小时。 */
export function estimateDailyBurn(history, nowMs, windowMs = 7 * 24 * 3600_000) {
  const pts = (history || []).filter((p) => Array.isArray(p) && nowMs - p[0] <= windowMs).sort((a, b) => a[0] - b[0]);
  if (pts.length < 2) return null;
  const span = pts[pts.length - 1][0] - pts[0][0];
  if (span < 6 * 3600_000) return null;
  let spent = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const d = pts[i - 1][1] - pts[i][1];
    if (d > 0) spent += d;
  }
  return (spent / span) * 24 * 3600_000;
}

// ── 主体 ──────────────────────────────────────────────────────────────────────

export function createBillingWatch({
  stateFile,
  configPath = '',
  credentialsPath = DEFAULT_CREDENTIALS_PATH,
  notify = async () => {},
  fetchers = null, // 测试注入：{ deepseek: async () => res, qwen: async () => res }
  runQwen=unavailableQwen,
  startQwenRecharge=unavailablePayment,
  fetchImpl,creds,signal,currentSignal=()=>signal,ordersAllowed,maxAmount=200,
  schedule=(fn,ms)=>{const handle=setTimeout(fn,ms);handle.unref?.();return ()=>clearTimeout(handle);},
  nowFn = () => Date.now(),
  log = () => {},
} = {}) {
  if (!stateFile) throw new Error('billing-watch 需要 stateFile');
  let timer = null;
  let ticking = false;
  let running=false;
  let activeRecharge = null; // { orderId, stop }

  function cfg() {
    const c = readJson(configPath, {}) || {};
    const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v !== null && v !== '' ? Number(v) : d);
    const urls = { ...DEFAULTS.urls };
    for (const k of ['deepseek', 'qwen']) {
      const u = c?.urls?.[k];
      if (typeof u === 'string' && isAllowedPayUrl(u)) urls[k] = u;
    }
    return { deepseekLowCny: num(c.deepseekLowCny, DEFAULTS.deepseekLowCny), qwenLowCny: num(c.qwenLowCny, DEFAULTS.qwenLowCny), urls };
  }

  function loadState() {
    const s = readJson(stateFile, null);
    return {
      version: 2,
      snapshots: s?.snapshots || {},
      history: s?.history || { deepseek: [], qwen: [] },
      orders: Array.isArray(s?.orders) ? s.orders : [],
      alerts: s?.alerts || {},
      confirm: s?.confirm || null,
    };
  }
  const saveState = s=>{currentSignal()?.throwIfAborted();writeJsonAtomic(stateFile,s);};

  async function fetchOne(platform) {
    if (fetchers?.[platform]) return fetchers[platform]();
    if (platform==='deepseek') {
      if (!fetchImpl) return {ok:false,platform,error:'未接入余额服务'};
      return fetchDeepSeekBalance({fetchImpl,apiKey:(creds??readBillingCreds({credentialsPath})).deepseekKey});
    }
    return fetchQwenBalance({ run: runQwen });
  }

  const valueOf = (r) => (r?.platform === 'deepseek' ? r.total : r.available);

  async function flush(events) {
    for (const text of events.splice(0)) {
      try { await notify(text); } catch (error) { log(`[billing] 通知失败：${error?.message ?? error}`); }
    }
  }

  function stopRecharge() {
    try { activeRecharge?.stop?.(); } catch {}
    activeRecharge = null;
  }

  /**
   * 查一个平台：写快照和历史，并在这里统一判断「到账」「低余额」「千问登录过期」。
   * 所有入口（定时轮询、/余额、/充值）都走这里，所以不会出现「被 /余额 抢先刷新了快照，到账通知就丢了」。
   */
  async function refresh(platform, state, events) {
    const res = await fetchOne(platform);
    const prev = state.snapshots[platform] || null;
    const now = nowFn();
    if (!res.ok) {
      if (platform === 'qwen' && res.authProblem && now - (state.alerts.qwenAuthAt || 0) >= DEFAULTS.authAlertCooldownMs) {
        state.alerts.qwenAuthAt = now;
        events.push('千问的登录好像过期了，查不到余额。发 /千问登录，我给你一个链接，点开同意一下就行。');
      }
      return { res, prev };
    }
    const value = valueOf(res);
    state.snapshots[platform] = { at: now, value, res };
    const hist = (state.history[platform] = state.history[platform] || []);
    hist.push([now, value]);
    while (hist.length && now - hist[0][0] > DEFAULTS.historyKeepMs) hist.shift();

    for (const o of state.orders) if (o.status === 'pending' && now >= o.expiresAt) o.status = 'expired';
    const order = state.orders.find((o) => o.status === 'pending' && o.platform === platform);
    const delta = prev ? value - prev.value : 0;
    const need = order ? DEFAULTS.arrivalMinDelta : DEFAULTS.unexpectedMinDelta;
    if (prev && delta >= need) {
      if (order) {
        order.status = 'done';
        order.arrived = delta;
        order.arrivedAt = now;
        if (platform === 'qwen') stopRecharge();
        const near = Math.abs(delta - order.amount) <= Math.max(0.5, order.amount * 0.05);
        events.push(`到账了：${PLATFORM_NAMES[platform]} +${fmt(delta)}，现在 ${fmt(value)}。${near ? '' : `（订单是 ${fmt(order.amount)}，和到账金额对不上，你看下是不是填了别的数。）`}`);
      } else {
        events.push(`${PLATFORM_NAMES[platform]} 余额涨了 +${fmt(delta)}，现在 ${fmt(value)}（不是我这边出的单，可能是你自己充的）。`);
      }
    }
    const c = cfg();
    const low = platform === 'deepseek' ? c.deepseekLowCny : c.qwenLowCny;
    const al = (state.alerts[platform] = state.alerts[platform] || { active: false, lastAt: 0 });
    if (value < low) {
      if (!al.active || now - al.lastAt >= DEFAULTS.alertCooldownMs) {
        al.active = true;
        al.lastAt = now;
        events.push(`${PLATFORM_NAMES[platform]} 余额只剩 ${fmt(value)}，低于 ${fmt(low)} 了。要充的话发 /充值 ${platform === 'deepseek' ? 'ds' : '千问'}。`);
      }
    } else if (al.active) {
      al.active = false;
    }
    return { res, prev };
  }

  function statusLine(platform, res, state) {
    const name = PLATFORM_NAMES[platform];
    if (!res.ok) return `${name}：查询失败（${res.error}）`;
    const parts = [];
    if (platform === 'deepseek') {
      parts.push(`${fmt(res.total)}（充值 ${fmt(res.toppedUp)} + 赠送 ${fmt(res.granted)}）`);
      if (!res.available) parts.push('当前不可用');
    } else {
      parts.push(`可用额度 ${fmt(res.available)}`);
    }
    const burn = estimateDailyBurn(state.history[platform], nowFn());
    if (burn && burn > 0.01) {
      const days = valueOf(res) / burn;
      parts.push(`近 7 天日均约 ${fmt(burn)}，大约还能用 ${days >= 10 ? Math.floor(days) : days.toFixed(1)} 天`);
    } else {
      parts.push('消耗趋势还在攒数据');
    }
    if (platform === 'qwen') parts.push('账单每小时更新，数字会有延迟');
    return `${name}：${parts.join('；')}`;
  }

  async function statusText() {
    const state = loadState();
    const events = [];
    const a = await refresh('deepseek', state, events);
    const b = await refresh('qwen', state, events);
    saveState(state);
    const lines = ['当前余额：', statusLine('deepseek', a.res, state), statusLine('qwen', b.res, state)];
    if (!b.res.ok && b.res.authProblem) lines.push('（千问需要重新登录：发 /千问登录。）');
    const open = state.orders.find((o) => o.status === 'pending');
    if (open) lines.push(`有一张待付充值单：${PLATFORM_NAMES[open.platform]} ${fmt(open.amount)}，可用 /余额 核对变化。`);
    if (events.length) schedule(()=>flush(events),500);
    return lines.join('\n');
  }

  function menuText(state) {
    const ds = state.snapshots.deepseek?.res;
    const qw = state.snapshots.qwen?.res;
    return [
      '充哪个？',
      `/充值 ds　— DeepSeek${ds?.ok ? `（现 ${fmt(ds.total)}）` : ''}：发官方充值页链接和二维码，你在页面里选额度付款`,
      `/充值 千问 — 千问${qw?.ok ? `（现 ${fmt(qw.available)}）` : ''}：直接出支付宝付款码，你确认金额后创建订单`,
      '选好平台后再选额度，也可以直接写：/充值 千问 50 或 /充值 ds 50 微信',
    ].join('\n');
  }

  function amountMenu(platform) {
    const cmd = platform === 'deepseek' ? 'ds' : '千问';
    return [`${PLATFORM_NAMES[platform]} 充多少？`, ...PRESETS.map((a) => `/充值 ${cmd} ${a}`), `其他金额直接写数字，例如 /充值 ${cmd} 35。${platform === 'deepseek' ? '想指定支付方式就在后面加「微信」或「支付宝」。' : ''}`].join('\n');
  }

  function hasOpenOrder(state) {
    return state.orders.find((o) => o.status === 'pending' && nowFn() < o.expiresAt);
  }

  const openOrderText = (open) => `还有一张没完成的单：${PLATFORM_NAMES[open.platform]} ${fmt(open.amount)}（${Math.max(1, Math.round((open.expiresAt - nowFn()) / 60000))} 分钟后过期）。付完我会告诉你；不要了就发 /充值 取消。`;

  // DeepSeek：官方没有创建订单的接口，只发官方充值页链接 + 二维码
  async function startDeepSeekOrder({ amount, method = '' }) {
    const c = cfg();
    const url = c.urls.deepseek;
    if (!isAllowedPayUrl(url)) return { ok: false, text: '这个平台的充值链接不在官方域名白名单里，我不发。' };
    const state = loadState();
    const open = hasOpenOrder(state);
    if (open) return { ok: false, text: openOrderText(open) };
    const events = [];
    const { res } = await refresh('deepseek', state, events);
    if (!res.ok) {
      saveState(state);
      return { ok: false, text: `DeepSeek 的余额我现在查不到（${res.error}），没法盯到账，先不出单。稍后再试，或者你直接去官方页面充。` };
    }
    if (events.length) schedule(()=>flush(events),500);
    const order = { id: `rc_${nowFn().toString(36)}`, platform: 'deepseek', amount, method, createdAt: nowFn(), expiresAt: nowFn() + DEFAULTS.orderTtlMs, baseline: valueOf(res), status: 'pending', mode: 'page' };
    state.orders = state.orders.filter((o) => nowFn() - o.createdAt < 7 * 24 * 3600_000).concat(order);
    saveState(state);
    scheduleNext();
    return {
      ok: true,
      order,
      qrPng: renderQrPng(url),
      text: [
        `DeepSeek 充值 ${fmt(amount)}：`,
        url,
        `扫码（或点链接）打开官方充值页，登录后填 ${fmt(amount)}${method ? `、选${method}` : '，并选微信/支付宝'}付款。`,
        '请在官方页面核对，使用 /余额 查看近期变化。',
      ].join('\n'),
    };
  }

  // 千问第一步：确认。先查余额（顺便验证登录有效、记下基线），再查账户并打码展示，等主人 /充值 确认
  const identity=value=>crypto.createHash('sha256').update(String(value)).digest('hex');
  async function readAccount() {
    try {
      const st=await runQwen(['auth','status','--format','json']);
      const account=String(JSON.parse(st.stdout)?.user?.aliyunId??'');
      if (st.code===0 && /^[A-Za-z0-9_.@+-]{3,100}$/.test(account)) return account;
    } catch {}
    return '';
  }
  async function requestQwenOrder({ amount, method }) {
    if (ordersAllowed===false || startQwenRecharge===unavailablePayment || amount>maxAmount || amount<=0)
      return {ok:false,text:'暂未开放此金额的付款码申请。'};
    if (method && method !== '支付宝') {
      return { ok: false, text: `千问的命令行充值只支持支付宝，不支持${method}。要用别的方式就去官方页面：${cfg().urls.qwen}（点「充值」）。` };
    }
    const state = loadState();
    const open = hasOpenOrder(state);
    if (open) return { ok: false, text: openOrderText(open) };
    const events = [];
    const { res } = await refresh('qwen', state, events);
    if (!res.ok) {
      saveState(state);
      return { ok: false, text: `千问的余额我现在查不到（${res.error}），先不出单。${res.authProblem ? '发 /千问登录 重新登录后再试。' : '稍后再试。'}` };
    }
    const account=await readAccount();
    if (!account || res.currency!=='CNY') return {ok:false,text:'无法验证账户或币种，未申请付款码。'};
    state.confirm={platform:'qwen',amount,method:'支付宝',baseline:valueOf(res),account:maskAccount(account),
      accountId:identity(account),code:crypto.randomBytes(4).toString('hex'),ref:crypto.randomUUID(),
      expiresAt:nowFn()+DEFAULTS.confirmTtlMs};
    saveState(state);
    if (events.length) schedule(()=>flush(events),500);
    return {
      ok: true,
      text: [
        `确认给千问充值 ${fmt(amount)}（支付宝）？`,
        `账户：${state.confirm.account}　当前可用额度：${fmt(valueOf(res))}`,
        `回复 /充值 确认 ${state.confirm.code} 创建付款码，或 /充值 取消。5 分钟内有效。`,
        'Denia 只申请付款码，不执行付款。',
      ].join('\n'),
    };
  }

  // 千问第二步：确认后创建订单（一次确认只创建一张）
  async function confirmQwenOrder(code) {
    const state = loadState();
    const c = state.confirm;
    if (!c || nowFn() >= c.expiresAt) {
      if (c) { state.confirm = null; saveState(state); }
      return { ok: false, text: '没有等你确认的充值，或者已经过期了。重新发 /充值 千问 50 这样的命令。' };
    }
    if (!c.code || code!==c.code || !c.ref || ordersAllowed===false || c.amount>maxAmount) return {ok:false,text:'确认码无效或额度已变更。'};
    const open=hasOpenOrder(state);
    state.confirm = null; // 先清掉：同一次确认绝不会创建第二张单
    if (open) { saveState(state); return { ok: false, text: openOrderText(open) }; }
    saveState(state);
    const account=await readAccount();
    if (!account || identity(account)!==c.accountId || nowFn()>=c.expiresAt) return {ok:false,text:'账户已改变或确认过期，未申请付款码。'};
    currentSignal()?.throwIfAborted();
    let r;
    try { r=await startQwenRecharge(c.amount,c.ref); } catch {}
    if (!r?.ok) return {ok:false,text:'未能核对订单结果，请在官方页面确认。不会自动重试。'};
    if (!isAllowedPaymentLink(r.paymentUrl)) {
      try { r.stop?.(); } catch {}
      return { ok: false, text: '订单返回的付款链接不在白名单域名里，已阻止转发。请在官方页面核对订单。' };
    }
    stopRecharge();
    activeRecharge = { stop: r.stop };
    const st2 = loadState();
    const order = { id: `rc_${nowFn().toString(36)}`, platform: 'qwen', amount: c.amount, method: '支付宝', createdAt: nowFn(), expiresAt: nowFn() + DEFAULTS.orderTtlMs, baseline: c.baseline, status: 'pending', mode: 'cli' };
    st2.orders = st2.orders.filter((o) => nowFn() - o.createdAt < 7 * 24 * 3600_000).concat(order);
    saveState(st2);
    scheduleNext();
    return {
      ok: true,
      order,
      qrPng: renderQrPng(r.paymentUrl),
      text: [
        `千问 充值 ${fmt(c.amount)} 的支付宝订单已创建：`,
        r.paymentUrl,
        '请自行核对收款方、金额和账户。Denia 不执行付款。可用 /余额 查询近期变化。',
      ].join('\n'),
    };
  }

  async function qwenLogin() {
    const init = await runQwen(['auth', 'login', '--init-only', '--format', 'json']);
    let url = '';
    try {
      const ev = JSON.parse(init.stdout)?.events?.find((e) => e?.event === 'device_code');
      url = String(ev?.verification_url || '');
    } catch {}
    if (url && !LOGIN_URL_HOSTS.has(httpsHost(url))) {
      return { text: '登录链接不在千问官方域名里，我不发。稍后再试，或者你在服务器上自己跑 qianwen auth login。' };
    }
    if (!url) {
      return { text: `没拿到登录链接（${scrub(`${init.stdout} ${init.stderr}`) || `CLI 退出码 ${init.code}`}）。稍后再试。` };
    }
    schedule(()=>runQwen(['auth', 'login', '--complete', '--timeout', '285', '--format', 'json'], { timeoutMs: 300_000 }).then(r=>exclusive(async () => {
      const ok = r.code === 0 && /"authenticated"\s*:\s*true/.test(r.stdout);
      if (ok) {
        const state = loadState();
        state.alerts.qwenAuthAt = 0;
        const events = [];
        const b = await refresh('qwen', state, events);
        saveState(state);
        await notify(`千问登录好了${b.res.ok ? `，当前可用额度 ${fmt(b.res.available)}` : ''}。`);
        await flush(events);
      } else {
        await notify('千问登录没完成（链接 5 分钟有效，可能过期了）。想重来就再发 /千问登录。');
      }
    })).catch(() => {}),0);
    return { text: ['千问登录：用你已经登录千问AI平台的浏览器打开下面的链接（5 分钟内有效），看一眼授权的权限再同意；同意后我会告诉你。', url].join('\n') };
  }

  async function handleRecharge({ args = [] } = {}) {
    const words = args.map((x) => String(x || '').trim()).filter(Boolean);
    const state = loadState();
    const first = words[0] || '';
    if (!first) {
      const events = [];
      await refresh('deepseek', state, events);
      await refresh('qwen', state, events);
      saveState(state);
      if (events.length) schedule(()=>flush(events),500);
      return { text: menuText(state) };
    }
    const lower = first.toLowerCase();
    if (['确认', 'confirm'].includes(lower)) return confirmQwenOrder(words[1]);
    if (['取消', 'cancel'].includes(lower)) {
      let said = '';
      if (state.confirm) { state.confirm = null; said = '已放弃待确认的充值。'; }
      const open = state.orders.find((o) => o.status === 'pending');
      if (open) {
        open.status = 'cancelled';
        stopRecharge();
        said += `${said ? '' : ''}已取消 ${PLATFORM_NAMES[open.platform]} ${fmt(open.amount)} 的充值单${open.mode === 'cli' ? '（已经创建的支付宝订单不付款会自己过期，我不再盯它）' : ''}。`;
      }
      saveState(state);
      return { text: said || '现在没有待付的充值单。' };
    }
    if (['状态', 'status'].includes(lower)) {
      const open = hasOpenOrder(state);
      if (state.confirm && nowFn() < state.confirm.expiresAt) return { text: `等你确认：千问 ${fmt(state.confirm.amount)}（支付宝）。回复 /充值 确认 ${state.confirm.code}，或 /充值 取消。` };
      if (!open) {
        const last = [...state.orders].reverse().find((o) => o.status === 'done');
        return { text: last ? `现在没有待付的单。上一张已到账：${PLATFORM_NAMES[last.platform]} +${fmt(last.arrived)}。` : '现在没有待付的充值单。' };
      }
      return { text: `待付：${PLATFORM_NAMES[open.platform]} ${fmt(open.amount)}，还剩约 ${Math.max(1, Math.round((open.expiresAt - nowFn()) / 60000))} 分钟，我在盯着。` };
    }
    const platform = parsePlatform(first);
    if (!platform) return { text: `没认出平台「${first}」。可以写 ds 或 千问。` };
    const amountRaw = words[1];
    if (!amountRaw) return { text: amountMenu(platform) };
    if (!/^(?:[1-9][0-9]{0,5}|0)(?:\.[0-9]{1,2})?$/.test(amountRaw) ||
        words.length>3 || (words[2] && !PAY_METHODS.includes(words[2].toLowerCase()))) return {text:'请核对金额与付款方式。'};
    const amount = parseMoney(amountRaw);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) return { text: `金额「${amountRaw}」看不懂，写成数字，比如 50。` };
    const rounded = Math.round(amount * 100) / 100;
    const method = PAY_METHODS.find((m) => words.slice(2).some((w) => w.toLowerCase() === m.toLowerCase())) || '';
    return platform === 'qwen' ? requestQwenOrder({ amount: rounded, method }) : startDeepSeekOrder({ amount: rounded, method });
  }

  // ── 轮询 ────────────────────────────────────────────────────────────────────

  async function tick() {
    if (ticking) return { skipped: true };
    ticking = true;
    const events = [];
    try {
      const state = loadState();
      for (const platform of ['deepseek', 'qwen']) await refresh(platform, state, events);
      for (const o of state.orders) if (o.status === 'pending' && nowFn() >= o.expiresAt) o.status = 'expired';
      if (!state.orders.some((o) => o.status === 'pending')) stopRecharge();
      if (state.confirm && nowFn() >= state.confirm.expiresAt) state.confirm = null;
      saveState(state);
    } catch (error) {
      log(`[billing] tick 出错：${error?.message ?? error}`);
    } finally {
      ticking = false;
    }
    const sent = [...events];
    await flush(events);
    return { events: sent };
  }

  function hasPending() {
    const now = nowFn();
    return loadState().orders.some((o) => o.status === 'pending' && now < o.expiresAt);
  }

  function scheduleNext(ms) {
    if (!running || signal?.aborted) return;
    timer?.();
    timer=schedule(async()=>{
      await exclusive(tick);
      scheduleNext();
    },ms??(hasPending()?DEFAULTS.pollPendingMs:DEFAULTS.pollIdleMs));
  }
  function start() {
    if (running) return;
    running=true;
    scheduleNext(30000);
  }
  function stop() {
    running=false;
    timer?.();
    timer=null;
    stopRecharge();
  }

  // Timers and owner actions update a single document. A late refresh
  // cannot resurrect a consumed confirmation or overwrite a newer order.
  let tail=Promise.resolve();
  function exclusive(fn) {
    const pending=tail.then(()=>{currentSignal()?.throwIfAborted();return fn();});
    tail=pending.catch(()=>{});
    return pending;
  }
  return {statusText:()=>exclusive(statusText),handleRecharge:input=>exclusive(()=>handleRecharge(input)),
    qwenLogin:()=>exclusive(qwenLogin),tick:()=>exclusive(tick),start,stop,status:()=>loadState()};
}
