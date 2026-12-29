// 可替换的 TTS 接口。
//
// V1 只提供：
// - Mock TTS：不依赖网络/GPU，能稳定复现“合成成功 / 合成失败 / 超时 / 取消”，
//   供 Communication Behavior Engine 的队列、回退和日志测试使用。
// - CosyVoice 适配器：薄薄包一层现有的 src/voice-tts.js（SynthesizeToFile），
//   等专属音色训练完成、并且得到真实发送授权后再启用。
//
// 所有 provider 都遵守同一接口：
//   synthesize({ text, voice, outDir, signal }) →
//     { ok:true, text, provider, audio:{ key, path, durationMs, bytes, format } } |
//     { ok:false, error, code }
// 绝不把音频正文写进日志或返回值以外的位置。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const TTS_ERROR = Object.freeze({
  DISABLED: 'TTS_DISABLED',
  EMPTY_TEXT: 'TTS_EMPTY_TEXT',
  ABORTED: 'TTS_ABORTED',
  TIMEOUT: 'TTS_TIMEOUT',
  SYNTHESIS_FAILED: 'TTS_SYNTHESIS_FAILED',
});

function abortError() {
  const error = new Error('TTS 已取消');
  error.code = TTS_ERROR.ABORTED;
  return error;
}

function timeoutError(ms) {
  const error = new Error(`TTS 超时（${ms}ms）`);
  error.code = TTS_ERROR.TIMEOUT;
  return error;
}

function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    function onAbort() { cleanup(); reject(abortError()); }
    function cleanup() {
      clearTimeout(timer);
      try { signal?.removeEventListener('abort', onAbort); } catch {}
    }
    if (signal?.aborted) { cleanup(); reject(abortError()); return; }
    try { signal?.addEventListener('abort', onAbort, { once: true }); } catch {}
  });
}

function safeKey(text, extra = '') {
  return crypto.createHash('sha1').update(`${extra}\u0000${text}`).digest('hex').slice(0, 32);
}

/** 生成 8kHz/16bit/单声道、时长约 durationMs 的静音 wav，只用于测试与试听占位。 */
export function buildSilentWav({ durationMs = 300, sampleRate = 8000 } = {}) {
  const samples = Math.max(1, Math.round(sampleRate * (durationMs / 1000)));
  const dataBytes = samples * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  return buffer;
}

/**
 * Mock TTS。
 * @param {object} [opts]
 * @param {boolean|((text:string)=>boolean)} [opts.fail] 固定失败或按内容失败
 * @param {number} [opts.delayMs] 模拟合成耗时（可被 signal 打断）
 * @param {number} [opts.timeoutMs] 模拟合成超时（返回 TIMEOUT）
 * @param {number} [opts.durationMs] 生成的音频时长
 * @param {string} [opts.outDir] 落盘目录；不传则只返回内存 bytes
 */
export function createMockTtsProvider({
  fail = false, delayMs = 0, timeoutMs = 0, durationMs = 300, outDir = null, name = 'mock',
} = {}) {
  return {
    name,
    enabled: true,
    async synthesize({ text = '', voice = '', signal = null } = {}) {
      const spoken = String(text ?? '').trim();
      if (!spoken) return { ok: false, code: TTS_ERROR.EMPTY_TEXT, error: '没有可念的内容', provider: name };
      if (timeoutMs > 0) {
        return { ok: false, code: TTS_ERROR.TIMEOUT, error: `TTS 超时（${timeoutMs}ms）`, provider: name };
      }
      try {
        await sleep(delayMs, signal);
      } catch (error) {
        return { ok: false, code: error.code || TTS_ERROR.ABORTED, error: error.message, provider: name };
      }
      if (signal?.aborted) return { ok: false, code: TTS_ERROR.ABORTED, error: 'TTS 已取消', provider: name };
      const shouldFail = typeof fail === 'function' ? fail(spoken) : fail === true;
      if (shouldFail) return { ok: false, code: TTS_ERROR.SYNTHESIS_FAILED, error: 'Mock TTS 合成失败', provider: name };

      const wav = buildSilentWav({ durationMs });
      const key = safeKey(spoken, `mock:${voice}`);
      const result = { ok: true, provider: name, text: spoken, audio: { key, durationMs, bytes: wav.length, format: 'wav' } };
      if (outDir) {
        try {
          fs.mkdirSync(outDir, { recursive: true });
          const file = path.join(outDir, `${key}.wav`);
          fs.writeFileSync(file, wav);
          result.audio.path = file;
        } catch (error) {
          return { ok: false, code: TTS_ERROR.SYNTHESIS_FAILED, error: `写 mock 音频失败：${error?.message ?? error}`, provider: name };
        }
      }
      return result;
    },
  };
}

