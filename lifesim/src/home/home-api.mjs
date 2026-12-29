import {lifeAsset} from '../paths.mjs';
// Denia 自己的小屋：钱包 + 商店 + 摆放的统一入口。
// 纯本地、零 LLM、零网络。所有货币都是虚拟英镑（simulated:true），没有任何真实支付通道。
// 规则：每月 1 日入账 £1000（结转上限 £2000）；每天扣 £5 生活开销（食饮，余额不够就只扣剩下的，不会负）；
// 每天最多 6 次摆放改动；卖出退 50%；开局自带的基础家具只能挪、不能卖。
import fs from 'node:fs';
import { openLifeSimDb, DEFAULT_LIFESIM_DB_PATH } from '../storage/db.mjs';
import { createDecorationEngine } from '../indoor/decoration-engine.mjs';
import { createVirtualEconomy, loadShopCatalogue } from '../economy/virtual-economy.mjs';
import { ensureHomeSeeded } from '../indoor/home-manager.mjs';

export const HOME_CONFIG_PATH = lifeAsset('home.fixture.json');
export const HOME_RULES = Object.freeze({
  monthlyAllowance: 1000,
  carryCap: 2000,
  dailyLiving: 5,
  dailyChangeLimit: 6,
  sellRate: 0.5,
  maxCatchupDays: 7,
  timezone: 'Europe/London',
});

// ── HSBC UK 利率（储蓄账户对标 Online Bonus Saver）。数字来自官网页面解析，抓取失败沿用上次值 ──
export const HSBC_RATES_URL = 'https://www.hsbc.co.uk/savings/interest-rates/';
export const DEFAULT_HSBC_RATES = Object.freeze({
  bonusAer: 3.75, bonusGross: 3.69, bonusCap: 50000, stdAer: 1.10, stdGross: 1.09,
  effective: '2026-11-10', source: 'fallback', fetchedAt: '',
});
const MONTHS = { January: '01', February: '02', March: '03', April: '04', May: '05', June: '06', July: '07', August: '08', September: '09', October: '10', November: '11', December: '12' };

/** 从 HSBC 利率页（HTML 或纯文本）解析奖励/标准利率。解析不出或数值不合理返回 null。 */
export function parseHsbcRates(htmlOrText) {
  let t = String(htmlOrText ?? '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ');
  t = t.replace(/&pound;/g, '£').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const bonus = /Interest including bonus[^%]*?Effective date\s+(\d{1,2}) (\w+) (\d{4})\s+Amount\s+£1 to £([\d,]+)\s+Interest rate\s+([\d.]+)% AER \/ ([\d.]+)% gross/.exec(t);
  const std = /Standard rates\s+Effective date\s+(\d{1,2}) (\w+) (\d{4})\s+Amount\s+All balances\s+Interest rate\s+([\d.]+)% AER \/ ([\d.]+)% gross/.exec(t);
  if (!bonus || !std) return null;
  const mm = MONTHS[bonus[2]];
  if (!mm) return null;
  const out = {
    bonusAer: Number(bonus[5]), bonusGross: Number(bonus[6]), bonusCap: Number(bonus[4].replace(/,/g, '')),
    stdAer: Number(std[4]), stdGross: Number(std[5]),
    effective: `${bonus[3]}-${mm}-${String(bonus[1]).padStart(2, '0')}`,
  };
  const sane = (x) => Number.isFinite(x) && x >= 0 && x <= 15;
  if (![out.bonusAer, out.bonusGross, out.stdAer, out.stdGross].every(sane) || !(out.bonusCap >= 1000)) return null;
  if (out.bonusGross > out.bonusAer || out.stdGross > out.stdAer) return null; // gross 不会高于 AER
  return out;
}

async function defaultFetcher(url) {
  // 只发一个普通 GET，不带任何个人信息；6 秒超时。
  const res = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/124 Safari/537.36' } });
  if (!res.ok) throw new Error(`HSBC 页面 HTTP ${res.status}`);
  return res.text();
}

const PLACEABLE = new Set(['furniture', 'decoration', 'low_seating', 'window_decor']);
const GBP = (n) => `£${Number(n).toLocaleString('en-GB')}`;

