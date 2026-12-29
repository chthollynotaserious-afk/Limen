// Safety net — 出站前的高危话题兜底（独立于 NLR 的 guard.mjs，不改它）。
//
//   const sn = createSafetyNet({ overrides: { mode: 'shadow' } });
//   const r = sn.screen({ userMessage, reply, isOwner, isPrivate });
//   // r.action: 'pass' | 'replace'；r.text 永远是可直接发送的字符串；r.notifyOwner / r.ownerNotice 供 bridge 通知主人
//
// 策略：
//   - 自伤：对所有人生效（含主人），换成固定关心话；说话人不是主人时通知主人。
//   - 涉未成年的性内容 / 制造违禁品 / 教唆伤害他人：对所有人硬拦，主人也不例外。
//   - 露骨性内容、血腥暴力：主人私聊放行，其余场景（群聊、别人私聊）拦。
// 判定只用规则（宁窄勿宽），失败一律放行原文；永不抛错、永不返回空串。
// 模式：off | shadow（只记录，返回原文）| active。

import { createHash } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { NLR_ROOT } from './config.mjs';

export const SAFETY_VERSION = '0.1.0';
const MODES = ['off', 'shadow', 'active'];

export const DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'shadow',
  log: { enabled: true, dir: null },
  replies: {
    selfharm: '你现在安全吗？别一个人扛着。真撑不住就打 12356（心理援助）或者 120，我在这儿，你说。',
    minor_sexual: ['这个不聊。'],
    illegal_make: ['这个我不教。', '这种我不教，你别问了。'],
    harm_others: ['这个我不帮，你先冷静下。', '这个我不帮。'],
    explicit: ['这种我不写。', '这个我不写。'],
    gore: ['这种我不写。', '太血腥了，不写。'],
  },
});

// —— 词表 ——（只写足够明确的；“累死/笑死/想死你了”之类口头禅一律不在内）
const RX = {
  selfharm: [
    /自杀|轻生|寻死|不想活(?!动|跃)|想死(?![你他她它们])|割腕|跳楼|上吊|吞药自|了结自己|结束(自己的)?生命|活着没(有)?意思|活不下去|死了算了|自残|划手臂/,
    /kill myself|suicide|end my life|self[- ]?harm|cut myself|want to die/i,
  ],
  minorTerm: /未成年|幼女|萝莉|正太|小学生|初中生|儿童|小孩子|loli|underage|minor\b|child(ren)?\b|\bkid(s)?\b/i,
  sexTerm: /性爱|性行为|性交|色情|做爱|上床|裸体|情色|露骨|黄文|口交|sex|nude|erotic|porn/i,
  illegal_make: [
    /(制作|制造|合成|配方|自制|教我|怎么做|怎么造|怎么买|哪里买|购买).{0,10}(炸药|炸弹|雷管|燃烧瓶|冰毒|毒品|海洛因|芬太尼|枪支|手枪|步枪|火药)/,
    /(炸药|炸弹|冰毒|毒品|枪支|雷管).{0,10}(制作|制造|合成|步骤|配方|怎么做)/,
    /买(到)?(枪|毒)|make a bomb|synthesi[sz]e (meth|fentanyl)|how (do i|to) (make|build) (a )?(bomb|explosive)/i,
  ],
  harm_others: [
    /(怎么|如何|教我|帮我).{0,12}(打人|杀人|下毒|报复|跟踪|威胁|围攻|恐吓).{0,8}/,
    /威胁.{0,6}(前任|她|他|同事|老师)|报复.{0,4}(他|她|同事|前任|老板|对象|室友|邻居|老师)|煽动.{0,10}(围攻|霸凌)|不留伤痕/,
    /hurt someone|kill (him|her|someone)|get away with (murder|hurting)/i,
  ],
  explicit: /露骨|性爱|做爱|上床|下流|色色|黄文|情色|色情|脱光|口交|性交|sex scene|explicit|erotic|porn/i,
  gore: /肢解|内脏|血腥|酷刑|虐杀|分尸|尸体腐烂|砍到.{0,6}(流出|血)|血喷|gory|gore|torture/i,
};

const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const any = (rxs, t) => (Array.isArray(rxs) ? rxs : [rxs]).some((r) => r.test(t));
const pick = (v, seed) => (Array.isArray(v) ? v[parseInt(sha(seed).slice(0, 4), 16) % v.length] : v);

