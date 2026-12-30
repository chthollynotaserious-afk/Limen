// Communication Behavior Engine — 执行层。
//
// 职责边界：
// 1. decideCommunication() 只做纯决策；
// 2. 这里负责：记录决策 → 需要时走 TTS → 交给适配器 → 失败/超时/取消回退文字 → 写日志。
// 3. 回退文字只尝试一次，且不会重复发送同一条消息。
//
// 默认安全姿态：
// - 引擎总闸默认关；
// - 适配器默认 dry-run，且真实发送还要求 authorized:true；
// - 文字发送器默认也是 dry-run，接入现有 QQ 发送链路必须由调用方显式注入。

import crypto from 'node:crypto';
import path from 'node:path';
import { normalizeCommunicationConfig } from './communication-config.js';
import { MODALITY, decideCommunication } from './communication-engine.js';
import { createMockTtsProvider, createTtsRouter } from './communication-tts.js';
import { createCommunicationLog } from './communication-log.js';
import { createPlaybackQueue } from './communication-queue.js';
import { createDesktopVoiceAdapter, createQqVoiceAdapter } from './communication-adapters.js';
import { classifyDelivery } from './delivery-outcome.js';

function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function errorOf(error) {
  return String(error?.message ?? error).slice(0, 200);
}

/**
 * @param {object} opts
 * @param {object} opts.config              原始或已归一化的配置
 * @param {string} opts.stateDir            状态目录（日志、mock 音频）
 * @param {Function} [opts.log]
 * @param {object} [opts.ttsRouter]
 * @param {object} [opts.ttsProvider]
 * @param {object} [opts.qqAdapter]
 * @param {object} [opts.desktopAdapter]
 * @param {object} [opts.playbackQueue]
 * @param {Function} [opts.textSender]      ({ text, channel, conversationKey, meta }) => Promise<{ok,status,error}>
 * @param {Function} [opts.now]
 * @param {Function} [opts.rng]
 */
