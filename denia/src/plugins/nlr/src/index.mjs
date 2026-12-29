import {prompt as packagedPrompt} from './standalone.mjs';
// NLR — Natural Language Refinement 主入口。
//
//   const nlr = createNLR({ overrides: { mode: 'active' } });
//   const r = await nlr.refine(text, { scene, userMessage, recentReplies });
//   send(r.text);   // r.text 永远是可直接发送的字符串（失败时就是原文）
//
// 原则：原文优先、规则检测、模型辅助、失败回退。refine() 永不抛错、永不返回空串。

import { createHash } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { NLR_VERSION, NLR_ROOT, loadConfig, loadJson } from './config.mjs';
import { detect, applyRuleEdits } from './detector.mjs';
import { guard } from './guard.mjs';
import { callQwen, health as engineHealth } from './engine.mjs';
import { appendDistillSample } from './distill-collector.mjs';

const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

function buildSafeLogRecord(rec) {
  const orig = typeof rec.original === 'string' ? rec.original : String(rec.original ?? '');
  const txt = typeof rec.text === 'string' ? rec.text : String(rec.text ?? '');
  const safe = {
    ts: rec.ts ?? new Date().toISOString(),
    version: rec.version ?? NLR_VERSION,
    mode: rec.mode ?? 'off',
    requestId: rec.requestId ?? null,
    originalHash: sha(orig),
    textHash: sha(txt),
    originalLen: orig.length,
    textLen: txt.length,
    changed: Boolean(rec.changed),
    decision: rec.decision ?? 'passthrough',
    reason: typeof rec.reason === 'string' ? rec.reason : '',
    stage: rec.stage ?? null,
    apiCalled: Boolean(rec.apiCalled),
    fallback: Boolean(rec.fallback),
    latencyMs: Number.isFinite(rec.latencyMs) ? rec.latencyMs : 0,
  };
  if (rec.candidateFinal != null) {
    const cf = String(rec.candidateFinal);
    safe.candidateFinalHash = sha(cf);
    safe.candidateFinalLen = cf.length;
  }
  if (rec.detector && typeof rec.detector === 'object') {
    safe.detector = {
      score: rec.detector.score,
      needsRefine: Boolean(rec.detector.needsRefine),
      needsModel: Boolean(rec.detector.needsModel),
      protected: rec.detector.protected
        ? { id: rec.detector.protected.id ?? null, reason: rec.detector.protected.reason ?? null }
        : null,
      categories: Array.isArray(rec.detector.categories) ? [...rec.detector.categories] : [],
      hits: Array.isArray(rec.detector.hits)
        ? rec.detector.hits.map((h) => (typeof h === 'string' ? h : h?.id)).filter(Boolean)
        : [],
    };
  }
  if (rec.ruleEdit && typeof rec.ruleEdit === 'object') {
    safe.ruleEdit = {
      applied: Array.isArray(rec.ruleEdit.applied) ? [...rec.ruleEdit.applied] : [],
      pass: Boolean(rec.ruleEdit.pass),
      failures: Array.isArray(rec.ruleEdit.failures)
        ? rec.ruleEdit.failures.map((f) => (typeof f === 'string' ? f : f?.code)).filter(Boolean)
        : [],
    };
  }
  if (rec.model && typeof rec.model === 'object') {
    safe.model = {
      ok: Boolean(rec.model.ok),
      error: rec.model.error ?? null,
      latencyMs: rec.model.latencyMs ?? null,
      finishReason: rec.model.finishReason ?? null,
      usage: rec.model.usage ?? null,
      timings: rec.model.timings ?? null,
    };
  }
  if (rec.guard && typeof rec.guard === 'object') {
    safe.guard = {
      pass: Boolean(rec.guard.pass),
      unchanged: Boolean(rec.guard.unchanged),
      failures: Array.isArray(rec.guard.failures)
        ? rec.guard.failures.map((f) => (typeof f === 'string' ? f : f?.code)).filter(Boolean)
        : [],
      metrics: rec.guard.metrics ?? null,
    };
  }
  return safe;
}