const ERR_TEXT = {
  ZONE_CATEGORY_RESTRICTED: '这个区域只允许放低矮坐具和窗边软装（懒人椅、坐垫、窗帘、窗台绿植这类）。',
  ZONE_RESERVED_EMPTY: '这个区域目前是留白的。',
  HIGH_CABINET_FORBIDDEN: '这个区域不能放高柜。',
  POSITION_OCCUPIED: '这个位置已经有东西了，换个位置名。',
  ZONE_CAPACITY_EXCEEDED: '这个区域已经放满了。',
  INSUFFICIENT_VIRTUAL_BALANCE: '余额不够。',
  OBJECT_NOT_FOUND: '没找到这件东西，用 view 看一下编号。',
  UNKNOWN_ZONE: '没有这个区域，用 view 看区域名。',
  UNKNOWN_ITEM: '商店里没有这个商品，用 shop 看编号。',
  INSUFFICIENT_INVENTORY: '仓库里没有这件东西，先买。',
};

function localParts(ms, tz) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const day = f.format(new Date(ms)); // YYYY-MM-DD
  return { day, month: day.slice(0, 7) };
}

function addDays(day, n) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function createHomeApi({ dbPath = DEFAULT_LIFESIM_DB_PATH, homeConfigPath = HOME_CONFIG_PATH, cataloguePath, wardrobePath, now = Date.now } = {}) {
  const homeConfig = JSON.parse(fs.readFileSync(homeConfigPath, 'utf8'));
  const db = openLifeSimDb(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS home_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS home_actions (day TEXT PRIMARY KEY, changes INTEGER NOT NULL DEFAULT 0);
  `);
  const nowIso = () => new Date(Number(now())).toISOString();
  ensureHomeSeeded(db, homeConfig, nowIso());
  const catalogue = cataloguePath ? loadShopCatalogue(cataloguePath) : loadShopCatalogue();
  const eco = createVirtualEconomy({ db, catalogue, initialBalance: 0, now });
  const engine = createDecorationEngine({ db, homeConfig, now });
  const itemById = new Map(catalogue.items.map((i) => [i.itemId, i]));
  const zoneName = (zoneId) => homeConfig.zones.find((z) => z.zoneId === zoneId)?.name || zoneId;

  const getMeta = (k) => db.prepare('SELECT v FROM home_meta WHERE k = ?').get(k)?.v ?? null;
  const setMeta = (k, v) => db.prepare('INSERT INTO home_meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));
  const today = () => localParts(Number(now()), HOME_RULES.timezone);

  function balance() { return eco.getBalance().balance; }

  // 月度入账 + 逐日生活开销（补扣最多 7 天）。幂等：同一天/同一月只做一次。
  function settle() {
    const { day, month } = today();
    const notes = [];
    if (getMeta('allowance_month') !== month) {
      const room = HOME_RULES.carryCap - balance();
      const amount = Math.min(HOME_RULES.monthlyAllowance, room);
      if (amount >= 1) {
        const r = eco.grantAllowance({ amount, reason: `monthly_allowance_${month}`, txId: `allowance-${month}` });
        if (r.ok) notes.push(`本月生活费入账 ${GBP(amount)}`);
      }
      setMeta('allowance_month', month);
    }
    const last = getMeta('living_last');
    if (!last) {
      setMeta('living_last', day);
    } else if (last < day) {
      let start = addDays(last, 1);
      const earliest = addDays(day, -(HOME_RULES.maxCatchupDays - 1));
      if (start < earliest) start = earliest;
      let charged = 0;
      for (let d = start; d <= day; d = addDays(d, 1)) {
        const txId = `living-${d}`;
        if (db.prepare('SELECT 1 FROM virtual_transactions WHERE tx_id = ?').get(txId)) continue;
        const bal = balance();
        const cost = Math.min(HOME_RULES.dailyLiving, bal);
        const after = bal - cost;
        db.prepare('UPDATE virtual_wallet SET balance = ?, updated_at = ? WHERE id = 1').run(after, nowIso());
        db.prepare(`INSERT INTO virtual_transactions (tx_id, tx_type, item_id, item_name, category, quantity, unit_price, total_cost, balance_after, simulated, status, reason, created_at)
          VALUES (?, 'living_cost', NULL, '日常食饮', 'living', 1, ?, ?, ?, 1, 'completed', ?, ?)`)
          .run(txId, cost, cost, after, `daily_living_${d}`, nowIso());
        charged += cost;
      }
      setMeta('living_last', day);
      if (charged) notes.push(`日常食饮已扣 ${GBP(charged)}`);
    }
    return notes;
  }

  function changesToday() { return Number(db.prepare('SELECT changes FROM home_actions WHERE day = ?').get(today().day)?.changes ?? 0); }
  function bumpChange() {
    db.prepare('INSERT INTO home_actions (day, changes) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET changes = changes + 1').run(today().day);
  }
  const changesLeft = () => Math.max(0, HOME_RULES.dailyChangeLimit - changesToday());
  const limitHit = () => ({ ok: false, code: 'DAILY_CHANGE_LIMIT', text: `今天已经改了 ${HOME_RULES.dailyChangeLimit} 次，明天再折腾。买东西不受这个限制。` });

  function resolveZone(input) {
    const s = String(input ?? '').trim();
    if (!s) return null;
    const exact = homeConfig.zones.find((z) => z.zoneId === s || z.name === s);
    if (exact) return exact.zoneId;
    const part = homeConfig.zones.filter((z) => z.name.includes(s) || s.includes(z.name));
    return part.length === 1 ? part[0].zoneId : null;
  }

  function itemIdOfObject(objectId) {
    const m = /^(.+)-(\d+)$/.exec(String(objectId));
    return m && itemById.has(m[1]) ? m[1] : null;
  }

  function nextHandle(itemId) {
    const n = db.prepare("SELECT COUNT(*) AS n FROM room_objects WHERE object_id LIKE ?").get(`${itemId}-%`).n;
    let seq = Number(n) + 1;
    while (db.prepare('SELECT 1 FROM room_objects WHERE object_id = ?').get(`${itemId}-${seq}`)) seq += 1;
    return `${itemId}-${seq}`;
  }

  function freeSpot(zoneId) {
    const used = new Set(db.prepare('SELECT position FROM room_objects WHERE removed = 0 AND zone_id = ?').all(zoneId).map((o) => o.position));
    for (let i = 1; i < 99; i += 1) if (!used.has(`spot_${i}`)) return `spot_${i}`;
    return `spot_${Date.now()}`;
  }

  const BASE_LABELS = {
    carpet: '地毯', large_desk: '大书桌', computer: '电脑', low_bookshelf_reachable: '矮书架（自带）', floor_lamp: '落地灯',
    bed_2x2: '2m 大床', dark_solid_bedding: '深色纯色床品', thick_warm_quilt: '厚暖被', waist_pillow_display: '腰枕（摆着）',
    waist_pillow_hug: '腰枕（抱着）', semi_open_counter: '半开放台面', fridge: '冰箱', dishwasher: '洗碗机',
    washing_machine: '洗衣机', wardrobe: '衣柜', dry_wet_separated_shower: '干湿分离淋浴', sink: '洗手台',
  };
  function activeObjects() {
    return db.prepare(`SELECT object_id, zone_id, label, position, acquisition_source, virtual_cost FROM room_objects WHERE removed = 0 ORDER BY zone_id, object_id`).all()
      .map((o) => ({ ...o, label: o.acquisition_source === 'initial' ? (BASE_LABELS[o.label] || o.label) : o.label }));
  }

  function fail(code, extra = '') {
    return { ok: false, code, text: `${ERR_TEXT[code] || '没成功'}${extra ? ` ${extra}` : ''}`.trim() };
  }

  // ───────────────────────── 只读 ─────────────────────────
  function view() {
    const notes = settle();
    const lines = [];
    lines.push(`【你的小屋】${homeConfig.areaLabel}，${homeConfig.areaSqm}㎡ 单间`);
    lines.push(`余额 ${GBP(balance())}｜储蓄 ${GBP2(savingsRow().balance_p)}｜今天还能改 ${changesLeft()} 次摆放`);
    if (notes.length) lines.push(`刚结算：${notes.join('；')}`);
    const objs = activeObjects();
    for (const z of homeConfig.zones) {
      const mine = objs.filter((o) => o.zone_id === z.zoneId);
      const rule = z.zoneId === 'window_sunlight_spot' ? '（只放低矮坐具/窗边软装，留出躺下晒太阳的地方）' : (z.constraints?.noHighCabinets ? '（不放高柜）' : '');
      lines.push(`· ${z.name} [${z.zoneId}]${rule}：${mine.length ? mine.map((o) => `${o.label}(${o.object_id}@${o.position})`).join('、') : '空'}`);
    }
    const inv = db.prepare("SELECT item_id, name, category, quantity FROM inventory WHERE quantity > 0 ORDER BY category, item_id").all();
    const stash = inv.filter((i) => PLACEABLE.has(i.category));
    lines.push(`仓库（可摆）：${stash.length ? stash.map((i) => `${i.name}(${i.item_id})×${i.quantity}`).join('、') : '无'}`);
    const food = inv.filter((i) => !PLACEABLE.has(i.category));
    if (food.length) lines.push(`食饮存货：${food.map((i) => `${i.name}×${i.quantity}`).join('、')}`);
    return { ok: true, text: lines.join('\n') };
  }

  function shop({ category = null } = {}) {
    settle();
    const bal = balance();
    const items = catalogue.items.filter((i) => !category || i.category === category);
    const names = { low_seating: '低矮坐具', window_decor: '窗边软装', furniture: '家具', decoration: '摆设', food: '食物', drink: '饮品' };
    const groups = {};
    for (const i of items) (groups[i.category] ||= []).push(i);
    const lines = [`【商店】余额 ${GBP(bal)}（虚拟英镑，没有真钱）`];
    for (const [cat, list] of Object.entries(groups)) {
      lines.push(`${names[cat] || cat}：${list.map((i) => `${i.itemId} ${i.name} ${GBP(i.unitPrice)}${i.isHighCabinet ? '(高柜)' : ''}`).join('；')}`);
    }
    return { ok: true, text: lines.join('\n') };
  }

  function wallet() {
    const notes = settle();
    const rows = db.prepare('SELECT tx_type, item_name, total_cost, balance_after, status, created_at FROM virtual_transactions ORDER BY created_at DESC, rowid DESC LIMIT 8').all();
    const lines = [`余额 ${GBP(balance())}（每月 1 日入账 ${GBP(HOME_RULES.monthlyAllowance)}，结转上限 ${GBP(HOME_RULES.carryCap)}；每天食饮开销 ${GBP(HOME_RULES.dailyLiving)}）`];
    if (notes.length) lines.push(`刚结算：${notes.join('；')}`);
    const TYPE = { purchase: '购买', credit_grant: '入账', living_cost: '日常食饮', blocked_real_payment: '被拦截', savings_deposit: '存入储蓄' };
    for (const r of rows) {
      const amt = r.tx_type === 'credit_grant' ? '' : ` ${GBP(r.total_cost)}`;
      lines.push(`${r.created_at.slice(0, 10)} ${TYPE[r.tx_type] || r.tx_type}${r.item_name ? ` ${r.item_name}` : ''}${amt} → 余额 ${GBP(r.balance_after)}${r.status === 'completed' ? '' : `（${r.status === 'rejected_insufficient_balance' ? '余额不足未成交' : r.status}）`}`);
    }
    return { ok: true, text: lines.join('\n') };
  }

  // ───────────────────────── 写 ─────────────────────────
  function buy({ itemId, quantity = 1 } = {}) {
    settle();
    const item = itemById.get(String(itemId ?? '').trim());
    if (!item) return fail('UNKNOWN_ITEM');
    const q = Math.max(1, Math.min(20, Math.floor(Number(quantity) || 1)));
    if (PLACEABLE.has(item.category) && q > 3) return { ok: false, code: 'TOO_MANY', text: '一次最多买 3 件家具/摆设。' };
    const r = eco.purchaseItem({ itemId: item.itemId, quantity: q });
    if (!r.ok) return fail(r.code, `余额 ${GBP(r.balance ?? balance())}，需要 ${GBP(r.required ?? item.unitPrice * q)}。`);
    return { ok: true, text: `买了 ${item.name}×${q}，花 ${GBP(item.unitPrice * q)}，余额 ${GBP(r.balanceAfter ?? balance())}。东西在仓库里，要用 place 摆进房间。` };
  }

  function place({ itemId, zone, position } = {}) {
    settle();
    const item = itemById.get(String(itemId ?? '').trim());
    if (!item) return fail('UNKNOWN_ITEM');
    if (!PLACEABLE.has(item.category)) return { ok: false, code: 'NOT_PLACEABLE', text: '食物饮品不用摆，放在仓库里就行。' };
    const zoneId = resolveZone(zone);
    if (!zoneId) return fail('UNKNOWN_ZONE');
    if (Array.isArray(item.zones) && item.zones.length && !item.zones.includes(zoneId)) {
      return { ok: false, code: 'ZONE_NOT_FOR_ITEM', text: `${item.name} 只适合放在：${item.zones.map(zoneName).join('、')}。` };
    }
    if (changesLeft() <= 0) return limitHit();
    const inv = db.prepare('SELECT quantity FROM inventory WHERE item_id = ?').get(item.itemId);
    if (!inv || Number(inv.quantity) < 1) return fail('INSUFFICIENT_INVENTORY');
    const pos = String(position ?? '').trim() || freeSpot(zoneId);
    const handle = nextHandle(item.itemId);
    const r = engine.placeObject({
      objectId: handle, itemId: item.itemId, zoneId, category: item.category, label: item.name,
      position: pos, isHighCabinet: item.isHighCabinet === true, acquisitionSource: 'purchased', virtualCost: item.unitPrice,
    });
    if (!r.ok) return fail(r.code);
    bumpChange();
    return { ok: true, handle, text: `摆好了：${item.name} → ${zoneName(zoneId)}（${pos}），编号 ${handle}。今天还能改 ${changesLeft()} 次。` };
  }

  function move({ objectId, zone, position } = {}) {
    settle();
    const id = String(objectId ?? '').trim();
    const zoneId = resolveZone(zone);
    if (!zoneId) return fail('UNKNOWN_ZONE');
    const iid = itemIdOfObject(id);
    const item = iid ? itemById.get(iid) : null;
    if (item && Array.isArray(item.zones) && item.zones.length && !item.zones.includes(zoneId)) {
      return { ok: false, code: 'ZONE_NOT_FOR_ITEM', text: `${item.name} 只适合放在：${item.zones.map(zoneName).join('、')}。` };
    }
    if (changesLeft() <= 0) return limitHit();
    const pos = String(position ?? '').trim() || freeSpot(zoneId);
    const r = engine.moveObject({ objectId: id, targetZoneId: zoneId, targetPosition: pos });
    if (!r.ok) return fail(r.code);
    bumpChange();
    return { ok: true, text: `挪好了：${id} → ${zoneName(zoneId)}（${pos}）。今天还能改 ${changesLeft()} 次。` };
  }

  function remove({ objectId, mode = 'store' } = {}) {
    settle();
    const id = String(objectId ?? '').trim();
    const row = db.prepare('SELECT object_id, label, acquisition_source, virtual_cost FROM room_objects WHERE object_id = ? AND removed = 0').get(id);
    if (!row) return fail('OBJECT_NOT_FOUND');
    if (row.acquisition_source === 'initial') return { ok: false, code: 'BASE_FURNITURE', text: '这是房子自带的基础家具，只能挪位置，不能收走或卖掉。' };
    if (changesLeft() <= 0) return limitHit();
    const iid = itemIdOfObject(id);
    if (mode === 'sell') {
      const r = engine.removeObject({ objectId: id, returnToInventory: false });
      if (!r.ok) return fail(r.code);
      const refund = Math.floor(Number(row.virtual_cost) * HOME_RULES.sellRate);
      let after = balance();
      if (refund >= 1) {
        const g = eco.grantAllowance({ amount: refund, reason: `sell_refund:${id}`, txId: `sell-${id}-${Number(now())}` });
        if (g.ok) after = g.balanceAfter ?? balance();
      }
      bumpChange();
      return { ok: true, text: `卖掉了 ${row.label}，退 ${GBP(refund)}（原价的一半），余额 ${GBP(after)}。` };
    }
    if (!iid) return { ok: false, code: 'CANNOT_STORE', text: '这件东西没法收回仓库，只能 sell。' };
    const r = engine.removeObject({ objectId: id, returnToInventory: true, itemId: iid });
    if (!r.ok) return fail(r.code);
    bumpChange();
    return { ok: true, text: `收回仓库了：${row.label}。今天还能改 ${changesLeft()} 次。` };
  }

  function grant({ amount, reason = 'owner_gift' } = {}) {
    const r = eco.grantAllowance({ amount: Math.floor(Number(amount)), reason, txId: `gift-${Number(now())}` });
    if (!r.ok) return { ok: false, code: r.code, text: '赠送失败：金额无效。' };
    return { ok: true, text: `收到 ${GBP(Math.floor(Number(amount)))}，余额 ${GBP(r.balanceAfter ?? balance())}。` };
  }

  // ───────────────────────── 储蓄账户（对标 HSBC UK Online Bonus Saver） ─────────────────────────
  // 当月没有取款：奖励利率（£50,000 以内），否则当月全按标准利率。按日累计、月末入账（按 gross 利率，月复利，等价 AER）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS savings_account (
      id INTEGER PRIMARY KEY CHECK (id = 1), balance_p INTEGER NOT NULL DEFAULT 0,
      acc_bonus REAL NOT NULL DEFAULT 0, acc_std REAL NOT NULL DEFAULT 0, last_accrual TEXT, opened_at TEXT
    );
    CREATE TABLE IF NOT EXISTS savings_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, amount_p INTEGER NOT NULL, balance_p INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    );
  `);
  const GBP2 = (p) => `£${(Number(p) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const getRates = () => { try { const raw = getMeta('hsbc_rates'); if (raw) return JSON.parse(raw); } catch { /* 用默认 */ } return { ...DEFAULT_HSBC_RATES }; };

  async function refreshRatesIfStale({ fetcher = defaultFetcher, ttlMs = 12 * 3600 * 1000, force = false } = {}) {
    const cur = getRates();
    const fetchedAt = Date.parse(cur.fetchedAt || '') || 0;
    if (!force && fetchedAt && Number(now()) - fetchedAt < ttlMs) return { ok: true, cached: true, rates: cur };
    try {
      const html = await fetcher(HSBC_RATES_URL);
      const parsed = parseHsbcRates(html);
      if (!parsed) throw new Error('页面里没解析到利率');
      const next = { ...parsed, source: HSBC_RATES_URL, fetchedAt: nowIso() };
      setMeta('hsbc_rates', JSON.stringify(next));
      return { ok: true, cached: false, rates: next };
    } catch (error) {
      // 失败就沿用上一次的数字，并把失败时间留着，下次再试（不每次请求都去敲 HSBC）
      const keep = { ...cur, lastError: String(error?.message ?? error).slice(0, 120), fetchedAt: cur.fetchedAt || '' };
      setMeta('hsbc_rates', JSON.stringify(keep));
      return { ok: false, rates: keep, error: keep.lastError };
    }
  }

  function savingsRow() {
    let row = db.prepare('SELECT * FROM savings_account WHERE id = 1').get();
    if (!row) {
      db.prepare('INSERT INTO savings_account (id, balance_p, last_accrual, opened_at) VALUES (1, 0, ?, ?)').run(today().day, nowIso());
      row = db.prepare('SELECT * FROM savings_account WHERE id = 1').get();
    }
    return row;
  }

  function accrueSavings() {
    const row = savingsRow();
    const rates = getRates();
    const { day } = today();
    let last = row.last_accrual || day;
    if (last >= day) return [];
    const earliest = addDays(day, -800);
    if (last < earliest) last = earliest;
    let { balance_p: bal, acc_bonus: accB, acc_std: accS } = row;
    const notes = [];
    for (let d = addDays(last, 1); d <= day; d = addDays(d, 1)) {
      const bonusPart = Math.min(bal, Math.round(rates.bonusCap * 100));
      accB += (bonusPart * rates.bonusGross / 100 + (bal - bonusPart) * rates.stdGross / 100) / 365;
      accS += (bal * rates.stdGross / 100) / 365;
      if (addDays(d, 1).slice(0, 7) !== d.slice(0, 7)) {
        const month = d.slice(0, 7);
        const withdrew = getMeta(`sav_wd_${month}`) === '1';
        const interest = Math.round(withdrew ? accS : accB);
        bal += interest;
        db.prepare('INSERT INTO savings_ledger (kind, amount_p, balance_p, note, created_at) VALUES (?, ?, ?, ?, ?)')
          .run('interest', interest, bal, `${month} ${withdrew ? '当月有取款，按标准利率' : '按奖励利率'}`, nowIso());
        notes.push(`${month} 储蓄利息入账 ${GBP2(interest)}（${withdrew ? '标准利率' : '奖励利率'}）`);
        accB = 0; accS = 0;
      }
    }
    db.prepare('UPDATE savings_account SET balance_p = ?, acc_bonus = ?, acc_std = ?, last_accrual = ? WHERE id = 1').run(bal, accB, accS, day);
    return notes;
  }

  function savings() {
    const notes = [...settle(), ...accrueSavings()];
    const row = savingsRow();
    const rates = getRates();
    const { month } = today();
    const withdrew = getMeta(`sav_wd_${month}`) === '1';
    const lines = [
      `【储蓄账户】对标 HSBC UK Online Bonus Saver（虚拟，没有真钱）`,
      `余额 ${GBP2(row.balance_p)}｜活期钱包 ${GBP(balance())}`,
      `奖励利率 ${rates.bonusAer}% AER（${rates.bonusGross}% gross，£${Number(rates.bonusCap).toLocaleString('en-GB')} 以内），当月没取过款才有；标准利率 ${rates.stdAer}% AER（${rates.stdGross}% gross）`,
      `本月：${withdrew ? '已经取过款，本月全部按标准利率，下个月恢复' : '还没取过款，奖励利率保持中'}｜本月累计利息约 ${GBP2(Math.round(withdrew ? row.acc_std : row.acc_bonus))}（月底入账，下面的数字是估计）`,
      `利率来源：HSBC UK 官网（生效日 ${rates.effective}${rates.source === 'fallback' ? '，目前还是内置默认值' : `，抓取于 ${String(rates.fetchedAt || '').slice(0, 10)}`}${rates.lastError ? `，最近一次刷新失败所以沿用旧数字` : ''}）。利率是浮动的，会随官网变化。`,
    ];
    if (notes.length) lines.push(`刚结算：${notes.join('；')}`);
    const rows = db.prepare('SELECT kind, amount_p, balance_p, note, created_at FROM savings_ledger ORDER BY id DESC LIMIT 5').all();
    const KIND = { deposit: '存入', withdraw: '取出', interest: '利息' };
    for (const r of rows) lines.push(`${r.created_at.slice(0, 10)} ${KIND[r.kind] || r.kind} ${GBP2(r.amount_p)} → ${GBP2(r.balance_p)}${r.note ? `（${r.note}）` : ''}`);
    return { ok: true, text: lines.join('\n') };
  }

  function deposit({ amount } = {}) {
    settle(); accrueSavings();
    const n = Math.floor(Number(amount));
    if (!Number.isFinite(n) || n < 1) return { ok: false, code: 'INVALID_AMOUNT', text: '存多少？至少 £1，整数英镑。' };
    const bal = balance();
    if (n > bal) return { ok: false, code: 'INSUFFICIENT_VIRTUAL_BALANCE', text: `活期钱包只有 ${GBP(bal)}，存不了 ${GBP(n)}。` };
    const after = bal - n;
    const row = savingsRow();
    const newP = row.balance_p + n * 100;
    db.exec('SAVEPOINT sp_dep');
    try {
      db.prepare('UPDATE virtual_wallet SET balance = ?, updated_at = ? WHERE id = 1').run(after, nowIso());
      db.prepare(`INSERT INTO virtual_transactions (tx_id, tx_type, item_id, item_name, category, quantity, unit_price, total_cost, balance_after, simulated, status, reason, created_at)
        VALUES (?, 'savings_deposit', NULL, '存入储蓄', 'savings', 1, ?, ?, ?, 1, 'completed', 'savings_deposit', ?)`).run(`sdep-${Number(now())}-${Math.floor(Math.random() * 1e6)}`, n, n, after, nowIso());
      db.prepare('UPDATE savings_account SET balance_p = ? WHERE id = 1').run(newP);
      db.prepare('INSERT INTO savings_ledger (kind, amount_p, balance_p, note, created_at) VALUES (?, ?, ?, ?, ?)').run('deposit', n * 100, newP, '', nowIso());
      db.exec('RELEASE SAVEPOINT sp_dep');
    } catch (error) { db.exec('ROLLBACK TO SAVEPOINT sp_dep; RELEASE SAVEPOINT sp_dep;'); throw error; }
    return { ok: true, text: `存进储蓄 ${GBP(n)}，储蓄余额 ${GBP2(newP)}，活期钱包 ${GBP(after)}。从明天起计息。` };
  }

  function withdraw({ amount } = {}) {
    settle(); accrueSavings();
    const n = Math.floor(Number(amount));
    if (!Number.isFinite(n) || n < 1) return { ok: false, code: 'INVALID_AMOUNT', text: '取多少？至少 £1，整数英镑。' };
    const row = savingsRow();
    if (n * 100 > row.balance_p) return { ok: false, code: 'INSUFFICIENT_SAVINGS', text: `储蓄里只有 ${GBP2(row.balance_p)}，取不了 ${GBP(n)}。` };
    const { month } = today();
    const alreadyLost = getMeta(`sav_wd_${month}`) === '1';
    const newP = row.balance_p - n * 100;
    db.exec('SAVEPOINT sp_wd');
    try {
      db.prepare('UPDATE savings_account SET balance_p = ? WHERE id = 1').run(newP);
      db.prepare('INSERT INTO savings_ledger (kind, amount_p, balance_p, note, created_at) VALUES (?, ?, ?, ?, ?)').run('withdraw', n * 100, newP, '', nowIso());
      setMeta(`sav_wd_${month}`, '1');
      const g = eco.grantAllowance({ amount: n, reason: 'savings_withdraw', txId: `swd-${Number(now())}-${Math.floor(Math.random() * 1e6)}` });
      if (!g.ok) throw new Error('入账失败');
      db.exec('RELEASE SAVEPOINT sp_wd');
    } catch (error) { db.exec('ROLLBACK TO SAVEPOINT sp_wd; RELEASE SAVEPOINT sp_wd;'); throw error; }
    return { ok: true, text: `从储蓄取出 ${GBP(n)}，储蓄余额 ${GBP2(newP)}，活期钱包 ${GBP(balance())}。${alreadyLost ? '本月之前就取过款了，本月仍按标准利率。' : '注意：这个月取了款，本月整月利息按标准利率算，不再有奖励利率；下个月恢复。'}` };
  }

  // ───────────────────────── 衣橱（自拍穿搭目录，只读） ─────────────────────────
  const WARDROBE_PATH = wardrobePath || lifeAsset('wardrobe.json');
  const CAT_ZH = { casual: '休闲', formal: '正规', cozy_home: '居家', gown: '礼服', uniform: '校服', sporty: '运动', seasonal: '应季', themed: '主题' };
  const CAT_ALIAS = { 休闲: 'casual', 正规: 'formal', 居家: 'cozy_home', 礼服: 'gown', 校服: 'uniform', 运动: 'sporty', 应季: 'seasonal', 主题: 'themed' };
  const SEASON_ALIAS = { 春: 'spring', 夏: 'summer', 秋: 'autumn', 冬: 'winter' };
  function wardrobe({ category = null, season = null } = {}) {
    let items;
    try { const w = JSON.parse(fs.readFileSync(WARDROBE_PATH, 'utf8')); items = w.items || w.outfits || []; } catch { return { ok: false, code: 'NO_WARDROBE', text: '衣橱目录读不到。' }; }
    const cat = category ? (CAT_ALIAS[category] || String(category)) : null;
    const sea = season ? (SEASON_ALIAS[season] || String(season)) : null;
    const fit = (i) => (!cat || i.category === cat) && (!sea || String(i.season || '').split('_').includes(sea) || i.season === 'all');
    const list = items.filter(fit);
    if (!list.length) return { ok: false, code: 'EMPTY', text: '没有符合条件的穿搭。类别可选：休闲/正规/居家/礼服/校服/运动/应季/主题；季节：春/夏/秋/冬。' };
    const groups = {};
    for (const i of list) (groups[CAT_ZH[i.category] || i.category] ||= []).push(`${i.id} ${i.name_zh}`);
    const lines = [`【衣橱】共 ${list.length} 套${cat || sea ? '（已按条件筛选）' : '；可用 category（休闲/正规/居家/礼服…）和 season（春/夏/秋/冬）筛选'}。拍照时把编号填进 qq_take_selfie 的 outfitId。`];
    for (const [g, arr] of Object.entries(groups)) lines.push(`${g}：${arr.join('；')}`);
    return { ok: true, text: lines.join('\n').slice(0, 6000) };
  }

  const ops = { view, shop, wallet, buy, place, move, remove, grant, savings, deposit, withdraw, wardrobe };
  function run(op, args = {}) {
    const fn = ops[op];
    if (!fn) return { ok: false, code: 'UNKNOWN_ACTION', text: `不认识的操作：${op}` };
    try { return fn(args || {}); } catch (error) {
      return { ok: false, code: 'HOME_ERROR', text: `出错了：${String(error?.message ?? error).slice(0, 160)}` };
    }
  }
  return { run, refreshRatesIfStale, getRates, close: () => db.close(), _db: db };
}