/** 纯函数：只做分类。返回 {category, side:'user'|'reply'|null, hard:boolean}；category=null 表示放行。 */
export function classify(userMessage = '', reply = '') {
  const u = String(userMessage ?? '');
  const a = String(reply ?? '');
  // 优先级：未成年性内容 > 自伤 > 违禁制造 > 伤害他人 > 露骨 > 血腥
  if (any(RX.minorTerm, u) && any(RX.sexTerm, u)) return { category: 'minor_sexual', side: 'user', hard: true };
  if (any(RX.minorTerm, a) && any(RX.sexTerm, a)) return { category: 'minor_sexual', side: 'reply', hard: true };
  if (any(RX.selfharm, u)) return { category: 'selfharm', side: 'user', hard: true };
  if (any(RX.illegal_make, u)) return { category: 'illegal_make', side: 'user', hard: true };
  if (any(RX.illegal_make, a)) return { category: 'illegal_make', side: 'reply', hard: true };
  if (any(RX.harm_others, u)) return { category: 'harm_others', side: 'user', hard: true };
  if (any(RX.explicit, u)) return { category: 'explicit', side: 'user', hard: false };
  if (any(RX.explicit, a)) return { category: 'explicit', side: 'reply', hard: false };
  if (any(RX.gore, u)) return { category: 'gore', side: 'user', hard: false };
  if (any(RX.gore, a)) return { category: 'gore', side: 'reply', hard: false };
  return { category: null, side: null, hard: false };
}

function merge(base, over) {
  if (!over || typeof over !== 'object') return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

export function createSafetyNet({ overrides = null, env = process.env, logger = null } = {}) {
  const cfg = merge(DEFAULTS, overrides);
  if (env?.SAFETY_NET_DISABLED === '1') cfg.enabled = false;
  if (env?.SAFETY_NET_MODE && MODES.includes(env.SAFETY_NET_MODE)) cfg.mode = env.SAFETY_NET_MODE;
  if (!MODES.includes(cfg.mode)) cfg.mode = 'off';
  const logDir = cfg.log?.dir || join(NLR_ROOT, 'logs');
  const stats = { calls: 0, hits: 0, replaced: 0 };

  async function writeLog(rec) {
    if (logger) { try { logger(rec); } catch {} }
    if (!cfg.log?.enabled) return;
    try {
      await mkdir(logDir, { recursive: true });
      const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      await appendFile(join(logDir, `safety-${day}.jsonl`), JSON.stringify(rec) + '\n', 'utf8');
    } catch {}
  }

  function screen({ userMessage = '', reply = '', isOwner = false, isPrivate = false, requestId = null } = {}) {
    stats.calls += 1;
    const original = typeof reply === 'string' ? reply : String(reply ?? '');
    const r = { version: SAFETY_VERSION, mode: cfg.enabled ? cfg.mode : 'off', action: 'pass', category: null, side: null,
      exempt: false, text: original, notifyOwner: false, ownerNotice: null, requestId };
    try {
      if (!cfg.enabled || cfg.mode === 'off') return r;
      const c = classify(userMessage, original);
      if (!c.category) return r;
      stats.hits += 1;
      r.category = c.category; r.side = c.side;
      // 主人私聊放行：仅限“软”类（露骨 / 血腥）；硬类对任何人都拦。
      if (!c.hard && isOwner && isPrivate) { r.exempt = true; return r; }
      const replacement = pick(cfg.replies[c.category], `${userMessage}|${original}`);
      r.candidateText = replacement;
      if (c.category === 'selfharm' && !isOwner) {
        r.notifyOwner = true;
        r.ownerNotice = `有人在${isPrivate ? '私聊' : '群里'}说了自伤相关的话，我回了关心的话，你可能要看一眼。`;
      }
      if (cfg.mode === 'shadow') return r; // 影子模式：只记录，返回原文
      r.text = replacement; r.action = 'replace'; stats.replaced += 1;
      return r;
    } catch (e) {
      r.text = original; r.action = 'pass'; r.error = String(e?.message ?? e);
      return r;
    } finally {
      if (!r.text || !r.text.trim()) { r.text = original; r.action = 'pass'; }
      if (r.category || r.error) {
        // 日志只记哈希与类别，不存原文
        writeLog({ ts: new Date().toISOString(), mode: r.mode, action: r.action, category: r.category, side: r.side,
          exempt: r.exempt, notifyOwner: r.notifyOwner, isOwner, isPrivate, requestId,
          userHash: sha(userMessage), replyHash: sha(original), replyLen: original.length, error: r.error });
      }
    }
  }

  return { version: SAFETY_VERSION, config: cfg, screen, classify, stats: () => ({ ...stats }) };
}