/**
 * CosyVoice 适配器（真实 TTS）。默认 enabled:false，只有显式注入依赖并打开开关才工作。
 * 不在这里发 QQ 消息，也不做播放；只负责 text → wav。
 *
 * @param {object} opts
 * @param {Function} opts.synthesizeImpl 兼容 src/voice-tts.js 的 synthesizeToFile
 */
export function createCosyVoiceTtsProvider({
  synthesizeImpl,
  baseUrl,
  character = '',
  timeoutMs = 60000,
  cacheVersion = 0,
  outDir,
  enabled = false,
  name = 'cosyvoice',
} = {}) {
  return {
    name,
    enabled: enabled === true && typeof synthesizeImpl === 'function' && Boolean(outDir),
    async synthesize({ text = '', voice = '', signal = null } = {}) {
      const spoken = String(text ?? '').trim();
      if (!spoken) return { ok: false, code: TTS_ERROR.EMPTY_TEXT, error: '没有可念的内容', provider: name };
      if (signal?.aborted) return { ok: false, code: TTS_ERROR.ABORTED, error: 'TTS 已取消', provider: name };
      try {
        const result = await synthesizeImpl({
          text: spoken,
          character: String(voice || character || ''),
          baseUrl,
          timeoutMs,
          cacheVersion,
          outDir,
        });
        const key = path.basename(String(result?.path ?? ''), '.wav');
        if (!key) throw new Error('TTS 没有返回音频文件');
        return {
          ok: true,
          provider: name,
          text: spoken,
          audio: {
            key,
            path: result.path,
            durationMs: Number(result.durationMs) || 0,
            bytes: 0,
            format: 'wav',
            cached: result.cached === true,
          },
        };
      } catch (error) {
        const message = String(error?.message ?? error).slice(0, 200);
        const code = /超时|timeout/i.test(message) ? TTS_ERROR.TIMEOUT : TTS_ERROR.SYNTHESIS_FAILED;
        return { ok: false, code, error: message, provider: name };
      }
    },
  };
}

/** 按名字取 provider；未知名字返回 null，由 service 统一记录错误。 */
export function createTtsRouter({ providers = {}, fallback = null } = {}) {
  const map = new Map(Object.entries(providers).filter(([, provider]) => provider && typeof provider.synthesize === 'function'));
  if (fallback && typeof fallback.synthesize === 'function') map.set(fallback.name || 'fallback', fallback);
  return {
    list() { return [...map.keys()]; },
    get(name) { return map.get(String(name ?? '')) || null; },
    async synthesize({ provider, ...rest } = {}) {
      const target = map.get(String(provider ?? '')) || null;
      if (!target) {
        return { ok: false, code: TTS_ERROR.DISABLED, error: `TTS provider 不可用：${provider || '(空)'}`, provider: String(provider || '') };
      }
      if (target.enabled === false) {
        return { ok: false, code: TTS_ERROR.DISABLED, error: `TTS provider 未启用：${target.name}`, provider: target.name };
      }
      return target.synthesize(rest);
    },
  };
}

export function ttsError(ms) {
  return timeoutError(ms);
}
