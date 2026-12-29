const VALID_ROUTE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const VALID_ROUTE_AUTH = new Set(['owner', 'console']);
const VALID_INBOUND_PHASES = new Set(['command', 'relay', 'file']);
const VALID_OUTBOUND_PHASES = new Set(['reply', 'shadow', 'send']);

export function createRegistry(records) {
  const routes = [];
  const ownerCommands = [];
  const helpSections = [];
  const mcpTools = [];
  const promptHooks = [];
  const inboundHooks = [];
  const outboundHooks = [];
  const sessionHooks = [];
  const mediaHooks = [];
  const perceptionHooks = [];
  const solvers=[];
  const roomHooks=[];
  const silenceHooks = [];
  const statusHooks = [];
  function purgePluginRegistrations(pluginId) {
    for (const arr of [routes, ownerCommands, helpSections, mcpTools, promptHooks, inboundHooks, outboundHooks, sessionHooks, mediaHooks, perceptionHooks, solvers, roomHooks, silenceHooks, statusHooks]) {
      for (let i = arr.length - 1; i >= 0; i -= 1) {
        if (arr[i].pluginId === pluginId) arr.splice(i, 1);
      }
    }
  }

  function bind(ctx, manifest, grantedCaps, timeouts) {
    const pluginId = manifest.id;
    if (grantedCaps.has('http:routes')) {
      ctx.registerRoute = (routeSpec) => {
        const method = String(routeSpec?.method ?? '').toUpperCase();
        const routePath = String(routeSpec?.path ?? '').trim();
        const auth = String(routeSpec?.auth ?? 'console').trim();
        if (!VALID_ROUTE_METHODS.has(method)) {
          throw new Error(`非法路由方法：${method}`);
        }
        if (!/^\/api\/[A-Za-z0-9_/-]+$/.test(routePath)) {
          throw new Error(`插件路由必须以 /api/ 开头：${routePath}`);
        }
        if (!VALID_ROUTE_AUTH.has(auth)) {
          throw new Error(`插件路由 auth 必须是 owner 或 console（禁止无鉴权路由）：${auth}`);
        }
        if (typeof routeSpec?.handler !== 'function') {
          throw new Error(`插件路由缺少 handler：${method} ${routePath}`);
        }
        if (routes.some((r) => r.method === method && r.path === routePath)) {
          throw new Error(`路由冲突：${method} ${routePath}`);
        }
        routes.push({
          pluginId, signal:ctx.signal,
          method,
          path: routePath,
          auth,
          handler: routeSpec.handler,
          timeoutMs: routeSpec.timeoutMs ?? manifest.timeouts?.route ?? timeouts.route,
        });
      };
    }

    if (grantedCaps.has('commands:owner')) {
      ctx.registerOwnerCommand = (cmdSpec) => {
        if (!cmdSpec || typeof cmdSpec.match !== 'function' || typeof cmdSpec.handler !== 'function') {
          throw new Error('owner command 必须提供 match(text) 与 handler(ctx)');
        }
        if (cmdSpec.name && ownerCommands.some(c=>c.name===String(cmdSpec.name))) {
          throw new Error('DUPLICATE_COMMAND');
        }
        ownerCommands.push({
          pluginId, signal:ctx.signal,
          name: String(cmdSpec.name ?? 'unnamed'),
          match: cmdSpec.match,
          handler: cmdSpec.handler,
          timeoutMs: cmdSpec.timeoutMs ?? manifest.timeouts?.command ?? timeouts.command,
        });
      };
    }

    if (grantedCaps.has('help:section')) {
      ctx.registerHelpSection = (sectionSpec) => {
        if (!sectionSpec || typeof sectionSpec.title !== 'string' || !Array.isArray(sectionSpec.lines)) {
          throw new Error('help section 必须提供 title 与 lines 数组');
        }
        helpSections.push({
          pluginId, signal:ctx.signal,
          title: sectionSpec.title,
          lines: sectionSpec.lines.map((l) => String(l)),
        });
      };
    }

    if (grantedCaps.has('mcp:tools')) {
      ctx.registerMcpTool = (toolSpec) => {
        if (!toolSpec || typeof toolSpec.name !== 'string' || !toolSpec.name.trim()) {
          throw new Error('MCP tool 声明必须提供 name');
        }
        if (mcpTools.some(t => t.name === toolSpec.name)) throw new Error('DUPLICATE_TOOL');
        mcpTools.push({
          ...structuredClone(toolSpec),
          pluginId,
        });
      };
    }

    if (grantedCaps.has('prompt:hook')) {
      ctx.registerPromptHook = (fn, opts = {}) => {
        if (typeof fn !== 'function') {
          throw new Error('promptHook 必须是函数');
        }
        promptHooks.push({
          pluginId, signal:ctx.signal,
          fn,reference:opts.reference===true,
          timeoutMs: opts.timeoutMs ?? manifest.timeouts?.promptHook ?? timeouts.promptHook,
        });
      };
    }

    if (grantedCaps.has('inbound:hook')) {
      ctx.registerInboundHook = (hookSpec) => {
        const phase = String(hookSpec?.phase ?? '').trim();
        if (!VALID_INBOUND_PHASES.has(phase)) {
          throw new Error(`非法 inboundHook phase（仅支持 command/relay/file）：${phase}`);
        }
        if (typeof hookSpec?.handler !== 'function') {
          throw new Error(`inboundHook 缺少 handler：${phase}`);
        }
        inboundHooks.push({
          pluginId, signal:ctx.signal,
          name: String(hookSpec.name ?? phase),
          phase,
          handler: hookSpec.handler,
          timeoutMs: hookSpec.timeoutMs ?? manifest.timeouts?.inbound ?? manifest.timeouts?.command ?? timeouts.command,
        });
      };
    }

    if (grantedCaps.has('outbound:transform')) {
      ctx.registerOutboundHook = (hookSpec) => {
        const spec = typeof hookSpec === 'function' ? { phase: 'send', handler: hookSpec } : hookSpec;
        const phase = String(spec?.phase ?? 'send').trim();
        if (!VALID_OUTBOUND_PHASES.has(phase)) {
          throw new Error(`非法 outboundHook phase（仅支持 reply/shadow/send）：${phase}`);
        }
        if (typeof spec?.handler !== 'function') {
          throw new Error(`outboundHook 缺少 handler：${phase}`);
        }
        outboundHooks.push({
          pluginId, signal:ctx.signal,
          name: String(spec.name ?? phase),
          phase,
          handler: spec.handler,
          timeoutMs: spec.timeoutMs ?? manifest.timeouts?.outbound ?? timeouts.outbound,
        });
      };
    }

    if (grantedCaps.has('media:read')) {
      ctx.registerPerception=handler=>{
        if (typeof handler!=='function' || perceptionHooks.length) throw Error('INVALID_PERCEPTION');
        perceptionHooks.push({pluginId,signal:ctx.signal,handler,timeoutMs:manifest.timeouts?.perceive??90000});
      };
    }

    if (grantedCaps.has('reply:media')) {
      ctx.registerReplyMedia=handler=>{
        if (typeof handler!=='function') throw Error('INVALID_MEDIA_HOOK');
        mediaHooks.push({pluginId,signal:ctx.signal,handler,timeoutMs:manifest.timeouts?.media??190000});
      };
    }

    if (grantedCaps.has('answer:owner')) {
      ctx.registerOwnerSolver=handler=>{
        if (typeof handler!=='function' || solvers.length) throw Error('OWNER_SOLVER_DENIED');
        solvers.push({pluginId,signal:ctx.signal,handler,timeoutMs:manifest.timeouts?.solve??90000});
      };
    }
    if (grantedCaps.has('session:rooms')) {
      ctx.registerRoomPolicy=(handler,outbound,window)=>{
        if (typeof handler!=='function' || (outbound!==undefined&&typeof outbound!=='function') || (window!==undefined&&typeof window!=='function') || roomHooks.length) throw Error('ROOM_POLICY_DENIED');
        roomHooks.push({pluginId,signal:ctx.signal,handler,outbound,window,timeoutMs:manifest.timeouts?.session??1800});
      };
    }
    if (grantedCaps.has('session:owner') || grantedCaps.has('session:rooms')) {
      ctx.registerSessionHook=(event,handler)=>{
        const capability=event==='room'?'session:rooms':'session:owner';
        if (!['confirmed','forgotten','room'].includes(event) ||
            !grantedCaps.has(capability) || typeof handler!=='function') throw Error('INVALID_SESSION_HOOK');
        sessionHooks.push({pluginId,signal:ctx.signal,event,handler,
          timeoutMs:manifest.timeouts?.session ?? timeouts.session ?? 1500});
      };
    }

    if (grantedCaps.has('status:hook')) {
      ctx.registerSilenceHook = (fn) => {
        if (typeof fn !== 'function') {
          throw new Error('silenceHook 必须是函数');
        }
        silenceHooks.push({ pluginId, signal:ctx.signal, fn });
      };
      ctx.registerStatusHook = (key, fn) => {
        const cleanKey = String(key ?? '').trim();
        if (!cleanKey) throw new Error('statusHook 必须提供非空 key');
        if (typeof fn !== 'function') throw new Error('statusHook 必须是函数');
        if (statusHooks.some((h) => h.key === cleanKey)) {
          throw new Error(`statusHook 键冲突：${cleanKey}`);
        }
        statusHooks.push({ pluginId, signal:ctx.signal, key: cleanKey, fn });
      };
    }

    // Old callbacks must not register into the next activation.
    for (const name of Object.keys(ctx).filter(k => k.startsWith('register'))) {
      const register = ctx[name];
      ctx[name] = (...args) => {
        ctx.signal.throwIfAborted();
        if (!['creating','ready','starting'].includes(records.get(pluginId)?.state)) {
          throw new Error('REGISTRATION_CLOSED');
        }
        return register(...args);
      };
    }
  }
  return {bind, purge:purgePluginRegistrations, routes, ownerCommands, helpSections,
    mcpTools, promptHooks, inboundHooks, outboundHooks, sessionHooks, mediaHooks, perceptionHooks, solvers, roomHooks, silenceHooks, statusHooks};
}

export { VALID_INBOUND_PHASES, VALID_OUTBOUND_PHASES };