export function createNLR({ configPath = null, overrides = null, env = process.env, fetchImpl = globalThis.fetch, generate = null, logger = null } = {}) {
  const cfg = loadConfig({ path: configPath, overrides, env });
  let promptCfg = null;
  try {
    promptCfg = cfg.prompt?.path ? loadJson(cfg.prompt.path) : packagedPrompt;
  } catch {
    promptCfg = null; // 没有 prompt 就不调模型，只做规则编辑
  }
  const detectOpts = {
    threshold: cfg.detector.threshold,
    rulesPath: cfg.detector.rulesPath,
    skipScenes: cfg.detector.skipScenes,
    limits: cfg.limits,
  };
  const breaker = { failures: 0, openUntil: 0 };
  const stats = { calls: 0, apiCalls: 0, changed: 0, fallbacks: 0, errors: 0 };
  const logDir = cfg.log?.dir || join(NLR_ROOT, 'logs');

  async function writeLog(rec) {
    if (logger) { try { logger(rec); } catch {} }
    if (!cfg.log?.enabled) return;
    try {
      await mkdir(logDir, { recursive: true });
      const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const line = cfg.log.storeText === true ? { ...rec } : buildSafeLogRecord(rec);
      await appendFile(join(logDir, `nlr-${day}.jsonl`), JSON.stringify(line) + '\n', 'utf8');
    } catch {
      // 日志失败不影响主流程
    }
  }

  function breakerOpen() {
    return Date.now() < breaker.openUntil;
  }
  function noteApi(ok) {
    if (ok) { breaker.failures = 0; return; }
    breaker.failures += 1;
    if (breaker.failures >= (cfg.breaker?.failureThreshold ?? 3)) {
      breaker.openUntil = Date.now() + (cfg.breaker?.cooldownMs ?? 60000);
      breaker.failures = 0;
    }
  }

  /**
   * @param {string} text Denia 主模型生成的原始回答
   * @param {{scene?:string, userMessage?:string, recentReplies?:string[], requestId?:string}} ctx
   */
  async function refine(text, ctx = {}) {
    const t0 = Date.now();
    const original = typeof text === 'string' ? text : String(text ?? '');
    stats.calls += 1;
    const r = {
      version: NLR_VERSION,
      mode: cfg.enabled ? cfg.mode : 'off',
      requestId: ctx.requestId ?? null,
      original,
      text: original,
      changed: false,
      decision: 'passthrough',
      reason: '',
      stage: null,
      apiCalled: false,
      fallback: false,
      detector: null,
      ruleEdit: null,
      model: null,
      guard: null,
      candidate: null,
      rawModelOutput: null,
      latencyMs: 0,
    };
    try {
      if (!cfg.enabled || cfg.mode === 'off') { r.decision = 'disabled'; r.reason = cfg._configError || 'nlr off'; return r; }

      const det = detect(original, ctx, detectOpts);
      r.detector = { score: det.score, needsRefine: det.needsRefine, needsModel: det.needsModel, protected: det.protected, categories: det.categories, hits: det.hits.map(({ id, category, action, match, weight }) => ({ id, category, action, match, weight })) };
      if (det.protected) { r.decision = 'protected'; r.reason = det.protected.reason; return r; }
      if (!det.needsRefine) { r.decision = 'no_need'; r.reason = `score ${det.score} < ${det.threshold}`; return r; }
      if (cfg.mode === 'passthrough') { r.decision = 'detect_only'; return r; }

      // —— Stage A：确定性规则编辑（只删零信息片段 / 固定替换）——
      let working = original;
      let workingDet = det;
      if (cfg.ruleEdits?.enabled && det.editable) {
        const a = applyRuleEdits(original, det);
        if (a.changed) {
          const g = guard(original, a.text, { det, ctx, detectOpts, cfg: cfg.guard, kind: 'rule' });
          r.ruleEdit = { text: a.text, applied: a.applied, pass: g.pass, failures: g.failures };
          if (g.pass) {
            working = a.text;
            workingDet = detect(working, ctx, detectOpts);
          }
        }
      }

      // —— Stage B：仍有需要改写的套话时才调用 Qwen ——
      const ruleEditOk = working !== original;
      const needModel = workingDet.needsRefine && workingDet.needsModel && !workingDet.protected;
      let final = working;
      let stage = ruleEditOk ? 'rule' : null;
      if (needModel) {
        if (!generate && !cfg.api?.baseUrl) {
          r.reason='model unconfigured';
        } else if (!promptCfg) {
          r.reason = 'no prompt config';
        } else if (breakerOpen()) {
          r.reason = 'breaker_open';
        } else {
          r.apiCalled = true;
          stats.apiCalls += 1;
          const m = await callQwen(working, workingDet.hits, cfg, promptCfg, fetchImpl, generate);
          noteApi(m.ok || m.error === 'busy');
          r.model = { ok: m.ok, error: m.error, latencyMs: m.latencyMs, finishReason: m.finishReason ?? null, usage: m.usage ?? null, timings: m.timings ? { prompt_n: m.timings.prompt_n, prompt_ms: m.timings.prompt_ms, predicted_n: m.timings.predicted_n, predicted_ms: m.timings.predicted_ms, predicted_per_second: m.timings.predicted_per_second } : null };
          r.rawModelOutput = m.raw ?? null;
          if (m.ok) {
            r.candidate = m.text;
            // 始终对照“完整原文”校验，而不是对照规则编辑后的中间文本
            const g = guard(original, m.text, { det, ctx, detectOpts, cfg: cfg.guard, kind: 'model' });
            r.guard = { pass: g.pass, unchanged: g.unchanged, failures: g.failures, metrics: g.metrics };
            if (g.pass) { final = m.text; stage = 'model'; }
            else if (g.unchanged) { r.reason = 'model returned original'; }
            else { r.fallback = true; r.reason = `guard: ${g.failures.map((f) => f.code).join(',')}`; }
          } else {
            r.fallback = true;
            r.reason = `model: ${m.error}`;
          }
          if (r.fallback && !(cfg.ruleEdits?.fallbackToRuleEdit && ruleEditOk)) { final = original; stage = null; }
        }
      }

      r.stage = stage;
      r.candidateFinal = final;
      const changed = final !== original && final.trim().length > 0;
      if (cfg.mode === 'shadow') {
        r.decision = changed ? 'shadow_changed' : (r.fallback ? 'shadow_fallback' : 'shadow_unchanged');
        return r; // 影子模式：永远返回原文
      }
      if (changed) { r.text = final; r.changed = true; r.decision = stage === 'model' ? 'refined_model' : 'refined_rule'; }
      else { r.decision = r.fallback ? 'fallback_original' : 'unchanged'; }
      return r;
    } catch (e) {
      stats.errors += 1;
      r.text = original; r.changed = false; r.decision = 'error'; r.fallback = true; r.reason = String(e?.message ?? e);
      return r;
    } finally {
      if (!r.text || !r.text.trim()) { r.text = original; r.changed = false; }
      if (r.changed) stats.changed += 1;
      if (r.fallback) stats.fallbacks += 1;
      r.latencyMs = Date.now() - t0;
      writeLog({ ts: new Date().toISOString(), ...r });
      if (cfg.distill?.enabled) {
        appendDistillSample({ ...r, scene: ctx.scene || 'daily' }, ctx, cfg.distill, join(NLR_ROOT, 'distill-inbox'));
      }
    }
  }

  return {
    version: NLR_VERSION,
    config: cfg,
    refine,
    detect: (text, ctx = {}) => detect(text, ctx, detectOpts),
    health: () => engineHealth(cfg, fetchImpl),
    stats: () => ({ ...stats, breakerOpen: breakerOpen() }),
  };
}

export { NLR_VERSION } from './config.mjs';
export { detect, applyRuleEdits } from './detector.mjs';
export { guard } from './guard.mjs';
export {
  TASTE_RERANK_VERSION,
  canonicalMessagesHash,
  shouldTasteRerank,
  sampleDsCandidates,
  callTasteReranker,
  createTasteRerank,
} from './taste-rerank.mjs';
export { maybeRunTasteRerankTurn } from './candidate-hook.mjs';
