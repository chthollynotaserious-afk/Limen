// 语音播放队列（桌面端 / 本地试听）。
//
// QQ 语音消息由 QQ 客户端播放，bridge 不负责播放；但桌宠语音需要自己排队：
// - 一次只播一条，后来的排队；
// - 支持取消某条、打断当前、取消全部；
// - 播放可设超时，避免 <audio> 卡住导致队列永远不前进；
// - 每条都会产生事件，供 service 记录结果和延迟（不记录音频内容）。
//
// play(item, { signal }) 由调用方注入；返回 { ok, error } 或抛错。

export const PLAYBACK_STATUS = Object.freeze({
  QUEUED: 'queued',
  PLAYING: 'playing',
  DONE: 'done',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  TIMEOUT: 'timeout',
  INTERRUPTED: 'interrupted',
  REJECTED: 'rejected',
});

function makeId(seq) {
  return `p-${Date.now().toString(36)}-${seq}`;
}

export function createPlaybackQueue({
  play,
  timeoutMs = 30000,
  maxSize = 5,
  now = () => Date.now(),
  log = () => {},
  onEvent = () => {},
} = {}) {
  if (typeof play !== 'function') throw new Error('createPlaybackQueue 需要 play 函数');

  const queue = [];
  let active = null; // { item, controller, startedAt, abortReason }
  let seq = 0;
  let running = false;
  const waiters = new Set();
  const stats = { done: 0, failed: 0, cancelled: 0, timeout: 0, interrupted: 0, rejected: 0 };

  function emit(type, item, extra = {}) {
    try {
      onEvent({
        type,
        at: now(),
        id: item?.id || '',
        textChars: String(item?.text ?? '').length,
        status: extra.status || type,
        ...extra,
      });
    } catch (error) {
      try { log(`[playback] 事件回调异常：${error?.message ?? error}`); } catch {}
    }
  }

  function settleWaiters() {
    if (active || queue.length) return;
    for (const resolve of waiters) resolve();
    waiters.clear();
  }

  function makeTimeoutError(ms) {
    const error = new Error(`播放超时（${ms}ms）`);
    error.code = 'PLAYBACK_TIMEOUT';
    return error;
  }

  function finish(item, status, detail = {}) {
    if (status === PLAYBACK_STATUS.DONE) stats.done += 1;
    else if (status === PLAYBACK_STATUS.FAILED) stats.failed += 1;
    else if (status === PLAYBACK_STATUS.CANCELLED) stats.cancelled += 1;
    else if (status === PLAYBACK_STATUS.TIMEOUT) stats.timeout += 1;
    else if (status === PLAYBACK_STATUS.INTERRUPTED) stats.interrupted += 1;
    const result = {
      ok: status === PLAYBACK_STATUS.DONE,
      status,
      id: item.id,
      latencyMs: Math.max(0, now() - (item.startedAt || now())),
      ...detail,
    };
    emit(status, item, result);
    item.resolve(result);
  }

  async function runItem(item) {
    item.startedAt = now();
    const controller = new AbortController();
    active = { item, controller, startedAt: item.startedAt, abortReason: '' };
    emit(PLAYBACK_STATUS.PLAYING, item, { status: PLAYBACK_STATUS.PLAYING });

    let timer = null;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        const error = makeTimeoutError(timeoutMs);
        if (!controller.signal.aborted) {
          active.abortReason = PLAYBACK_STATUS.TIMEOUT;
          controller.abort(error);
        }
        reject(error);
      }, timeoutMs);
    });

    try {
      const played = await Promise.race([
        Promise.resolve().then(() => play(item, { signal: controller.signal })),
        timeout,
      ]);
      if (played && played.ok === false) throw new Error(String(played.error || '播放失败'));
      if (controller.signal.aborted) {
        const reason = active?.abortReason || PLAYBACK_STATUS.CANCELLED;
        finish(item, reason === PLAYBACK_STATUS.TIMEOUT ? PLAYBACK_STATUS.TIMEOUT : reason);
      } else {
        finish(item, PLAYBACK_STATUS.DONE);
      }
    } catch (error) {
      const reason = active?.abortReason;
      if (reason === PLAYBACK_STATUS.TIMEOUT || error?.code === 'PLAYBACK_TIMEOUT') {
        finish(item, PLAYBACK_STATUS.TIMEOUT, { error: '播放超时' });
      } else if (reason === PLAYBACK_STATUS.INTERRUPTED) {
        finish(item, PLAYBACK_STATUS.INTERRUPTED);
      } else if (reason === PLAYBACK_STATUS.CANCELLED || controller.signal.aborted) {
        finish(item, PLAYBACK_STATUS.CANCELLED);
      } else {
        finish(item, PLAYBACK_STATUS.FAILED, { error: String(error?.message ?? error).slice(0, 200) });
      }
    } finally {
      clearTimeout(timer);
      active = null;
    }
  }

  async function pump() {
    if (running) return;
    running = true;
    try {
      while (queue.length && !active) {
        const item = queue.shift();
        if (item.cancelled) {
          const status = item.cancelStatus || PLAYBACK_STATUS.CANCELLED;
          if (status === PLAYBACK_STATUS.INTERRUPTED) stats.interrupted += 1;
          else stats.cancelled += 1;
          item.resolve({ ok: false, status, id: item.id, latencyMs: 0 });
          emit(status, item, { status, queued: true });
          continue;
        }
        await runItem(item);
      }
    } finally {
      running = false;
      settleWaiters();
    }
  }

  /**
   * 入队。返回的 promise 在真正播完/失败/取消后 resolve，便于 service 等待结果。
   * 队列满时返回 { ok:false, status:'rejected' }，不会静默丢弃。
   */
  function enqueue(input = {}) {
    const text = String(input.text ?? '');
    if (queue.length >= maxSize) {
      stats.rejected += 1;
      const result = { ok: false, status: PLAYBACK_STATUS.REJECTED, id: input.id || '', error: '播放队列已满' };
      emit(PLAYBACK_STATUS.REJECTED, { ...input, text }, result);
      return { ok: false, status: PLAYBACK_STATUS.REJECTED, error: '播放队列已满', promise: Promise.resolve(result) };
    }
    const id = String(input.id || makeId(++seq));
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    const item = {
      id,
      text,
      modality: input.modality || '',
      meta: input.meta && typeof input.meta === 'object' ? input.meta : null,
      at: now(),
      resolve,
      cancelled: false,
    };
    queue.push(item);
    emit(PLAYBACK_STATUS.QUEUED, item, { status: PLAYBACK_STATUS.QUEUED, position: queue.length });
    void pump();
    return { ok: true, id, status: PLAYBACK_STATUS.QUEUED, position: queue.length, promise };
  }

  function cancel(id) {
    const wanted = String(id ?? '');
    if (!wanted) return { ok: false, error: 'id 不能为空' };
    const queued = queue.find((item) => item.id === wanted);
    if (queued) {
      // 只做标记；由 pump 统一结算，避免重复 resolve/重复统计。
      queued.cancelled = true;
      return { ok: true, status: PLAYBACK_STATUS.CANCELLED, id: wanted, queued: true };
    }
    if (active?.item.id === wanted) {
      active.abortReason = PLAYBACK_STATUS.CANCELLED;
      active.controller.abort();
      return { ok: true, status: PLAYBACK_STATUS.CANCELLED, id: wanted, queued: false };
    }
    return { ok: false, error: '没有找到这条播放任务' };
  }

  function interrupt() {
    const cancelled = [];
    for (const item of queue) {
      item.cancelled = true;
      item.cancelStatus = PLAYBACK_STATUS.INTERRUPTED;
      cancelled.push(item.id);
    }
    if (active) {
      active.abortReason = PLAYBACK_STATUS.INTERRUPTED;
      active.controller.abort();
    }
    return { ok: true, interrupted: active?.item.id || '', cleared: cancelled };
  }

  function cancelAll() {
    const cleared = [];
    for (const item of queue) {
      item.cancelled = true;
      item.cancelStatus = PLAYBACK_STATUS.CANCELLED;
      cleared.push(item.id);
    }
    if (active?.item) {
      active.abortReason = PLAYBACK_STATUS.CANCELLED;
      active.controller.abort();
    }
    return { ok: true, interrupted: active?.item.id || '', cleared };
  }

  function status() {
    return {
      active: active ? { id: active.item.id, textChars: active.item.text.length, startedAt: active.startedAt } : null,
      queued: queue.filter((item) => !item.cancelled).map((item) => ({ id: item.id, textChars: item.text.length, at: item.at })),
      stats: { ...stats },
    };
  }

  function idle() {
    return !active && queue.length === 0;
  }

  function drain() {
    if (idle()) return Promise.resolve();
    return new Promise((resolve) => {
      waiters.add(resolve);
      if (idle()) {
        waiters.delete(resolve);
        resolve();
      }
    });
  }

  return { enqueue, cancel, interrupt, cancelAll, status, idle, drain };
}
