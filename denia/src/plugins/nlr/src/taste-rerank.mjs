// DS 2 路差异化采样 + 可选模型 零改字对比重排引擎。
// 设计原则：
//   * Prefix Cache 保护：所有候选共享逐字节 SHA-256 完全一致的 messages 前缀，仅靠采样参数差异化。
//   * 硬性零改字：客户端双重校验 selected_text === matchedCandidate.text，任何异常/篡改/低 margin 一律 fail-open 回退 c0。
//   * 隐私与密钥安全：默认 storeText=false 仅记录哈希/长度/分数/决策；Bearer key 从环境变量读取，绝不打印或落盘。

import { createHash } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { NLR_ROOT, TASTE_RERANK_MODES, loadConfig } from './config.mjs';
import {loopback} from '../../../model.mjs';

export const TASTE_RERANK_VERSION = '0.1.0';

// 与 运行时 SILENT_MARKER_RE 保持一致，避免重排静默标记。
const SILENT_MARKER_RE = /^\s*(?:\[SILENT\]|\.{3,}|…{2,}|。{3,})\s*(?:[（(]([\s\S]{0,200})[）)])?\s*$/i;
const CODE_RE = /```|`[^`]+`/;
const URL_RE = /https?:\/\/|www\./i;
const SIMPLE_EDGE_PUNCT_RE = /^[\s。！!，,、.~～？?；;…:："'“”「」『』（）()]+|[\s。！!，,、.~～？?；;…:："'“”「」『』（）()]+$/g;

const DEFAULT_SIMPLE_REPLIES = Object.freeze([
  '好', '嗯', '收到', '行', 'ok', 'okay', '好的', '谢谢',
  '哦', '噢', '嗯嗯', '好吧', '行吧', '谢谢你', '多谢', 'thx', 'thanks',
]);

const DEFAULT_SLOTS = Object.freeze({
  c0: Object.freeze({ id: 'c0', label: 'ds_direct', enabled: true, temperature: 0.60, top_p: 0.90, presence_penalty: 0.0 }),
  c1: Object.freeze({ id: 'c1', label: 'ds_alt_1', enabled: true, temperature: 0.85, top_p: 0.92, presence_penalty: 0.25 }),
  c2: Object.freeze({ id: 'c2', label: 'ds_alt_2', enabled: false, temperature: 0.82, top_p: 0.92, presence_penalty: 0.20 }),
});

function sha256Hex(input) {
  return createHash('sha256').update(Buffer.from(String(input), 'utf8')).digest('hex');
}

function shortHash(input) {
  return sha256Hex(input).slice(0, 16);
}

function canonicalizeValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    out[key] = canonicalizeValue(value[key]);
  }
  return out;
}

/**
 * 确定性序列化 messages 并计算 SHA-256（用于校验 Prefix Cache 前缀字节完全一致）。
 * @param {Array<{role:string, content:any}>} messages
 * @returns {string} 64 位小写十六进制 SHA-256
 */
export function canonicalMessagesHash(messages) {
  if (!Array.isArray(messages)) {
    throw new TypeError('messages must be an array');
  }
  const canonicalJson = JSON.stringify(canonicalizeValue(messages));
  return sha256Hex(canonicalJson);
}

function normalizeTasteConfig(cfg = {}) {
  if (cfg && typeof cfg === 'object' && cfg.tasteRerank && typeof cfg.tasteRerank === 'object') {
    return cfg.tasteRerank;
  }
  return cfg || {};
}

function normalizeSimpleToken(s) {
  return String(s ?? '').trim().toLowerCase().replace(SIMPLE_EDGE_PUNCT_RE, '');
}

/**
 * 纯规则守门员：判断 c0 回复是否值得进入差异化采样与 可选模型 重排。
 * @param {string} c0Text
 * @param {{scene?:string}} ctx
 * @param {object} cfg
 * @returns {{eligible:boolean, reason:string}}
 */
