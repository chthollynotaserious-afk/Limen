import { dataPath } from '../../../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_GEMINI_CONFIG_PATH = dataPath('private/gemini-selfie-config.json');
export const DEFAULT_GEMINI_BUDGET_FILENAME = 'gemini-budget-state.json';

export const DEFAULT_GEMINI_SELFIE_CONFIG = {
  geminiEnabled: true,
  forceProvider: null,
  primaryModelTier: 'flash_lite_1k',
  defaultResolution: '1K',
  defaultAspectRatio: '3:4',
  monthlyBudgetUsd: 10.0,
  thresholds: {
    normalWarn: 0.70,
    limitRetry: 0.85,
    essentialOnly: 0.95,
    switchQwen: 1.00,
  },
  maxGeminiRetriesBelow85: 1,
  allowEssentialOn95: true,
};

export function loadGeminiSelfieConfig(configPath = DEFAULT_GEMINI_CONFIG_PATH) {
  let fileCfg = {};
  if (configPath && fs.existsSync(configPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {}
  }

  const merged = {
    ...DEFAULT_GEMINI_SELFIE_CONFIG,
    ...fileCfg,
    thresholds: {
      ...DEFAULT_GEMINI_SELFIE_CONFIG.thresholds,
      ...(fileCfg?.thresholds || {}),
    },
  };

  // Environment variable kill-switch / force-provider overrides
  if (process.env.DSS_DISABLE_GEMINI === '1' || process.env.DSS_GEMINI_ENABLED === 'false') {
    merged.geminiEnabled = false;
  }
  if (process.env.DSS_FORCE_PROVIDER) {
    merged.forceProvider = String(process.env.DSS_FORCE_PROVIDER).trim();
  }

  return merged;
}

function getMonthKey(now = new Date()) {
  return (now instanceof Date ? now : new Date(now)).toISOString().slice(0, 7);
}

function createEmptyLocalEstimated(month, now = new Date()) {
  return {
    month,
    totalUsd: 0,
    requestCount: 0,
    successCount: 0,
    failedCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    imagesGenerated: 0,
    byModel: {},
    updatedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
  };
}

function createEmptyGoogleBillingActual(month) {
  return {
    month,
    totalUsd: null,
    syncedAt: null,
    source: 'unlinked',
    notes: 'Actual Google Cloud Billing data is stored separately from local estimates.',
  };
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function getBudgetStatePath(stateDir = dataPath('selfies/state')) {
  return path.join(stateDir, DEFAULT_GEMINI_BUDGET_FILENAME);
}

export function loadGeminiBudgetState(stateDir = dataPath('selfies/state'), now = new Date()) {
  const filePath = getBudgetStatePath(stateDir);
  const currentMonth = getMonthKey(now);

  let state = null;
  if (fs.existsSync(filePath)) {
    try {
      state = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {}
  }

  if (!state || typeof state !== 'object') {
    state = {
      schemaVersion: '1.0.0',
      monthlyBudgetUsd: 10.0,
      localEstimated: createEmptyLocalEstimated(currentMonth, now),
      googleBillingActual: createEmptyGoogleBillingActual(currentMonth),
      history: [],
    };
    atomicWriteJson(filePath, state);
    return state;
  }

  // Rollover month cleanly if needed, preserving history
  if (state.localEstimated?.month && state.localEstimated.month !== currentMonth) {
    const history = Array.isArray(state.history) ? state.history : [];
    history.push({
      month: state.localEstimated.month,
      localEstimated: state.localEstimated,
      googleBillingActual: state.googleBillingActual || null,
    });
    state.history = history.slice(-12);
    state.localEstimated = createEmptyLocalEstimated(currentMonth, now);
    state.googleBillingActual = createEmptyGoogleBillingActual(currentMonth);
    atomicWriteJson(filePath, state);
  }

  if (!state.localEstimated) {
    state.localEstimated = createEmptyLocalEstimated(currentMonth, now);
  }
  if (!state.googleBillingActual) {
    state.googleBillingActual = createEmptyGoogleBillingActual(currentMonth);
  }

  return state;
}

/**
 * Evaluates current Gemini credits budget stage:
 * - < 70%:  NORMAL (allow Gemini + 1 retry)
 * - 70-85%: WARNING_70 (allow Gemini + 1 retry)
 * - 85-95%: LIMIT_RETRY_85 (allow Gemini, 0 extra retries)
 * - 95-100%: ESSENTIAL_ONLY_95 (stop non-essential Gemini generation; 0 retries)
 * - >= 100%: BUDGET_EXHAUSTED_100 (switch to Qwen)
 */
export function evaluateGeminiBudget({
  stateDir = dataPath('selfies/state'),
  config = DEFAULT_GEMINI_SELFIE_CONFIG,
  request = {},
  now = new Date(),
} = {}) {
  const cfg = {
    ...DEFAULT_GEMINI_SELFIE_CONFIG,
    ...config,
    thresholds: {
      ...DEFAULT_GEMINI_SELFIE_CONFIG.thresholds,
      ...(config?.thresholds || {}),
    },
  };

  if (cfg.geminiEnabled === false || cfg.forceProvider === 'qwen_image') {
    return {
      allowGemini: false,
      fallbackToQwen: true,
      stage: cfg.forceProvider === 'qwen_image' ? 'FORCED_QWEN' : 'GEMINI_DISABLED',
      maxRetries: 0,
      spentUsd: 0,
      budgetUsd: cfg.monthlyBudgetUsd,
      ratio: 0,
      reason: cfg.forceProvider === 'qwen_image' ? 'forceProvider=qwen_image' : 'geminiEnabled=false',
    };
  }

  const state = loadGeminiBudgetState(stateDir, now);
  const spentUsd = Number(state.localEstimated?.totalUsd || 0);
  const budgetUsd = Math.max(0.01, Number(cfg.monthlyBudgetUsd || 10.0));
  const ratio = spentUsd / budgetUsd;

  const isNonEssential =
    request.triggerType === 'proactive_share_trigger' ||
    request.nonEssential === true;

  if (ratio >= cfg.thresholds.switchQwen) {
    return {
      allowGemini: false,
      fallbackToQwen: true,
      stage: 'BUDGET_EXHAUSTED_100',
      maxRetries: 0,
      spentUsd: Number(spentUsd.toFixed(6)),
      budgetUsd,
      ratio: Number(ratio.toFixed(4)),
      reason: `Monthly Gemini budget reached (${spentUsd.toFixed(4)} / ${budgetUsd.toFixed(2)} USD >= 100%).`,
    };
  }

  if (ratio >= cfg.thresholds.essentialOnly) {
    const allowEssential = cfg.allowEssentialOn95 !== false && !isNonEssential;
    return {
      allowGemini: allowEssential,
      fallbackToQwen: true,
      stage: 'ESSENTIAL_ONLY_95',
      maxRetries: 0,
      spentUsd: Number(spentUsd.toFixed(6)),
      budgetUsd,
      ratio: Number(ratio.toFixed(4)),
      reason: allowEssential
        ? 'Budget >= 95%: essential request allowed with 0 retries.'
        : 'Budget >= 95%: non-essential Gemini generation stopped, routing to Qwen.',
    };
  }

  if (ratio >= cfg.thresholds.limitRetry) {
    return {
      allowGemini: true,
      fallbackToQwen: true,
      stage: 'LIMIT_RETRY_85',
      maxRetries: 0,
      spentUsd: Number(spentUsd.toFixed(6)),
      budgetUsd,
      ratio: Number(ratio.toFixed(4)),
      reason: 'Budget >= 85%: extra Gemini retries disabled (maxRetries=0).',
    };
  }

  if (ratio >= cfg.thresholds.normalWarn) {
    return {
      allowGemini: true,
      fallbackToQwen: true,
      stage: 'WARNING_70',
      maxRetries: Number(cfg.maxGeminiRetriesBelow85 ?? 1),
      spentUsd: Number(spentUsd.toFixed(6)),
      budgetUsd,
      ratio: Number(ratio.toFixed(4)),
      reason: 'Budget >= 70%: normal generation with warning threshold active.',
    };
  }

  return {
    allowGemini: true,
    fallbackToQwen: true,
    stage: 'NORMAL',
    maxRetries: Number(cfg.maxGeminiRetriesBelow85 ?? 1),
    spentUsd: Number(spentUsd.toFixed(6)),
    budgetUsd,
    ratio: Number(ratio.toFixed(4)),
    reason: 'Budget < 70%: normal Gemini generation.',
  };
}

export function recordGeminiUsage({
  stateDir = dataPath('selfies/state'),
  model = 'unknown',
  inputTokens = 0,
  outputTokens = 0,
  imageCount = 0,
  costUsd = 0,
  success = true,
  now = new Date(),
} = {}) {
  const filePath = getBudgetStatePath(stateDir);
  const state = loadGeminiBudgetState(stateDir, now);
  const local = state.localEstimated;

  const safeCost = Math.max(0, Number(costUsd || 0));
  const safeIn = Math.max(0, Number(inputTokens || 0));
  const safeOut = Math.max(0, Number(outputTokens || 0));
  const safeImgs = Math.max(0, Number(imageCount || 0));

  local.totalUsd = Number((Number(local.totalUsd || 0) + safeCost).toFixed(6));
  local.requestCount = Number(local.requestCount || 0) + 1;
  if (success) {
    local.successCount = Number(local.successCount || 0) + 1;
  } else {
    local.failedCount = Number(local.failedCount || 0) + 1;
  }
  local.inputTokens = Number(local.inputTokens || 0) + safeIn;
  local.outputTokens = Number(local.outputTokens || 0) + safeOut;
  local.imagesGenerated = Number(local.imagesGenerated || 0) + safeImgs;

  if (!local.byModel || typeof local.byModel !== 'object') {
    local.byModel = {};
  }
  if (!local.byModel[model]) {
    local.byModel[model] = {
      requests: 0,
      successes: 0,
      inputTokens: 0,
      outputTokens: 0,
      images: 0,
      costUsd: 0,
    };
  }
  const m = local.byModel[model];
  m.requests += 1;
  if (success) m.successes += 1;
  m.inputTokens += safeIn;
  m.outputTokens += safeOut;
  m.images += safeImgs;
  m.costUsd = Number((m.costUsd + safeCost).toFixed(6));

  local.updatedAt = (now instanceof Date ? now : new Date(now)).toISOString();
  atomicWriteJson(filePath, state);
  return state;
}

export function updateGoogleBillingActual({
  stateDir = dataPath('selfies/state'),
  totalUsd,
  source = 'manual_sync',
  notes = '',
  now = new Date(),
} = {}) {
  const filePath = getBudgetStatePath(stateDir);
  const state = loadGeminiBudgetState(stateDir, now);
  state.googleBillingActual = {
    month: getMonthKey(now),
    totalUsd: totalUsd === null || totalUsd === undefined ? null : Number(Number(totalUsd).toFixed(6)),
    syncedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
    source,
    notes: String(notes || ''),
  };
  atomicWriteJson(filePath, state);
  return state;
}