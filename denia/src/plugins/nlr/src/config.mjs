// NLR — Natural Language Refinement：配置与版本。
// 纯数据 + 深合并，不读写任何 Denia 现有配置（config.json / cordis.patch.yml 等一律不碰）。

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const NLR_VERSION = '0.1.0';
export const NLR_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const MODES = Object.freeze(['off', 'passthrough', 'shadow', 'active']);
export const TASTE_RERANK_MODES = Object.freeze(['off', 'shadow', 'active']);

export const DEFAULT_CONFIG = Object.freeze({
  // 总开关。false 时 refine() 立刻原样返回，不做检测、不调模型。
  enabled: true,
  // off：完全直通；passthrough：只检测+记日志，返回原文；
  // shadow：完整跑流程但返回原文（用于生产观察）；active：返回经校验的结果。
  mode: 'shadow',
  api: {
    baseUrl: '',
    chatPath: '/v1/chat/completions',
    healthPath: '/health',
    model: 'qwen3-1.7b',
    timeoutMs: 12000,
    temperature: 0.5,
    topP: 0.9,
    maxTokensMin: 24,
    maxTokensMax: 256,
    tokensPerChar: 1.2,
    maxTokensPad: 12,
    enableThinking: false,
    maxConcurrent: 1,
  },
  limits: {
    minInputChars: 2,
    // 长文本深度重构能力未经验证 —— 超出直接直通。
    maxInputChars: 220,
  },
  detector: {
    threshold: 1.0,
    rulesPath: null,
    skipScenes: ['dev', 'bypass'],
  },
  ruleEdits: {
    enabled: true,
    // 模型结果被拒时，是否退回到“已通过校验的纯删除/替换规则编辑”。false = 一律退回原文。
    fallbackToRuleEdit: true,
  },
  prompt: {
    path: null,
  },
  guard: {
    maxExpansionRatio: 1.1,
    shortTextChars: 12,
    shortTextMaxGrowth: 2,
    minPreserveSegment: 0.55,
    minPreserveWhole: 0.4,
    maxNovelCharRatio: 0.4,
    maxNovelCharsAbs: 3,
    minScoreDrop: 0.3,
  },
  breaker: {
    failureThreshold: 3,
    cooldownMs: 60000,
  },
  log: {
    enabled: true,
    dir: null, // null = <NLR_ROOT>/logs
    // 默认只记哈希与长度；开发/测试集可开 storeText。生产不建议开。
    storeText: false,
  },
  distill: {
    enabled: false,
    dir: null, // null = <NLR_ROOT>/distill-inbox
    skipScenes: ['dev', 'bypass', 'serious'],
    maxChars: 220,
    negativeSampleRate: 0.1,
  },
  // DS 2 路差异化采样 + 可选模型 零改字对比重排（默认关闭，零影响线上）。
  tasteRerank: {
    enabled: false,
    // off：直通；shadow：完整走流程打日志但永远返回 c0；active：高 margin 且零改字校验通过时翻转。
    mode: 'shadow',
    sampling: {
      c0: { id: 'c0', label: 'ds_direct', enabled: true, temperature: 0.60, top_p: 0.90, presence_penalty: 0.0 },
      c1: { id: 'c1', label: 'ds_alt_1', enabled: true, temperature: 0.85, top_p: 0.92, presence_penalty: 0.25 },
      c2: { id: 'c2', label: 'ds_alt_2', enabled: false, temperature: 0.82, top_p: 0.92, presence_penalty: 0.20 },
      altTimeoutMs: 4500,
    },
    gate: {
      skipScenes: ['dev', 'bypass', 'serious'],
      minChars: 4,
      maxChars: 240,
      skipSimpleReplies: ['好', '嗯', '收到', '行', 'ok', 'okay', '好的', '谢谢', '哦', '噢', '嗯嗯', '好吧', '行吧', '谢谢你', '多谢', 'thx', 'thanks'],
    },
    reranker: {
      baseUrl: '',
      path: '/v1/taste-rerank',
      timeoutMs: 4500,
      alpha: 1.0,
      lengthPenaltyLambda: 0.03,
      marginThreshold: 0.20,
      eosTrimEnabled: false,
      baseModelId: '',
      baseModelRevision: '',
      expectedAdapter: '',
      expectedAdapterSha256: '',
      apiKeyEnv: 'DENIA_RERANK_API_KEY',
      verifyAdapterSha256: false,
    },
    breaker: {
      failureThreshold: 3,
      cooldownMs: 60000,
    },
    log: {
      enabled: true,
      dir: null, // null = <NLR_ROOT>/logs
      // 默认不落盘正文，仅记哈希/长度/分数/决策。
      storeText: false,
    },
  },
});

function isObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, over) {
  if (!isObj(over)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isObj(v) && isObj(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

/**
 * 读取配置：DEFAULT ← 文件（可选）← overrides ← 环境变量。
 * 环境变量：
 *   - NLR_DISABLED=1|true 强制关闭旧 NLR；NLR_MODE=off|passthrough|shadow|active。
 *   - DENIA_TASTE_RERANK_DISABLED=1|true 强制关闭对比重排；DENIA_TASTE_RERANK_MODE=off|shadow|active。
 */
export function loadConfig({ path = null, overrides = null, env = process.env } = {}) {
  let cfg = structuredClone(DEFAULT_CONFIG);
  const file = path;
  if (file && existsSync(file)) {
    try {
      cfg = deepMerge(cfg, JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      // 配置损坏：保守起见直接禁用，保证主对话不受影响。
      cfg = deepMerge(cfg, {
        enabled: false,
        tasteRerank: { enabled: false },
        _configError: `invalid json: ${file}`,
      });
    }
  }
  if (overrides) cfg = deepMerge(cfg, overrides);
  if (env?.NLR_DISABLED === '1' || env?.NLR_DISABLED === 'true') cfg.enabled = false;
  if (env?.NLR_MODE && MODES.includes(env.NLR_MODE)) cfg.mode = env.NLR_MODE;
  if (!MODES.includes(cfg.mode)) cfg.mode = 'off';

  if (env?.DENIA_TASTE_RERANK_DISABLED === '1' || env?.DENIA_TASTE_RERANK_DISABLED === 'true') {
    cfg.tasteRerank.enabled = false;
  }
  if (env?.DENIA_TASTE_RERANK_MODE && TASTE_RERANK_MODES.includes(env.DENIA_TASTE_RERANK_MODE)) {
    cfg.tasteRerank.mode = env.DENIA_TASTE_RERANK_MODE;
  }
  if (!TASTE_RERANK_MODES.includes(cfg.tasteRerank.mode)) cfg.tasteRerank.mode = 'off';
  return cfg;
}

export function loadJson(path, fallbackRel) {
  const p = path || join(NLR_ROOT, fallbackRel);
  return JSON.parse(readFileSync(p, 'utf8'));
}