export function shouldTasteRerank(c0Text, ctx = {}, cfg = {}) {
  const trCfg = normalizeTasteConfig(cfg);
  const gate = trCfg.gate ?? cfg ?? {};
  if (typeof c0Text !== 'string' || !c0Text.trim()) {
    return { eligible: false, reason: 'empty' };
  }
  const trimmed = c0Text.trim();
  if (SILENT_MARKER_RE.test(trimmed)) {
    return { eligible: false, reason: 'silent_marker' };
  }
  const scene = ctx?.scene || 'daily';
  const skipScenes = Array.isArray(gate.skipScenes) ? gate.skipScenes : ['dev', 'bypass', 'serious'];
  if (skipScenes.includes(scene)) {
    return { eligible: false, reason: `skip_scene:${scene}` };
  }
  if (CODE_RE.test(trimmed)) {
    return { eligible: false, reason: 'contains_code' };
  }
  if (URL_RE.test(trimmed)) {
    return { eligible: false, reason: 'contains_url' };
  }
  const simpleList = Array.isArray(gate.skipSimpleReplies) ? gate.skipSimpleReplies : DEFAULT_SIMPLE_REPLIES;
  const simpleSet = new Set(simpleList.map(normalizeSimpleToken).filter(Boolean));
  const norm = normalizeSimpleToken(trimmed);
  if (!norm) {
    return { eligible: false, reason: 'punctuation_only' };
  }
  if (simpleSet.has(norm)) {
    return { eligible: false, reason: 'simple_reply' };
  }
  const minChars = Number.isFinite(gate.minChars) ? gate.minChars : 4;
  if (trimmed.length < minChars) {
    return { eligible: false, reason: 'too_short' };
  }
  const maxChars = Number.isFinite(gate.maxChars) ? gate.maxChars : 240;
  if (trimmed.length > maxChars) {
    return { eligible: false, reason: 'too_long' };
  }
  return { eligible: true, reason: 'eligible' };
}

function extractDsText(res) {
  if (typeof res === 'string') return { text: res, usage: null };
  if (res && typeof res === 'object') {
    const text = typeof res.text === 'string'
      ? res.text
      : (typeof res.content === 'string' ? res.content : '');
    return { text, usage: res.usage ?? null };
  }
  return { text: '', usage: null };
}

async function runWithTimeout(fn, timeoutMs) {
  const ac = new AbortController();
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      const err = new Error('candidate_timeout');
      err.name = 'AbortError';
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => fn(ac.signal)), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildSlot(sampling, key) {
  const def = DEFAULT_SLOTS[key];
  const raw = sampling?.[key] || {};
  return {
    id: raw.id || def.id,
    label: raw.label || def.label,
    enabled: key === 'c0' ? true : (typeof raw.enabled === 'boolean' ? raw.enabled : def.enabled),
    temperature: Number.isFinite(raw.temperature) ? raw.temperature : def.temperature,
    top_p: Number.isFinite(raw.top_p) ? raw.top_p : def.top_p,
    presence_penalty: Number.isFinite(raw.presence_penalty) ? raw.presence_penalty : def.presence_penalty,
  };
}

/**
 * 执行 DS 差异化候选采样（默认 c0 + c1 两路，c2 默认关闭）。
 * 严格克隆并校验每一路 messages 的 SHA-256 与基线完全一致以保护 Prefix Cache。
 * c0 为必选（若未通过 opts.c0Text 预供且调用失败则向上抛错）；c1/c2 失败/超时/空串/重复均优雅跳过。
 */
