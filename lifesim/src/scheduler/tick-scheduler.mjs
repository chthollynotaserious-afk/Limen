export function createTickScheduler({ controller, intervalMs = 60_000, offline = false, onTick = null, onError = null } = {}) {
  if (!controller) throw new Error('createTickScheduler requires controller');
  let timer = null;
  let weatherTask = null;

  function tick() {
    if (!offline && !weatherTask && typeof controller.refreshWeather === 'function') {
      weatherTask = Promise.resolve().then(() => controller.refreshWeather()).catch((err) => {
        if (typeof onError === 'function') onError(err);
      }).finally(() => { weatherTask = null; });
    }
    try {
      const res = controller.reconcile();
      if (typeof onTick === 'function') onTick(res);
      return res;
    } catch (err) {
      if (typeof onError === 'function') onError(err);
      else throw err;
      return null;
    }
  }

  function start({ runImmediately = true, unref = false } = {}) {
    if (timer) return;
    if (runImmediately) tick();
    timer = setInterval(tick, intervalMs);
    if (unref && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    return weatherTask;
  }

  return {
    tick,
    start,
    stop,
  };
}