export function createCommunicationService({
  config,
  stateDir,
  log = () => {},
  ttsRouter = null,
  ttsProvider = null,
  qqAdapter = null,
  desktopAdapter = null,
  playbackQueue = null,
  textSender = null,
  // 投递审计回调（M0）：只在这条链路**真的发出**文字时调用；外部链路（textSender
  // 为空，真实发送由桥接别处完成）不在这里记账，避免每次演练都写一条 unknown。
  onDelivery = null,
  now = () => Date.now(),
  rng = Math.random,
} = {}) {
  if (!stateDir) throw new Error('createCommunicationService 需要 stateDir');
  let cfg = normalizeCommunicationConfig(config);

  const ttsDir = path.join(stateDir, 'communication', 'tts');
  const mock = createMockTtsProvider({ outDir: ttsDir });
  const router = ttsRouter || createTtsRouter({
    providers: ttsProvider ? { [ttsProvider.name || 'mock']: ttsProvider } : { mock },
  });

  const queue = playbackQueue || createPlaybackQueue({
    play: async () => ({ ok: true }),
    timeoutMs: cfg.playback.timeoutMs,
    maxSize: cfg.playback.queueLimit,
    now,
    log,
  });

  // enabled 只表示“通道打开”；dryRun 负责演练，authorized 负责真实发送。
  // 三者分开，避免 dryRun 时被误判成 disabled 而触发无谓的文字回退。
  const qq = qqAdapter || createQqVoiceAdapter({
    enabled: cfg.channels.qq,
    dryRun: cfg.dryRun,
    authorized: false,
  });
  const desktop = desktopAdapter || createDesktopVoiceAdapter({
    enabled: cfg.channels.desktop,
    dryRun: cfg.dryRun,
    authorized: false,
    queue,
  });

  const logger = createCommunicationLog({
    file: path.join(stateDir, 'communication-log.jsonl'),
    enabled: cfg.logging.enabled,
    log,
  });

  const history = { decisions: [], voiceAt: [] };
  const counters = { total: 0, text: 0, voice: 0, fallback: 0, failed: 0, dryRun: 0 };
  let lastDecision = null;

  function snapshotConfig() {
    return {
      enabled: cfg.enabled,
      dryRun: cfg.dryRun,
      textFirst: cfg.textFirst,
      channels: { ...cfg.channels },
      voiceRatio: { ...cfg.voiceRatio },
      limits: { ...cfg.limits },
      dnd: { ...cfg.dnd, active: null },
      permissions: { ...cfg.permissions, members: [...cfg.permissions.members] },
      tts: { ...cfg.tts },
      playback: { ...cfg.playback },
      logging: { ...cfg.logging },
    };
  }

  function decide(input = {}) {
    return decideCommunication({
      ...input,
      config: cfg,
      history: input.history || history,
      now: input.now ?? now(),
      rng: input.rng || rng,
    });
  }

  async function sendText({ text, channel, conversationKey, meta = {} }) {
    if (typeof textSender !== 'function') {
      return {
        ok: true, status: 'external', delivered: false, outcome: 'unknown', code: 'external',
        dryRun: true, note: '文字由现有发送链路负责',
      };
    }
    try {
      const result = await textSender({ text, channel, conversationKey, meta });
      const verdict = classifyDelivery(result);
      const failed = verdict.outcome === 'failed';
      const out = {
        ok: !failed,
        status: failed ? 'failed' : (result?.status || (verdict.outcome === 'sent' ? 'sent' : 'unknown')),
        // 缺回执不再默认算送达（原 `delivered !== false`）。
        delivered: verdict.outcome === 'sent',
        outcome: verdict.outcome,
        code: verdict.code,
        messageId: verdict.receiptId || null,
        error: failed ? String(result?.error || '文字发送失败') : '',
      };
      if (typeof onDelivery === 'function') {
        try {
          onDelivery({
            kind: String(meta?.kind || 'text'),
            channel,
            target: conversationKey,
            outcome: out.outcome,
            code: out.code || '',
            receiptId: out.messageId || '',
            costCNY: 'unknown',
          });
        } catch { /* 审计失败不能影响发送结果 */ }
      }
      return out;
    } catch (error) {
      if (typeof onDelivery === 'function') {
        try {
          onDelivery({ kind: String(meta?.kind || 'text'), channel, target: conversationKey, outcome: 'failed', code: 'send-exception', receiptId: '', costCNY: 'unknown' });
        } catch { /* 同上 */ }
      }
      return { ok: false, status: 'failed', delivered: false, outcome: 'failed', code: 'send-exception', error: errorOf(error) };
    }
  }

  async function dispatch(input = {}) {
    const startedAt = now();
    const id = makeId('c');
    const channel = input.channel === 'desktop' ? 'desktop' : 'qq';
    const kind = input.kind === 'proactive' ? 'proactive' : 'reply';
    const text = String(input.text ?? '');
    const conversationKey = String(input.conversationKey ?? '');

    let decision;
    try {
      decision = decide(input);
    } catch (error) {
      logger.record({ id, action: 'dispatch', channel, kind, error: 'decision_failed', errorMessage: errorOf(error), latencyMs: 0 });
      return { ok: false, id, error: errorOf(error), decision: null, delivery: null };
    }

    counters.total += 1;
    lastDecision = { id, at: startedAt, ...decision };
    let delivery = null;
    let ttsInfo = null;
    let fallback = null;
    let countedVoice = false;

    if (decision.modality === MODALITY.TEXT) {
      counters.text += 1;
      delivery = await sendText({ text, channel, conversationKey, meta: { decisionId: id, reason: decision.reason } });
    } else {
      const adapter = decision.channel === 'desktop' ? desktop : qq;
      const ttsStarted = now();
      // 明确请求可能会带着超长文本进来：TTS 只念前 maxChars 字，避免白烧 GPU。
      const spokenText = text.length > cfg.tts.maxChars ? text.slice(0, cfg.tts.maxChars) : text;
      let synthesized = null;
      try {
        synthesized = await router.synthesize({
          provider: cfg.tts.provider,
          text: spokenText,
          voice: input.voice || '',
          outDir: ttsDir,
          signal: input.signal || null,
        });
      } catch (error) {
        synthesized = { ok: false, code: 'TTS_SYNTHESIS_FAILED', error: errorOf(error) };
      }
      ttsInfo = {
        ok: synthesized?.ok === true,
        provider: synthesized?.provider || cfg.tts.provider,
        code: synthesized?.code || '',
        error: synthesized?.ok ? '' : String(synthesized?.error || 'TTS 失败').slice(0, 200),
        latencyMs: Math.max(0, now() - ttsStarted),
        cached: synthesized?.audio?.cached === true,
        durationMs: synthesized?.audio?.durationMs || 0,
      };

      if (!synthesized?.ok) {
        // 合成失败：不再尝试适配器，直接回退文字。
        counters.fallback += 1;
        fallback = await sendText({ text, channel, conversationKey, meta: { decisionId: id, fallback: 'tts_failed' } });
        delivery = {
          ok: fallback.ok,
          status: 'fallback_text',
          delivered: fallback.delivered,
          outcome: fallback.outcome,
          modality: MODALITY.TEXT,
          error: ttsInfo.error,
          code: 'tts_failed',
        };
      } else {
        try {
          delivery = await adapter.send({
            text: spokenText,
            audio: synthesized.audio,
            decision: { id, ...decision },
            conversationKey,
            signal: input.signal || null,
          });
        } catch (error) {
          delivery = { ok: false, status: 'failed', code: 'adapter_exception', error: errorOf(error), delivered: false };
        }
        if (delivery?.ok !== true) {
          counters.fallback += 1;
          fallback = await sendText({ text, channel, conversationKey, meta: { decisionId: id, fallback: 'voice_failed' } });
          delivery = {
            ...delivery,
            ok: fallback.ok,
            status: 'fallback_text',
            delivered: fallback.delivered,
            outcome: fallback.outcome,
            modality: MODALITY.TEXT,
            voiceError: delivery?.error || delivery?.status || 'voice_failed',
            fallback,
          };
        } else if (delivery.status === 'dry_run') {
          counters.dryRun += 1;
          countedVoice = true;
        } else {
          countedVoice = true;
        }
      }
    }

    if (decision.modality !== MODALITY.TEXT && delivery?.status === 'fallback_text') {
      // 回退不算“实际发了语音”，不占用软比例；否则 TTS 故障会把预算烧光。
      countedVoice = false;
    }
    if (decision.modality !== MODALITY.TEXT && delivery?.ok === false) counters.failed += 1;
    if (decision.modality === MODALITY.TEXT && delivery?.ok === false) counters.failed += 1;

    if (countedVoice) {
      counters.voice += 1;
      // 只写 decisions：voiceAt 由 decisions 派生，避免同一分钟被算两次。
      history.decisions.push({ modality: decision.modality, at: now(), kind, id });
    } else {
      history.decisions.push({ modality: MODALITY.TEXT, at: now(), kind, id });
    }
    if (history.decisions.length > 200) history.decisions.splice(0, history.decisions.length - 200);

    const latencyMs = Math.max(0, now() - startedAt);
    logger.record({
      id,
      action: 'dispatch',
      channel,
      kind,
      conversationKey,
      modality: decision.modality,
      finalModality: delivery?.status === 'fallback_text' ? MODALITY.TEXT : decision.modality,
      reason: decision.reason,
      reasons: decision.reasons.map((item) => item.code),
      explicit: decision.explicit === true,
      probability: decision.probability ?? null,
      suitability: decision.suitability ? { ok: decision.suitability.ok, score: decision.suitability.score } : null,
      frequency: decision.frequency || null,
      textChars: text.length,
      tts: ttsInfo,
      adapter: delivery ? { status: delivery.status, delivered: delivery.delivered === true, outcome: delivery.outcome || classifyDelivery(delivery).outcome, code: delivery.code || '', error: delivery.error || '' } : null,
      fallback: fallback ? { used: true, ok: fallback.ok, status: fallback.status } : { used: false },
      latencyMs,
    });

    return {
      ok: delivery?.ok !== false,
      id,
      decision,
      delivery,
      tts: ttsInfo,
      fallback,
      latencyMs,
    };
  }

  function status() {
    return {
      ok: true,
      config: snapshotConfig(),
      adapters: {
        qq: { enabled: qq.enabled === true, dryRun: qq.dryRun === true },
        desktop: { enabled: desktop.enabled === true, dryRun: desktop.dryRun === true },
      },
      tts: { providers: router.list(), provider: cfg.tts.provider, enabled: cfg.tts.enabled },
      counters: { ...counters },
      history: {
        decisions: history.decisions.length,
        voice: history.decisions.filter((item) => item.modality !== MODALITY.TEXT).length,
      },
      queue: queue.status(),
      lastDecision: lastDecision
        ? {
            id: lastDecision.id,
            at: lastDecision.at,
            modality: lastDecision.modality,
            reason: lastDecision.reason,
            explicit: lastDecision.explicit === true,
          }
        : null,
    };
  }

  return {
    decide,
    dispatch,
    status,
    cancel: (id) => queue.cancel(id),
    interrupt: () => queue.interrupt(),
    queue,
    getConfig: () => cfg,
    setConfig: (next) => { cfg = normalizeCommunicationConfig(next); return cfg; },
  };
}