export async function sampleDsCandidates(messages, cfg, callDsFn, opts = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new TypeError('messages must be a non-empty array');
  }
  const trCfg = normalizeTasteConfig(cfg);
  const sampling = trCfg.sampling ?? cfg ?? {};
  const altTimeoutMs = Number.isFinite(sampling.altTimeoutMs) && sampling.altTimeoutMs > 0
    ? sampling.altTimeoutMs
    : 4500;
  const baseHash = canonicalMessagesHash(messages);

  const c0Slot = buildSlot(sampling, 'c0');
  const altSlots = ['c1', 'c2'].map((k) => buildSlot(sampling, k)).filter((s) => s.enabled);

  const meta = [];
  const skipped = [];
  let prefixIdentical = true;

  // —— c0（必选，先执行以预热 Prefix Cache）——
  let c0Text = null;
  if (typeof opts.c0Text === 'string' && opts.c0Text.trim().length > 0) {
    c0Text = opts.c0Text;
    meta.push({
      id: c0Slot.id,
      label: c0Slot.label,
      source: 'provided',
      prefixSha256: baseHash,
      temperature: c0Slot.temperature,
      top_p: c0Slot.top_p,
      presence_penalty: c0Slot.presence_penalty,
      latencyMs: 0,
      usage: null,
    });
  } else {
    if (typeof callDsFn !== 'function') {
      throw new TypeError('callDsFn must be a function when c0Text is not provided');
    }
    const c0Messages = structuredClone(messages);
    const c0PreHash = canonicalMessagesHash(c0Messages);
    if (c0PreHash !== baseHash) {
      throw new Error('prefix_hash_mismatch:c0_pre');
    }
    const t0 = Date.now();
    const rawC0 = await callDsFn(c0Messages, {
      id: c0Slot.id,
      label: c0Slot.label,
      temperature: c0Slot.temperature,
      top_p: c0Slot.top_p,
      presence_penalty: c0Slot.presence_penalty,
    });
    const c0PostHash = canonicalMessagesHash(c0Messages);
    if (c0PostHash !== baseHash) {
      throw new Error('prefix_hash_mutated:c0');
    }
    const extracted = extractDsText(rawC0);
    if (!extracted.text || !extracted.text.trim()) {
      throw new Error('c0_empty_output');
    }
    c0Text = extracted.text;
    meta.push({
      id: c0Slot.id,
      label: c0Slot.label,
      source: 'sampled',
      prefixSha256: c0PreHash,
      temperature: c0Slot.temperature,
      top_p: c0Slot.top_p,
      presence_penalty: c0Slot.presence_penalty,
      latencyMs: Date.now() - t0,
      usage: extracted.usage,
    });
  }

  const deduped = [{ id: c0Slot.id, text: c0Text }];
  const seenTextToId = new Map([[c0Text, c0Slot.id]]);

  // —— 并发采样已启用的 alt 候选（默认仅 c1）——
  if (altSlots.length > 0 && typeof callDsFn === 'function') {
    const settled = await Promise.allSettled(
      altSlots.map(async (slot) => {
        const cloned = structuredClone(messages);
        const preHash = canonicalMessagesHash(cloned);
        if (preHash !== baseHash) {
          throw new Error(`prefix_hash_mismatch:${slot.id}`);
        }
        const tSlot = Date.now();
        const raw = await runWithTimeout(
          (signal) => callDsFn(cloned, {
            id: slot.id,
            label: slot.label,
            temperature: slot.temperature,
            top_p: slot.top_p,
            presence_penalty: slot.presence_penalty,
            signal,
          }),
          altTimeoutMs,
        );
        const postHash = canonicalMessagesHash(cloned);
        if (postHash !== baseHash) {
          const mutErr = new Error(`prefix_hash_mutated:${slot.id}`);
          mutErr.code = 'PREFIX_MUTATED';
          throw mutErr;
        }
        const extracted = extractDsText(raw);
        return {
          slot,
          preHash,
          text: extracted.text,
          usage: extracted.usage,
          latencyMs: Date.now() - tSlot,
        };
      }),
    );

    for (let i = 0; i < settled.length; i += 1) {
      const slot = altSlots[i];
      const item = settled[i];
      if (item.status === 'rejected') {
        const err = item.reason;
        if (err?.code === 'PREFIX_MUTATED') prefixIdentical = false;
        const reason = err?.code === 'PREFIX_MUTATED'
          ? 'prefix_mutated'
          : (err?.name === 'AbortError' ? 'timeout' : 'call_failed');
        skipped.push({ id: slot.id, reason });
        continue;
      }
      const { text, preHash, usage, latencyMs } = item.value;
      if (!text || !text.trim()) {
        skipped.push({ id: slot.id, reason: 'empty' });
        continue;
      }
      if (seenTextToId.has(text)) {
        skipped.push({ id: slot.id, reason: `duplicate_of:${seenTextToId.get(text)}` });
        continue;
      }
      seenTextToId.set(text, slot.id);
      deduped.push({ id: slot.id, text });
      meta.push({
        id: slot.id,
        label: slot.label,
        source: 'sampled',
        prefixSha256: preHash,
        temperature: slot.temperature,
        top_p: slot.top_p,
        presence_penalty: slot.presence_penalty,
        latencyMs,
        usage,
      });
    }
  }

  return {
    ok: true,
    prefixSha256: baseHash,
    prefixIdentical,
    candidates: deduped,
    meta,
    skipped,
    hasAlternatives: deduped.length > 1,
  };
}

