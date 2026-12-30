// 可替换的发送适配器：QQ 语音消息 / 桌面语音播放。
//
// 两者默认都是 dry-run：
// - enabled=false → 直接返回 disabled；
// - dryRun=true   → 只走决策/合成/队列演练，不触达 QQ，也不播放；
// - authorized 必须由调用方显式传入 true，否则即使 enabled 也拒绝真实发送。
// 这是为了让“真实语音发送”必须经过一次明确的授权动作，而不是配置里手滑打开就发出去。

import { PLAYBACK_STATUS } from './communication-queue.js';

export const ADAPTER_ERROR = Object.freeze({
  DISABLED: 'adapter_disabled',
  DRY_RUN: 'adapter_dry_run',
  UNAUTHORIZED: 'adapter_unauthorized',
  UNAVAILABLE: 'adapter_unavailable',
  SEND_FAILED: 'adapter_send_failed',
  TIMEOUT: 'adapter_timeout',
  ABORTED: 'adapter_aborted',
});

function withTimeout(promise, timeoutMs, signal, what) {
  let timer = null;
  let onAbort = null;
  return new Promise((resolve, reject) => {
    const aborted = () => {
      const error = new Error(`${what}已取消`);
      error.code = ADAPTER_ERROR.ABORTED;
      reject(error);
    };
    if (signal?.aborted) { aborted(); return; }
    timer = setTimeout(() => {
      const error = new Error(`${what}超时（${timeoutMs}ms）`);
      error.code = ADAPTER_ERROR.TIMEOUT;
      reject(error);
    }, timeoutMs);
    onAbort = () => { cleanup(); aborted(); };
    try { signal?.addEventListener('abort', onAbort, { once: true }); } catch {}
    function cleanup() {
      clearTimeout(timer);
      try { signal?.removeEventListener('abort', onAbort); } catch {}
    }
    Promise.resolve(promise).then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
  });
}

/**
 * QQ 语音适配器。
 * @param {object} opts
 * @param {boolean} [opts.enabled]      通道开关（socialV2.communication.channels.qq）
 * @param {boolean} [opts.dryRun]       只演练，不真发
 * @param {boolean} [opts.authorized]   是否已获得真实发送授权（默认 false）
 * @param {Function} [opts.send]        ({ key, text, audio, decision }) => Promise<{ ok, messageId }>
 * @param {number} [opts.timeoutMs]
 */
export function createQqVoiceAdapter({ enabled = false, dryRun = true, authorized = false, send = null, timeoutMs = 20000 } = {}) {
  return {
    name: 'qq',
    enabled,
    dryRun,
    async send({ text = '', audio = null, decision = null, conversationKey = '', signal = null } = {}) {
      if (!enabled) return { ok: false, status: 'disabled', code: ADAPTER_ERROR.DISABLED, error: 'QQ 语音通道未启用', delivered: false };
      if (dryRun) {
        return {
          ok: true,
          status: 'dry_run',
          code: ADAPTER_ERROR.DRY_RUN,
          delivered: false,
          dryRun: true,
          audio: audio ? { key: audio.key || '', durationMs: audio.durationMs || 0 } : null,
          note: '演练模式：未向 QQ 发送任何语音',
        };
      }
      if (authorized !== true) {
        return { ok: false, status: 'unauthorized', code: ADAPTER_ERROR.UNAUTHORIZED, error: '未获得真实语音发送授权', delivered: false };
      }
      if (typeof send !== 'function') {
        return { ok: false, status: 'unavailable', code: ADAPTER_ERROR.UNAVAILABLE, error: '没有可用的 QQ 发送函数', delivered: false };
      }
      try {
        const result = await withTimeout(
          send({ text, audio, decision, conversationKey }),
          timeoutMs,
          signal,
          'QQ 语音发送',
        );
        if (result && result.ok === false) {
          return {
            ok: false,
            status: 'failed',
            code: result.code || ADAPTER_ERROR.SEND_FAILED,
            error: String(result.error || '发送失败'),
            delivered: false,
          };
        }
        return {
          ok: true,
          status: 'sent',
          delivered: true,
          messageId: result?.messageId == null ? null : String(result.messageId),
        };
      } catch (error) {
        return {
          ok: false,
          status: error?.code === ADAPTER_ERROR.TIMEOUT ? 'timeout' : error?.code === ADAPTER_ERROR.ABORTED ? 'cancelled' : 'failed',
          code: error?.code || ADAPTER_ERROR.SEND_FAILED,
          error: String(error?.message ?? error).slice(0, 200),
          delivered: false,
        };
      }
    },
  };
}

/**
 * 桌面语音适配器：把音频交给本地播放队列（桌宠轮询 events 后播放）。
 * 默认 dry-run；真实播放同样要求 authorized:true。
 */
export function createDesktopVoiceAdapter({
  enabled = false, dryRun = true, authorized = false, queue = null, emit = null, timeoutMs = 30000,
} = {}) {
  return {
    name: 'desktop',
    enabled,
    dryRun,
    async send({ text = '', audio = null, decision = null, signal = null } = {}) {
      if (!enabled) return { ok: false, status: 'disabled', code: ADAPTER_ERROR.DISABLED, error: '桌面语音通道未启用', delivered: false };
      if (dryRun) {
        return {
          ok: true,
          status: 'dry_run',
          code: ADAPTER_ERROR.DRY_RUN,
          delivered: false,
          dryRun: true,
          audio: audio ? { key: audio.key || '', durationMs: audio.durationMs || 0 } : null,
          note: '演练模式：未播放任何语音',
        };
      }
      if (authorized !== true) {
        return { ok: false, status: 'unauthorized', code: ADAPTER_ERROR.UNAUTHORIZED, error: '未获得真实播放授权', delivered: false };
      }
      if (!queue || typeof queue.enqueue !== 'function') {
        return { ok: false, status: 'unavailable', code: ADAPTER_ERROR.UNAVAILABLE, error: '播放队列不可用', delivered: false };
      }
      const queued = queue.enqueue({
        text,
        modality: 'DESKTOP_VOICE',
        meta: { audioKey: audio?.key || '', decisionId: decision?.id || '' },
      });
      if (!queued.ok) return { ok: false, status: 'rejected', code: ADAPTER_ERROR.SEND_FAILED, error: queued.error, delivered: false };
      let played;
      try {
        played = await withTimeout(queued.promise, timeoutMs, signal, '桌面语音播放');
      } catch (error) {
        // 超时/取消后队列里可能还在播：主动撤掉，避免“已经回退文字了，语音又响起来”。
        if (error?.code === ADAPTER_ERROR.TIMEOUT || error?.code === ADAPTER_ERROR.ABORTED) {
          try { queue.cancel(queued.id); } catch {}
        }
        return {
          ok: false,
          status: error?.code === ADAPTER_ERROR.TIMEOUT ? 'timeout' : 'cancelled',
          code: error?.code || ADAPTER_ERROR.SEND_FAILED,
          error: String(error?.message ?? error).slice(0, 200),
          delivered: false,
        };
      }
      const ok = played.status === PLAYBACK_STATUS.DONE;
      if (ok && typeof emit === 'function') {
        try { emit({ type: 'voice', text, audioKey: audio?.key || '', modality: 'DESKTOP_VOICE' }); } catch {}
      }
      return {
        ok,
        status: played.status,
        code: ok ? '' : ADAPTER_ERROR.SEND_FAILED,
        error: ok ? '' : String(played.error || played.status),
        delivered: ok,
        audioKey: audio?.key || '',
      };
    },
  };
}
