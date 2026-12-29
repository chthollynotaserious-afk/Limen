import { VALID_INBOUND_PHASES, VALID_OUTBOUND_PHASES } from './registry.mjs';
import { runIsolated } from './isolation.mjs';

export function createDispatch({registry, records, nextToken, log}) {
  const {routes, ownerCommands, helpSections, mcpTools, promptHooks,
    inboundHooks, outboundHooks, sessionHooks, mediaHooks, perceptionHooks, solvers, roomHooks, silenceHooks, statusHooks} = registry;

  function active(entry) {
    const rec=records.get(entry.pluginId);
    if (rec?.state!=='active' || rec.scope.signal!==entry.signal || entry.signal.aborted) return null;
    return rec;
  }
  function live(entry,request) {
    return request?.signal ? AbortSignal.any([entry.signal,request.signal]) : entry.signal;
  }

  // A callback may retain the original command after its timeout. Limit
  // outbound effects to the invocation that received the request.
  function scoped(ctx,signal) {
    const result = {...ctx,signal};
    for (const key of ['claim','sendOwner','sendToQQ','sendImageV2','sendFile','sendVoice','sendJson']) {
      if (typeof ctx[key] === 'function') result[key] = (...args) => {
        if (signal.aborted) return false;
        return ctx[key](...args);
      };
    }
    return result;
  }

  async function handleHttpRoute(request, shared = {}) {
    const { req, url, sendJson } = request;
    const method = String(req.method ?? 'GET').toUpperCase();
    const matched = routes.find((r) => r.method === method && r.path === url.pathname);
    if (!matched) return nextToken;

    const rec = active(matched);
    if (!rec) return nextToken;

    // 强制执行路由级鉴权，插件无法绕过
    if (matched.auth === 'owner') {
      if (typeof shared.ownerRouteAuth !== 'function') {
        sendJson({ ok: false, error: '宿主缺少 ownerRouteAuth 鉴权器（fail-closed）' }, 403);
        return;
      }
      const auth = shared.ownerRouteAuth(req);
      if (auth?.ok!==true) {
        sendJson(auth ?? { ok: false, error: '未授权' }, 403);
        return;
      }
    } else if (matched.auth === 'console') {
      if (req.headers?.['x-agent-token']!==undefined || req.headers?.['x-agent-call']!==undefined ||
          typeof shared.consoleRouteAuth!=='function' || shared.consoleRouteAuth(req)?.ok!==true) {
        sendJson({ ok: false, code: 'CONSOLE_ONLY', error: '该接口仅控制台可用' }, 403);
        return;
      }
    }

    const res = await runIsolated({
      signal: live(matched,request),
      pluginId: matched.pluginId,
      phase: 'route',
      fn: signal => matched.handler(scoped(request,signal)),
      timeoutMs: matched.timeoutMs,
      log,
      onError: () => { rec.faults += 1; },
    });

    if (!res.ok) {
      if (!request.res?.headersSent) {
        sendJson({
          ok: false,
          code: 'PLUGIN_ROUTE_ERROR',
          error: `插件 "${matched.pluginId}" 处理请求失败（已隔离）`,
        }, res.timedOut ? 504 : 500);
      }
    }
  }

  async function handleOwnerCommand(cmdCtx,onlyPlugin) {
    if (cmdCtx?.isOwner !== true || (cmdCtx.kind && cmdCtx.kind!=='private')) return { handled:false };
    const text = String(cmdCtx?.text ?? '').trim();
    if (!text) return { handled: false };
    for (const cmd of [...ownerCommands]) {
      if (onlyPlugin && cmd.pluginId!==onlyPlugin) continue;
      const rec = active(cmd);
      if (!rec) continue;
      const matched = await runIsolated({
        signal: live(cmd,cmdCtx),
        pluginId: cmd.pluginId,
        phase: 'command',
        fn: async signal => Boolean(await cmd.match(text, scoped(cmdCtx,signal))),
        timeoutMs: cmd.timeoutMs,
        log,
        fallback: false,
        onError: () => { rec.faults += 1; },
      });
      if (!matched.ok || !matched.value) continue;
      if (!active(cmd) || cmdCtx.signal?.aborted) return {handled:true,ok:false};

      const handled = await runIsolated({
        signal: live(cmd,cmdCtx),
        pluginId: cmd.pluginId,
        phase: 'command',
        fn: signal => cmd.handler(scoped(cmdCtx,signal)),
        timeoutMs: cmd.timeoutMs,
        log,
        fallback: { handled: true, error: '插件命令执行失败（已隔离）' },
        onError: () => { rec.faults += 1; },
      });
      return {
        handled: true,
        pluginId: cmd.pluginId,
        ok: handled.ok,
        result: handled.value,
      };
    }
    return { handled: false };
  }

  function getHelpSections() {
    return helpSections
      .filter((s) => records.get(s.pluginId)?.state === 'active')
      .map((s) => ({ pluginId: s.pluginId, title: s.title, lines: [...s.lines] }));
  }

  async function runPromptHooks(promptCtx) {
    const snippets = [];
    for (const hook of [...promptHooks]) {
      const rec = active(hook);
      if (!rec) continue;
      const res = await runIsolated({
        signal: live(hook,promptCtx),
        pluginId: hook.pluginId,
        phase: 'promptHook',
        fn: signal => hook.fn(scoped(promptCtx,signal)),
        timeoutMs: hook.timeoutMs,
        log,
        fallback: '',
        onError: () => { rec.faults += 1; },
      });
      if (active(hook) && res.ok && typeof res.value === 'string' && res.value.trim()) {
        snippets.push({pluginId:hook.pluginId,text:res.value.trim(),...(hook.reference?{reference:true}:{})});
      }
    }
    return snippets;
  }

  // The runtime captures subscriptions before generation. Old and replacement
  // instances cannot receive one another's in-flight events.
  function captureSession(event) {
    const hooks=sessionHooks.filter(h=>h.event===event && active(h));
    return async (data,signal)=>{
      for (const hook of hooks) {
        const rec=active(hook);
        if (!rec || signal?.aborted) continue;
        if (event==='room' && !rec.config.targets?.includes?.(data.key)) continue;
        await runIsolated({pluginId:hook.pluginId,phase:'session',timeoutMs:hook.timeoutMs,
          signal:live(hook,{signal}),log,onError:()=>rec.faults++,
          fn:current=>hook.handler(Object.freeze({...structuredClone(data),signal:current}))});
      }
    };
  }

  function roomWindow(key) {
    const hook=roomHooks[0],rec=hook && active(hook);
    if (!rec||!hook.window||!rec.config.targets?.includes(key)) return;
    const policy=readSync({fn:hook.window},key);
    const ms=policy?.ms;
    if (Number.isInteger(ms)&&ms>=1000&&ms<=30000) {
      const signal=AbortSignal.any([hook.signal,policy.signal]);
      signal.throwIfAborted();
      return {ms,signal};
    }
  }

  function roomSpeech(key,action,mentioned=false) {
    const hook=roomHooks[0],rec=hook && active(hook);
    if (!rec || !hook.outbound || !rec.config.targets?.includes(key)) return true;
    try {return readSync({fn:hook.outbound},key,action,mentioned)===true;}
    catch {rec.faults++;log('ROOM_POLICY_FAILED');return false;}
  }
  async function roomPolicy(input,signal) {
    const hook=roomHooks[0],rec=hook && active(hook);
    if (!rec || !rec.config.targets?.includes(input.key)) return;
    const result=await runIsolated({pluginId:hook.pluginId,phase:'room',timeoutMs:hook.timeoutMs,
      signal:live(hook,{signal}),log,onError:()=>rec.faults++,
      fn:current=>hook.handler({...structuredClone(input),signal:current})});
    if (!active(hook) || result.value?.respond!==true || typeof result.value.hint!=='string') return {respond:false};
    return {respond:true,hint:result.value.hint.slice(0,4000),
      alternate:input.key.startsWith('private:')&&result.value.alternate===true,
      initial:typeof result.value.initial==='string'?result.value.initial.slice(0,1200):undefined,
      guide:typeof result.value.guide==='string'?result.value.guide.slice(0,500):undefined,
      allowed:()=>!!active(hook) && roomSpeech(input.key,'reply',input.mentioned)};
  }

  async function solveOwner(request) {
    const hook=solvers[0],rec=hook && active(hook);
    if (!rec || request.isOwner!==true || request.surface==='tools') return null;
    const result=await runIsolated({pluginId:hook.pluginId,phase:'solve',timeoutMs:hook.timeoutMs,
      signal:live(hook,request),log,onError:()=>rec.faults++,
      fn:signal=>hook.handler({text:request.text,surface:request.surface,signal})});
    if (!result.ok || !active(hook)) return {failed:true};
    if (!result.value) return null;
    return typeof result.value==='string'?{text:result.value.slice(0,5000)}:{failed:true};
  }

  async function perceive(request) {
    const hook=perceptionHooks[0];
    const rec=hook && active(hook);
    if (!rec || (!request.isOwner && !rec.config.targets?.includes(request.key))) return null;
    const result=await runIsolated({pluginId:hook.pluginId,phase:'perceive',timeoutMs:hook.timeoutMs,
      signal:live(hook,request),log,onError:()=>rec.faults++,
      fn:signal=>hook.handler({...request,signal})});
    if (!active(hook)) return null;
    if (!result.ok || !result.value) return {failed:true};
    return result.value;
  }

  async function replyMedia(request) {
    if (!request.isOwner || request.inline) return;
    for (const hook of [...mediaHooks]) {
      const rec=active(hook);
      if (!rec) continue;
      const result=await runIsolated({pluginId:hook.pluginId,phase:'media',timeoutMs:hook.timeoutMs,
        signal:live(hook,request),log,onError:()=>rec.faults++,
        fn:signal=>hook.handler({...request,signal})});
      if (active(hook) && result.ok && result.value) return result.value;
    }
  }

  async function runInboundHooks(phase, inboundCtx) {
    if (!VALID_INBOUND_PHASES.has(phase)) return { handled: false };
    for (const hook of [...inboundHooks]) {
      if (hook.phase !== phase) continue;
      const rec = active(hook);
      if (!rec) continue;
      if (inboundCtx?.attachments?.length && (!rec.granted.has('inbound:media') ||
          (!rec.granted.has('inbound:peer') && isConversationSilenced(inboundCtx.key)))) continue;
      if (!inboundCtx?.isOwner && (!rec.granted.has('inbound:peer') || inboundCtx?.kind!=='private')) continue;
      const res = await runIsolated({
        signal: live(hook,inboundCtx),
        pluginId: hook.pluginId,
        phase: `inbound:${phase}`,
        fn: signal => hook.handler(scoped(inboundCtx,signal)),
        timeoutMs: hook.timeoutMs,
        log,
        fallback: { handled: false },
        onError: () => { rec.faults += 1; },
      });
      if (!res.ok) return { handled:true, ok:false, pluginId:hook.pluginId };
      if (res.ok && (res.value === true || res.value?.handled === true)) {
        return { handled: true, pluginId: hook.pluginId, result: res.value };
      }
    }
    return { handled: false };
  }

  async function runOutboundHooks(phase, outboundCtx = {}) {
    const originalText = typeof outboundCtx?.text === 'string'
      ? outboundCtx.text
      : String(outboundCtx?.text ?? '');
    if (!VALID_OUTBOUND_PHASES.has(phase)) {
      return { text: originalText, changed: false, ownerNotices: [] };
    }
    let currentText = originalText;
    let changed = false;
    const ownerNotices = [];
    for (const hook of [...outboundHooks]) {
      if (hook.phase !== phase) continue;
      const rec = active(hook);
      if (!rec) continue;
      const res = await runIsolated({
        signal: live(hook,outboundCtx),
        pluginId: hook.pluginId,
        phase: `outbound:${phase}`,
        fn: signal => hook.handler({ ...outboundCtx, text: currentText, signal }),
        timeoutMs: hook.timeoutMs,
        log,
        fallback: null,
        onError: () => { rec.faults += 1; },
      });
      if (!active(hook) || !res.ok || !res.value) continue;
      if (typeof res.value === 'string') {
        if (res.value.trim() && res.value !== currentText) {
          currentText = res.value;
          changed = true;
        }
        continue;
      }
      if (typeof res.value === 'object') {
        if (typeof res.value.text === 'string' && res.value.text.trim() && res.value.text !== currentText) {
          currentText = res.value.text;
          changed = true;
        }
        if (res.value.notifyOwner && typeof res.value.ownerNotice === 'string' && res.value.ownerNotice.trim()) {
          ownerNotices.push({
            pluginId: hook.pluginId,
            ownerNotice: res.value.ownerNotice,
            category: res.value.category ?? null,
            mode: res.value.mode ?? null,
          });
        }
      }
    }
    if (!currentText || !currentText.trim()) {
      return { text: originalText, changed: false, ownerNotices };
    }
    return { text: currentText, changed, ownerNotices };
  }

  function readSync(hook,...args) {
    const value=hook.fn(...args);
    if (typeof value?.then==='function') {
      Promise.resolve(value).catch(()=>{});
      throw new Error('ASYNC_STATUS_HOOK');
    }
    return value;
  }

  function isConversationSilenced(key) {
    for (const hook of [...silenceHooks]) {
      const rec = active(hook);
      if (!rec) continue;
      try {
        if (readSync(hook,key) === true) return true;
      } catch (error) {
        rec.faults += 1;
        log('SILENCE_HOOK_FAILED');
        return true;
      }
    }
    return false;
  }

  function getStatusHook(key) {
    const hook = statusHooks.find((h) => h.key === key);
    if (!hook) return undefined;
    const rec = active(hook);
    if (!rec) return undefined;
    try {
      return readSync(hook);
    } catch (error) {
      rec.faults += 1;
      log('STATUS_HOOK_FAILED');
      return undefined;
    }
  }

  function getStatusHooks() {
    const out = Object.create(null);
    for (const hook of statusHooks) {
      const rec = active(hook);
      if (!rec) continue;
      try {
        out[hook.key] = readSync(hook);
      } catch (error) {
        rec.faults += 1;
        log('STATUS_HOOK_FAILED');
      }
    }
    return out;
  }

  function listMcpTools() {
    return mcpTools
      .filter((t) => records.get(t.pluginId)?.state === 'active')
      .map((t) => structuredClone(t));
  }


  return {
    listRoutes: () => routes.filter(r => records.get(r.pluginId)?.state === 'active')
      .map(({ pluginId, method, path, auth }) => ({ pluginId, method, path, auth })),
    solveOwner,roomWindow,roomSpeech,roomPolicy,perceive,replyMedia,captureSession,handleHttpRoute, handleOwnerCommand, runInboundHooks, runOutboundHooks,
    isConversationSilenced, getStatusHook, getStatusHooks, getHelpSections,
    runPromptHooks, listMcpTools,
  };
}