/**
 * 调用 可选模型 对比重排 Sidecar（POST /v1/taste-rerank），并执行客户端双重校验。
 * 任何网络异常、超时、HTTP 错误、篡改文本或低 margin 一律 fail-open 回退 c0，绝不抛错。
 */
export async function callTasteReranker(messages, candidates, cfg, fetchImpl = globalThis.fetch, opts = {}) {
  const t0 = Date.now();
  const c0 = Array.isArray(candidates) && candidates.length > 0 ? candidates[0] : null;
  const fallbackBase = {
    ok: false,
    fallback: true,
    selectedId: c0?.id ?? 'c0',
    selectedText: typeof c0?.text === 'string' ? c0.text : '',
    flippedFromC0: false,
    decision: 'fallback_c0',
    serverDecision: null,
    serverSelectedId: null,
    marginOverC0: 0,
    eosTrimApplied: false,
    adapter: null,
    adapterSha256: null,
    serverLatencyMs: null,
    scores: null,
  };
  const failOpen = (reason, extra = {}) => ({
    ...fallbackBase,
    latencyMs: Date.now() - t0,
    reason,
    ...extra,
  });

  if (!c0 || typeof c0.id !== 'string' || typeof c0.text !== 'string') {
    return failOpen('invalid_candidates');
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return failOpen('invalid_messages');
  }

  const trCfg = normalizeTasteConfig(cfg);
  const rCfg = trCfg.reranker ?? cfg ?? {};
  const baseUrl = String(rCfg.baseUrl || '').replace(/\/+$/, '');
  const rawPath = String(rCfg.path || '/v1/taste-rerank');
  if (!baseUrl) return failOpen('reranker_unconfigured');
  let url;
  try { url = loopback(baseUrl + (rawPath.startsWith('/') ? rawPath : '/'+rawPath),'http:'); }
  catch { return failOpen('invalid_reranker_url'); }
  const timeoutMs = Number.isFinite(rCfg.timeoutMs) && rCfg.timeoutMs > 0 ? rCfg.timeoutMs : 4500;
  const marginThreshold = Number.isFinite(rCfg.marginThreshold) ? rCfg.marginThreshold : 0.20;
  const eosTrimEnabled = rCfg.eosTrimEnabled === true;

  const headers = { 'content-type': 'application/json' };
  const envObj = opts.env ?? process.env;
  const apiKeyEnv = rCfg.apiKeyEnv || 'DENIA_RERANK_API_KEY';
  const apiKey = apiKeyEnv && envObj?.[apiKeyEnv] ? String(envObj[apiKeyEnv]).trim() : '';
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const payload = {
    messages,
    candidates: candidates.map(({ id, text }) => ({ id, text })),
    alpha: Number.isFinite(rCfg.alpha) ? rCfg.alpha : 1.0,
    length_penalty_lambda: Number.isFinite(rCfg.lengthPenaltyLambda) ? rCfg.lengthPenaltyLambda : 0.03,
    margin_threshold: marginThreshold,
    eos_trim_enabled: eosTrimEnabled,
  };
  if (opts.requestId !== undefined && opts.requestId !== null && String(opts.requestId).length > 0) {
    payload.request_id = String(opts.requestId);
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      redirect:'error',
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    if (!res || !res.ok) {
      const status = res?.status ?? 0;
      return failOpen(`http_${status}`, { status });
    }
    let data;
    try {
      data = await res.json();
    } catch {
      return failOpen('invalid_json');
    }
    if (!data || typeof data !== 'object' || data.ok !== true) {
      return failOpen('server_not_ok');
    }

    const adapter = typeof data.adapter === 'string' ? data.adapter : null;
    const adapterSha256 = typeof data.adapter_sha256 === 'string' ? data.adapter_sha256 : null;
    if (rCfg.verifyAdapterSha256 === true) {
      const expectedSha = rCfg.expectedAdapterSha256;
      if (!adapterSha256 || !expectedSha || adapterSha256 !== expectedSha) {
        return failOpen('adapter_sha256_mismatch', { adapter, adapterSha256 });
      }
    }

    const matched = candidates.find((c) => c.id === data.selected_id);
    if (!matched) {
      return failOpen('unknown_selected_id', {
        adapter,
        adapterSha256,
        serverDecision: typeof data.decision === 'string' ? data.decision : null,
        serverSelectedId: typeof data.selected_id === 'string' ? data.selected_id : null,
      });
    }

    // 客户端硬零改字断言：服务端返回文本必须与提交候选逐字全等。
    if (typeof data.selected_text !== 'string' || data.selected_text !== matched.text) {
      return failOpen('selected_text_mismatch', {
        adapter,
        adapterSha256,
        serverDecision: typeof data.decision === 'string' ? data.decision : null,
        serverSelectedId: matched.id,
      });
    }

    if (!eosTrimEnabled && data.eos_trim_applied === true) {
      return failOpen('unexpected_eos_trim', {
        adapter,
        adapterSha256,
        serverDecision: typeof data.decision === 'string' ? data.decision : null,
        serverSelectedId: matched.id,
      });
    }

    const serverDecision = typeof data.decision === 'string' ? data.decision : null;
    const hasFiniteMargin = typeof data.margin_over_c0 === 'number' && Number.isFinite(data.margin_over_c0);
    const marginOverC0 = hasFiniteMargin ? data.margin_over_c0 : 0;
    const scores = Array.isArray(data.scores) ? data.scores : null;
    const serverLatencyMs = typeof data.latency_ms === 'number' && Number.isFinite(data.latency_ms)
      ? data.latency_ms
      : null;

    const metaCommon = {
      adapter,
      adapterSha256,
      serverDecision,
      serverSelectedId: matched.id,
      marginOverC0,
      eosTrimApplied: Boolean(data.eos_trim_applied),
      latencyMs: Date.now() - t0,
      serverLatencyMs,
      scores,
    };

    if (serverDecision === 'flipped') {
      if (matched.id === c0.id) {
        return failOpen('inconsistent_decision_selected_id', metaCommon);
      }
      if (!hasFiniteMargin || marginOverC0 < marginThreshold) {
        return {
          ok: true,
          fallback: false,
          selectedId: c0.id,
          selectedText: c0.text,
          flippedFromC0: false,
          decision: 'kept_c0_below_margin',
          reason: hasFiniteMargin ? 'client_margin_below_threshold' : 'invalid_margin',
          ...metaCommon,
        };
      }
      return {
        ok: true,
        fallback: false,
        selectedId: matched.id,
        selectedText: matched.text,
        flippedFromC0: true,
        decision: 'flipped',
        reason: 'flipped',
        ...metaCommon,
      };
    }

    // 非 flipped 决策必须选中 c0，否则视为契约不一致并 fail-open 回退 c0。
    if (matched.id !== c0.id) {
      return failOpen('inconsistent_decision_selected_id', metaCommon);
    }

    return {
      ok: true,
      fallback: false,
      selectedId: c0.id,
      selectedText: c0.text,
      flippedFromC0: false,
      decision: serverDecision || 'kept_c0_top1',
      reason: serverDecision || 'kept_c0_top1',
      ...metaCommon,
    };
  } catch (e) {
    const reason = e?.name === 'AbortError' ? 'timeout' : 'fetch_error';
    return failOpen(reason);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 创建带三态（off|shadow|active）、熔断器与隐私安全 JSONL 审计日志的重排引擎。
 */
export function createTasteRerank({
  configPath = null,
  overrides = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  logger = null,
  now = Date.now,
} = {}) {
  const fullCfg = loadConfig({ path: configPath, overrides, env });
  const trCfg = fullCfg.tasteRerank;
  const effectiveMode = trCfg.enabled && TASTE_RERANK_MODES.includes(trCfg.mode) ? trCfg.mode : 'off';
  const breaker = { failures: 0, openUntil: 0 };
  const stats = {
    calls: 0,
    gatedOut: 0,
    sampledCalls: 0,
    rerankCalls: 0,
    flipped: 0,
    shadowWouldFlip: 0,
    fallbacks: 0,
    breakerSkipped: 0,
    errors: 0,
  };
  const logDir = trCfg.log?.dir || fullCfg.log?.dir || join(NLR_ROOT, 'logs');

  function breakerOpen() {
    return now() < breaker.openUntil;
  }

  function noteRerank(ok) {
    if (ok) {
      breaker.failures = 0;
      return;
    }
    breaker.failures += 1;
    const threshold = trCfg.breaker?.failureThreshold ?? 3;
    if (breaker.failures >= threshold) {
      breaker.openUntil = now() + (trCfg.breaker?.cooldownMs ?? 60000);
      breaker.failures = 0;
    }
  }

  function buildAuditRecord(rec) {
    const storeText = trCfg.log?.storeText === true;
    const c0Text = typeof rec.c0Text === 'string' ? rec.c0Text : '';
    const selectedText = typeof rec.selectedText === 'string' ? rec.selectedText : '';
    const line = {
      ts: rec.ts,
      version: TASTE_RERANK_VERSION,
      mode: rec.mode,
      requestId: rec.requestId ?? null,
      conversationKey: rec.conversationKey ?? null,
      scene: rec.scene ?? 'daily',
      decision: rec.decision,
      reason: rec.reason,
      eligible: rec.eligible,
      flippedFromC0: Boolean(rec.flipped),
      wouldFlip: Boolean(rec.wouldFlip),
      selectedId: rec.selectedId,
      serverSelectedId: rec.serverSelectedId ?? null,
      serverDecision: rec.serverDecision ?? null,
      fallback: Boolean(rec.fallback),
      breakerOpen: Boolean(rec.breakerOpen),
      prefixSha256: rec.prefixSha256 ?? null,
      prefixIdentical: rec.prefixIdentical ?? null,
      candidateCount: rec.candidateCount ?? 0,
      candidateHashes: (rec.rawCandidates || []).map((c) => ({
        id: c.id,
        sha256: shortHash(c.text),
        len: c.text.length,
      })),
      c0Hash: shortHash(c0Text),
      c0Len: c0Text.length,
      selectedHash: shortHash(selectedText),
      selectedLen: selectedText.length,
      marginOverC0: rec.marginOverC0 ?? 0,
      adapter: rec.adapter ?? null,
      adapterSha256: rec.adapterSha256 ?? null,
      scores: rec.scores ?? null,
      skippedCandidates: rec.skippedCandidates ?? [],
      eosTrimApplied: Boolean(rec.eosTrimApplied),
      latencyMs: rec.latencyMs ?? 0,
      rerankerLatencyMs: rec.rerankerLatencyMs ?? null,
    };
    if (storeText) {
      line.c0Text = c0Text;
      line.selectedText = selectedText;
      line.candidates = (rec.rawCandidates || []).map(({ id, text }) => ({ id, text }));
    }
    return line;
  }

  async function writeAudit(rec) {
    const line = buildAuditRecord(rec);
    if (logger) {
      try {
        logger(line);
      } catch {}
    }
    if (!trCfg.log?.enabled) return;
    try {
      await mkdir(logDir, { recursive: true });
      const day = new Date(now()).toISOString().slice(0, 10).replace(/-/g, '');
      await appendFile(join(logDir, `taste-rerank-${day}.jsonl`), `${JSON.stringify(line)}\n`, 'utf8');
    } catch {
      // 审计日志异常绝不影响主对话。
    }
  }

  async function rerank({
    messages = [],
    c0Text = null,
    candidates = null,
    callDsFn = null,
    scene = 'daily',
    requestId = null,
    conversationKey = null,
    ctx = {},
  } = {}) {
    const t0 = now();
    stats.calls += 1;
    let resolvedC0 = typeof c0Text === 'string'
      ? c0Text
      : (Array.isArray(candidates) && typeof candidates[0]?.text === 'string' ? candidates[0].text : '');
    let rawCandidates = [];

    const out = {
      version: TASTE_RERANK_VERSION,
      mode: effectiveMode,
      requestId,
      conversationKey,
      scene,
      c0Text: resolvedC0,
      text: resolvedC0,
      selectedId: 'c0',
      selectedText: resolvedC0,
      changed: false,
      flipped: false,
      wouldFlip: false,
      eligible: false,
      decision: 'disabled',
      reason: '',
      fallback: false,
      breakerOpen: false,
      rerankCalled: false,
      prefixSha256: null,
      prefixIdentical: null,
      serverSelectedId: null,
      serverDecision: null,
      marginOverC0: 0,
      eosTrimApplied: false,
      adapter: null,
      adapterSha256: null,
      scores: null,
      skippedCandidates: [],
      candidateCount: 0,
      rerankerLatencyMs: null,
      latencyMs: 0,
    };

    try {
      if (!trCfg.enabled || effectiveMode === 'off') {
        out.decision = 'disabled';
        out.reason = fullCfg._configError || 'taste_rerank_off';
        return out;
      }

      if (!Array.isArray(messages) || messages.length === 0) {
        out.decision = 'invalid_messages';
        out.reason = 'invalid_messages';
        out.fallback = true;
        return out;
      }

      const basePrefixHash = canonicalMessagesHash(messages);
      out.prefixSha256 = basePrefixHash;
      out.prefixIdentical = true;

      // 若未预供 c0Text，先单独采 c0（预热 Prefix Cache），再过守门员避免无谓的 c1/4B 开销。
      let preSampledC0 = null;
      if (!resolvedC0 && typeof callDsFn === 'function' && !(Array.isArray(candidates) && candidates.length > 0)) {
        const c0OnlyCfg = {
          ...trCfg,
          sampling: {
            ...trCfg.sampling,
            c1: { ...(trCfg.sampling?.c1 || {}), enabled: false },
            c2: { ...(trCfg.sampling?.c2 || {}), enabled: false },
          },
        };
        stats.sampledCalls += 1;
        const c0Res = await sampleDsCandidates(messages, c0OnlyCfg, callDsFn);
        preSampledC0 = c0Res.candidates[0];
        resolvedC0 = preSampledC0.text;
        out.c0Text = resolvedC0;
        out.text = resolvedC0;
        out.selectedText = resolvedC0;
      }

      const gate = shouldTasteRerank(resolvedC0, { ...ctx, scene }, trCfg);
      out.eligible = gate.eligible;
      if (!gate.eligible) {
        stats.gatedOut += 1;
        out.decision = 'gated_out';
        out.reason = gate.reason;
        rawCandidates = resolvedC0 ? [{ id: 'c0', text: resolvedC0 }] : [];
        out.candidateCount = rawCandidates.length;
        return out;
      }

      if (breakerOpen()) {
        stats.breakerSkipped += 1;
        stats.fallbacks += 1;
        out.breakerOpen = true;
        out.fallback = true;
        out.decision = 'breaker_open';
        out.reason = 'breaker_open';
        rawCandidates = [{ id: 'c0', text: resolvedC0 }];
        out.candidateCount = 1;
        return out;
      }

      if (Array.isArray(candidates) && candidates.length > 0) {
        const valid = candidates.filter((c) => c && typeof c.id === 'string' && typeof c.text === 'string' && c.text.trim().length > 0);
        if (valid.length === 0) {
          out.fallback = true;
          out.decision = 'invalid_candidates';
          out.reason = 'invalid_candidates';
          return out;
        }
        const c0Cand = valid[0];
        if (resolvedC0 && c0Cand.text !== resolvedC0) {
          // 保持 c0Text 作为权威 c0，不静默替换。
          rawCandidates = [{ id: 'c0', text: resolvedC0 }];
          const seen = new Set([resolvedC0]);
          for (const c of valid) {
            if (seen.has(c.text)) continue;
            seen.add(c.text);
            rawCandidates.push({ id: c.id === 'c0' ? 'c1' : c.id, text: c.text });
          }
        } else {
          resolvedC0 = c0Cand.text;
          out.c0Text = resolvedC0;
          out.text = resolvedC0;
          out.selectedText = resolvedC0;
          const seen = new Set();
          rawCandidates = [];
          for (const c of valid) {
            if (seen.has(c.text)) {
              out.skippedCandidates.push({ id: c.id, reason: 'duplicate' });
              continue;
            }
            seen.add(c.text);
            rawCandidates.push({ id: c.id, text: c.text });
          }
        }
      } else if (typeof callDsFn === 'function') {
        stats.sampledCalls += 1;
        const sampled = await sampleDsCandidates(messages, trCfg, callDsFn, { c0Text: resolvedC0 });
        out.prefixSha256 = sampled.prefixSha256;
        out.prefixIdentical = sampled.prefixIdentical;
        out.skippedCandidates = sampled.skipped;
        rawCandidates = sampled.candidates;
      } else {
        rawCandidates = [{ id: 'c0', text: resolvedC0 }];
      }

      out.candidateCount = rawCandidates.length;
      if (rawCandidates.length < 2) {
        out.decision = 'kept_c0_single_candidate';
        out.reason = 'no_distinct_alternative';
        return out;
      }

      out.rerankCalled = true;
      stats.rerankCalls += 1;
      const rr = await callTasteReranker(messages, rawCandidates, trCfg, fetchImpl, {
        mode: effectiveMode,
        env,
        requestId,
      });
      noteRerank(rr.ok);

      out.serverSelectedId = rr.serverSelectedId;
      out.serverDecision = rr.serverDecision;
      out.marginOverC0 = rr.marginOverC0;
      out.eosTrimApplied = rr.eosTrimApplied;
      out.adapter = rr.adapter;
      out.adapterSha256 = rr.adapterSha256;
      out.scores = rr.scores;
      out.rerankerLatencyMs = rr.latencyMs;
      out.fallback = rr.fallback;
      out.reason = rr.reason;

      const wouldFlip = rr.ok && rr.flippedFromC0 === true;
      out.wouldFlip = wouldFlip;

      if (effectiveMode === 'shadow') {
        if (wouldFlip) stats.shadowWouldFlip += 1;
        if (rr.fallback) stats.fallbacks += 1;
        out.text = resolvedC0;
        out.selectedId = rawCandidates[0].id;
        out.selectedText = resolvedC0;
        out.changed = false;
        out.flipped = false;
        out.decision = wouldFlip
          ? 'shadow_would_flip'
          : (rr.fallback ? 'shadow_fallback' : `shadow_${rr.decision}`);
        return out;
      }

      // active 模式
      if (wouldFlip) {
        stats.flipped += 1;
        out.text = rr.selectedText;
        out.selectedId = rr.selectedId;
        out.selectedText = rr.selectedText;
        out.changed = true;
        out.flipped = true;
        out.decision = 'flipped';
        return out;
      }

      if (rr.fallback) stats.fallbacks += 1;
      out.text = resolvedC0;
      out.selectedId = rawCandidates[0].id;
      out.selectedText = resolvedC0;
      out.changed = false;
      out.flipped = false;
      out.decision = rr.decision;
      return out;
    } catch (e) {
      stats.errors += 1;
      stats.fallbacks += 1;
      out.text = resolvedC0;
      out.selectedId = 'c0';
      out.selectedText = resolvedC0;
      out.changed = false;
      out.flipped = false;
      out.fallback = true;
      out.decision = 'error';
      out.reason = e?.name === 'AbortError' ? 'timeout' : 'internal_error';
      return out;
    } finally {
      out.latencyMs = Math.max(0, now() - t0);
      if (out.text == null || (resolvedC0 && !String(out.text).trim())) {
        out.text = resolvedC0;
        out.selectedId = 'c0';
        out.selectedText = resolvedC0;
        out.changed = false;
        out.flipped = false;
      }
      if (trCfg.log?.enabled || logger) {
        await writeAudit({ ...out, ts: new Date(now()).toISOString(), rawCandidates });
      }
    }
  }

  return {
    version: TASTE_RERANK_VERSION,
    config: trCfg,
    fullConfig: fullCfg,
    rerank,
    shouldRerank: (text, ctx = {}) => shouldTasteRerank(text, ctx, trCfg),
    stats: () => ({ ...stats, breakerOpen: breakerOpen() }),
  };
}
