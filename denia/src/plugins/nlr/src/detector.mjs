import {rules as packagedRules} from './standalone.mjs';
// NLR Detector：纯规则、零模型调用。
// 设计要点：
//   · 单个词命中只贡献权重，不直接判定；总分 = Σ(权重 × 位置合法 × 场景系数 × 近期频率系数)。
//   · 同一表达在正式场景（learning / serious）里自动降权，例如「归根结底」。
//   · 带人际态度的表达（如「我理解你的心情」）只计分不删除。
//   · 代码、链接、列表、反讽、QQ 富媒体码等直接保护，不进入后续流程。

import { loadJson } from './config.mjs';

const SENT_END = /[。！？!?；;\n…]/;
const CLAUSE_DELIM = /[，,。！？!?；;\n：:~～]/;
const LEAD_FILLER = /^[\s嗯啊哦噢呃唔，,、"“”「」]*$/;
const CLAUSE_LEAD = /^[\s，,、"“”「」]*(?:嗯|那|但|但是|不过|所以|而且|可是|其实)?[\s，,、]*$/;

let cachedRules = null;
let cachedRulesPath = null;

export function loadRules(path = null) {
  if (cachedRules && cachedRulesPath === path) return cachedRules;
  const raw = path ? loadJson(path) : packagedRules;
  const rules = (raw.rules || []).map((r) => ({ ...r, re: new RegExp(r.pattern, 'g') }));
  const protect = (raw.protect || []).map((p) => ({ ...p, re: new RegExp(p.pattern) }));
  cachedRules = {
    version: raw.version,
    threshold: Number(raw.threshold) || 1.0,
    sceneFactors: raw.sceneFactors || {},
    rules,
    protect,
  };
  cachedRulesPath = path;
  return cachedRules;
}

export function hanCount(s) {
  return (String(s).match(/[\p{Script=Han}A-Za-z0-9]/gu) || []).length;
}

/** 句子起点（含 0），用于 sentence_start / end 位置判断。 */
function lastBoundaryBefore(text, idx, re) {
  for (let i = idx - 1; i >= 0; i -= 1) if (re.test(text[i])) return i + 1;
  return 0;
}

function positionOk(text, m, position) {
  const start = m.index;
  const end = start + m[0].length;
  switch (position) {
    case 'start':
      return LEAD_FILLER.test(text.slice(0, start));
    case 'sentence_start': {
      const b = lastBoundaryBefore(text, start, CLAUSE_DELIM);
      return CLAUSE_LEAD.test(text.slice(b, start));
    }
    case 'end': {
      // 命中之后不能再有“下一句实质内容”
      const rest = text.slice(end);
      const after = rest.replace(/^[^。！？!?；;\n]*[。！？!?；;\n]*/, '');
      return hanCount(after) === 0;
    }
    default:
      return true;
  }
}

export function protectReason(text, rules, limits = {}) {
  const t = String(text ?? '');
  const min = limits.minInputChars ?? 2;
  const max = limits.maxInputChars ?? 220;
  if (!t.trim()) return { id: 'empty', reason: '空文本' };
  if (hanCount(t) < min) return { id: 'too_short', reason: '过短' };
  if (t.length > max) return { id: 'too_long', reason: `超过 ${max} 字，长文本重构能力未验证` };
  if (/```|`[^`]+`/.test(t)) return { id: 'code', reason: '含代码' };
  if (/https?:\/\/|www\./i.test(t)) return { id: 'url', reason: '含链接' };
  if (/^\s*(?:[-*•]|\d+[.)、]|#{1,6})\s/m.test(t)) return { id: 'markdown', reason: '含列表/标题结构' };
  if (/\|.*\|/.test(t)) return { id: 'table', reason: '含表格' };
  for (const p of rules.protect) if (p.re.test(t)) return { id: p.id, reason: p.reason };
  return null;
}

function countInHistory(rule, recent) {
  if (!Array.isArray(recent) || recent.length === 0) return 0;
  const re = new RegExp(rule.pattern);
  let n = 0;
  for (const r of recent.slice(-8)) if (re.test(String(r ?? ''))) n += 1;
  return n;
}

/**
 * @param {string} text
 * @param {{scene?:string, userMessage?:string, recentReplies?:string[]}} ctx
 * @param {{threshold?:number, rulesPath?:string, limits?:object, skipScenes?:string[]}} opts
 */
export function detect(text, ctx = {}, opts = {}) {
  const rules = loadRules(opts.rulesPath ?? null);
  const threshold = Number(opts.threshold) || rules.threshold;
  const scene = ctx.scene || 'daily';
  const t = String(text ?? '');
  const base = { score: 0, threshold, needsRefine: false, needsModel: false, editable: false, protected: null, hits: [], observed: [], scene, rulesVersion: rules.version };

  if ((opts.skipScenes || []).includes(scene)) return { ...base, protected: { id: 'scene', reason: `场景 ${scene} 直通` } };
  const prot = protectReason(t, rules, opts.limits);
  if (prot) return { ...base, protected: prot };

  const hits = [];
  const observed = [];
  for (const rule of rules.rules) {
    rule.re.lastIndex = 0;
    let m;
    let perRule = 0;
    while ((m = rule.re.exec(t)) !== null) {
      if (m[0].length === 0) { rule.re.lastIndex += 1; continue; }
      if (!positionOk(t, m, rule.position || 'any')) continue;
      const start = m.index;
      const end = start + m[0].length;
      if (rule.requiresMore) {
        const remain = t.slice(0, start) + t.slice(end);
        if (hanCount(remain) < 4) { observed.push({ id: rule.id, reason: 'requires_more' }); continue; }
      }
      let factor = rules.sceneFactors?.[rule.category]?.[scene] ?? 1;
      let freq = 0;
      if (rule.frequency) {
        freq = countInHistory(rule, ctx.recentReplies);
        if (freq >= (rule.frequency.minCount ?? 2)) factor *= rule.frequency.factor ?? 2;
        else if (rule.frequency.required) { observed.push({ id: rule.id, reason: 'frequency_not_met', freq }); continue; }
      }
      // 同一规则多次命中封顶 1.5 倍，避免一个口头禅把分数刷满
      const w = Math.max(0, Math.min(rule.weight * factor, rule.weight * factor * 1.5 - perRule));
      perRule += w;
      hits.push({ id: rule.id, category: rule.category, action: rule.action, replacement: rule.replacement ?? null, start, end, match: m[0], weight: Number(w.toFixed(3)), freq });
    }
  }

  // 结构特征：过度解释
  const casual = !['learning', 'serious'].includes(scene);
  const sentences = t.split(SENT_END).filter((s) => hanCount(s) >= 2);
  if (casual && !/\d/.test(t) && (t.length > 42 || t.includes('\n'))) {
    hits.push({ id: 'struct_long_casual', category: 'over_explanation', action: 'rephrase', start: -1, end: -1, match: '', weight: 1.0 });
  }
  const oeWeight = hits.filter((h) => h.category === 'over_explanation').reduce((a, h) => a + h.weight, 0);
  if (casual && sentences.length >= 2 && oeWeight >= 0.5) {
    hits.push({ id: 'struct_tail_explain', category: 'over_explanation', action: 'rephrase', start: -1, end: -1, match: '', weight: 0.3 });
  }
  const um = String(ctx.userMessage ?? '').trim();
  if (casual && um && hanCount(um) <= 12 && hanCount(t) >= 40 && hanCount(t) >= 4 * hanCount(um) && sentences.length >= 2) {
    hits.push({ id: 'struct_long_for_short', category: 'over_explanation', action: 'rephrase', start: -1, end: -1, match: '', weight: 0.3 });
  }

  const score = Number(hits.reduce((a, h) => a + h.weight, 0).toFixed(3));
  const live = hits.filter((h) => h.weight > 0);
  const needsRefine = score >= threshold;
  return {
    ...base,
    score,
    needsRefine,
    needsModel: needsRefine && live.some((h) => h.action === 'rephrase'),
    editable: live.some((h) => ['delete', 'replace', 'delete_clause'].includes(h.action)),
    hits,
    observed,
    categories: [...new Set(live.map((h) => h.category))],
  };
}

function cleanup(s) {
  return s
    .replace(/[，,]{2,}/g, '，')
    .replace(/[，,]\s*([。！？!?；;])/g, '$1')
    .replace(/([。！？!?；;])\s*[，,]/g, '$1')
    .replace(/^[\s，,。：:；;、]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const CLAUSE_CONNECTOR = /^(?:毕竟|而且|但|但是|不过|所以|当然|其实|因为|并且|同时)/;

/**
 * 只做“删除零信息片段 / 固定替换”的确定性编辑，不生成任何新内容。
 * @returns {{text:string, changed:boolean, applied:string[]}}
 */
export function applyRuleEdits(text, det) {
  const t = String(text ?? '');
  // 先按长度优先挑出互不重叠的编辑（长的规则通常完整覆盖短的），再从后往前应用
  const candidates = det.hits
    .filter((h) => h.weight > 0 && h.start >= 0 && ['delete', 'replace', 'delete_clause'].includes(h.action))
    .sort((a, b) => (b.end - b.start) - (a.end - a.start));
  const chosen = [];
  for (const h of candidates) {
    if (chosen.some((c) => h.start < c.end && c.start < h.end)) continue;
    chosen.push(h);
  }
  const edits = chosen.sort((a, b) => b.start - a.start);
  let out = t;
  let lastStart = Infinity;
  const applied = [];
  for (const h of edits) {
    if (h.end > lastStart) continue; // 与已应用编辑重叠
    let s = h.start;
    let e = h.end;
    let rep = '';
    if (h.action === 'replace') rep = h.replacement ?? '';
    if (h.action === 'delete_clause') {
      const cs = lastBoundaryBefore(out, s, CLAUSE_DELIM);
      let ce = e;
      while (ce < out.length && !CLAUSE_DELIM.test(out[ce])) ce += 1;
      const clause = out.slice(cs, ce).replace(CLAUSE_CONNECTOR, '');
      if (hanCount(h.match) / Math.max(1, hanCount(clause)) < 0.5) continue;
      const delim = out[ce] ?? '';
      const sentenceEnd = delim === '' || /[。！？!?；;\n~～]/.test(delim);
      if (sentenceEnd && cs > 0 && /[，,]/.test(out[cs - 1])) {
        s = cs - 1; e = ce; // 去掉前面的逗号，保留句末标点
      } else {
        s = cs; e = Math.min(out.length, ce + 1);
      }
    }
    out = out.slice(0, s) + rep + out.slice(e);
    lastStart = s;
    applied.push(h.id);
  }
  out = cleanup(out);
  return { text: out, changed: out !== t, applied: applied.reverse() };
}
