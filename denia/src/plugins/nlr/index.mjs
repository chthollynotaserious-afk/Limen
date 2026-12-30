/**
 * 出站自然语言润色与安全网（nlr）标准插件入口。
 *
 * 职责：
 *   - 按需加载润色器与安全检查；
 *   - 注册回复、观测与发送三个阶段的钩子；
 *   - 故障隔离：NLR / safetyNet 任何异常均严格回退原句，绝不阻断发送；
 *   - 异步消费：outboundShadow 异步执行并显式消费 Promise/拒绝，绝不阻塞发送链或触发 unhandledRejection。
 */
import {createTasteRerank} from './src/taste-rerank.mjs';
import {loopback} from '../../model.mjs';
import { createNLR } from './src/index.mjs';
import { createSafetyNet } from './src/safety-net.mjs';
import { evaluateOutboundShadow } from './src/outbound-shadow.mjs';

function resolveService(rawService) {
  if (typeof rawService === 'function') return rawService() || {};
  return rawService && typeof rawService === 'object' ? rawService : {};
}

export function createPlugin(ctx) {
  const cfg = ctx.config;
  const svc = resolveService(ctx.service);
  if (cfg.useRouter && cfg.api?.baseUrl) throw Error('AMBIGUOUS_REFINEMENT_ROUTE');
  const createNLRImpl = typeof svc.createNLR === 'function' ? svc.createNLR : createNLR;
  const createSafetyNetImpl = typeof svc.createSafetyNet === 'function' ? svc.createSafetyNet : createSafetyNet;
  const evaluateShadowImpl = typeof svc.evaluateOutboundShadow === 'function'
    ? svc.evaluateOutboundShadow
    : evaluateOutboundShadow;

  const localPath=path=>ctx.state.resolvePath(path);
  const defaultLogDir = localPath('logs');
  const logPath=path=>path?localPath(path):defaultLogDir;
  const detector = cfg.detector?.rulesPath
    ? {...cfg.detector,rulesPath:localPath(cfg.detector.rulesPath)}:cfg.detector;
  const prompt = cfg.prompt?.path ? {...cfg.prompt,path:localPath(cfg.prompt.path)}:cfg.prompt;
  const distill = cfg.distill?.enabled
    ? {...cfg.distill,dir:localPath(cfg.distill.dir||'distill-inbox')}:cfg.distill;

  if (cfg.ranker && (!svc.rankFetch || cfg.outboundActive?.enabled)) throw Error('INCOMPATIBLE_RANKER');
  const ranker = cfg.ranker && (()=>{
    const url = new URL(loopback(cfg.ranker.endpoint,'http:'));
    return createTasteRerank({
      env:{}, fetchImpl:svc.rankFetch,
      overrides:{tasteRerank:{
        enabled:true, mode:cfg.mode==='active'?'active':'shadow',
        log:{enabled:false},
        reranker:{baseUrl:url.origin,path:url.pathname,timeoutMs:cfg.ranker.timeoutMs??4500,
          marginThreshold:cfg.ranker.marginThreshold??0.2},
      }},
    });
  })();

  let _nlrEngine = null;
  let _safetyNet = null;

  function buildNlrOverrides() {
    return {
      ...cfg,
      ...(detector && {detector}), ...(prompt && {prompt}), ...(distill && {distill}),
      log: {
        enabled: true,
        storeText: false,
        ...(cfg.log ?? {}),
        dir: logPath(cfg.log?.dir),
      },
    };
  }

  function buildSafetyOverrides() {
    const sCfg = cfg.safetyNet ?? {};
    return {
      ...sCfg,
      log: {
        enabled: true,
        ...(sCfg.log ?? {}),
        dir: logPath(sCfg.log?.dir),
      },
    };
  }

  function getNlrEngine() {
    if (!_nlrEngine) {
      _nlrEngine = createNLRImpl({
        overrides: buildNlrOverrides(),
        generate:cfg.useRouter?svc.generate:undefined,
        ...(svc.fetchImpl ? { fetchImpl: svc.fetchImpl } : {}),
        ...(svc.logger ? { logger: svc.logger } : {}),
      });
    }
    return _nlrEngine;
  }

  function getSafetyNet() {
    if (!_safetyNet) {
      _safetyNet = createSafetyNetImpl({
        overrides: buildSafetyOverrides(),
        ...(svc.safetyLogger ? { logger: svc.safetyLogger } : {}),
      });
    }
    return _safetyNet;
  }

  // 在主人回合完成后润色。
  async function handleReply(outCtx = {}) {
    const original = typeof outCtx.text === 'string' ? outCtx.text : String(outCtx.text ?? '');
    if (!original.trim()) return { text: original, changed: false };
    try {
      const res = await getNlrEngine().refine(original, {
        scene: outCtx.scene || 'daily',userMessage:outCtx.userMessage,
        requestId: outCtx.requestId ?? null,
      });
      if (ranker && res?.candidateFinal && res.candidateFinal!==original) {
        // Send only this turn and the two already validated candidates, never history.
        const result=await ranker.rerank({
          messages:[{role:'user',content:String(outCtx.userMessage??'').slice(0,2000)}],
          candidates:[{id:'c0',text:original},{id:'c1',text:res.candidateFinal}],
          c0Text:original,scene:outCtx.scene||'daily',
        });
        if (res.changed && result.flipped && result.text===res.candidateFinal) {
          return {text:result.text,changed:true};
        }
        return {text:original,changed:false};
      }
      if (typeof res?.text === 'string' && res.text.trim()) {
        return { text: res.text, changed: Boolean(res.changed) };
      }
      return { text: original, changed: false };
    } catch (e) {
      ctx.log('[nlr/reply] err fallback:', e?.message ?? e);
      return { text: original, changed: false };
    }
  }

  // 阶段 2：出站影子观测（原 v2-send.mjs L110-115），严格非阻塞并消费 Promise/拒绝
  function handleShadow(outCtx = {}) {
    const original = typeof outCtx.text === 'string' ? outCtx.text : String(outCtx.text ?? '');
    if (cfg.outboundShadow?.enabled === true) {
      const key = outCtx.conversationKey || '';
      const scene = outCtx.scene || 'daily';
      void Promise.resolve()
        .then(() => evaluateShadowImpl(original, { scene, enabled: true }))
        .then((shadowRes) => {
          if (shadowRes?.changed) {
            ctx.log('[nlr/shadow]', key, shadowRes.reason);
          }
        })
        .catch((e) => {
          ctx.log('[nlr/shadow] err ignored:', e?.message ?? e);
        });
    }
    return { text: original, changed: false };
  }

  // 阶段 3：出站队列内润色 + 安全网兜底（原 v2-send.mjs L132-167）
  async function handleSend(outCtx = {}) {
    const original = typeof outCtx.text === 'string' ? outCtx.text : String(outCtx.text ?? '');
    let outMsg = original;
    let changed = false;
    let notifyOwner = false;
    let ownerNotice = null;
    let category = null;
    let mode = null;
    const key = outCtx.conversationKey || '';
    const scene = outCtx.scene || 'daily';

    if (cfg.outboundActive?.enabled === true) {
      try {
        const nlrRes = await getNlrEngine().refine(outMsg, {
          scene,
          conversationKey: key,
        });
        if (nlrRes?.changed && typeof nlrRes.text === 'string' && nlrRes.text.trim()) {
          outMsg = nlrRes.text;
          changed = true;
          ctx.log('[nlr/outbound]', key, nlrRes.reason || 'refined', 'apiCalled=' + Boolean(nlrRes.apiCalled));
        }
      } catch (e) {
        ctx.log('[nlr/outbound] err fallback:', e?.message ?? e);
      }
    }

    if (cfg.safetyNet?.enabled !== false) {
      try {
        const sn = getSafetyNet();
        const sres = sn.screen({
          userMessage: outCtx.userMessage || '',
          reply: outMsg,
          isOwner: Boolean(outCtx.isOwner),
          isPrivate: Boolean(outCtx.isPrivate),
          requestId: key || null,
        });
        if (sres?.category) {
          ctx.log('[safety]', key, sres.category, sres.action, sres.exempt ? 'exempt' : '', 'mode=' + sres.mode);
        }
        if (sres?.action === 'replace' && typeof sres.text === 'string' && sres.text.trim()) {
          outMsg = sres.text;
          changed = true;
        }
        if (sres?.notifyOwner && sres.mode === 'active' && typeof sres.ownerNotice === 'string' && sres.ownerNotice.trim()) {
          notifyOwner = true;
          ownerNotice = sres.ownerNotice;
          category = sres.category ?? null;
          mode = sres.mode ?? null;
        }
      } catch (e) {
        ctx.log('[safety] err passthrough:', e?.message ?? e);
      }
    }

    if (!outMsg || !outMsg.trim()) {
      outMsg = original;
      changed = false;
    }

    return {
      text: outMsg,
      changed,
      notifyOwner,
      ownerNotice,
      category,
      mode,
    };
  }

  ctx.registerOutboundHook({
    name: 'nlr-reply',
    phase: 'reply',
    handler: handleReply,
  });

  ctx.registerOutboundHook({
    name: 'nlr-shadow',
    phase: 'shadow',
    handler: handleShadow,
  });

  ctx.registerOutboundHook({
    name: 'nlr-send',
    phase: 'send',
    handler: handleSend,
  });

  ctx.registerStatusHook('nlr', () => ({
    enabled: true,
    mode: cfg.mode,
    outboundShadow: cfg.outboundShadow?.enabled === true,
    outboundActive: cfg.outboundActive?.enabled === true,
    safetyNetMode: cfg.safetyNet?.enabled === false ? 'off' : (cfg.safetyNet?.mode ?? 'shadow'),
    ranker:ranker?.stats()??null,
    stats: _nlrEngine?.stats?.() ?? null,
    safetyStats: _safetyNet?.stats?.() ?? null,
  }));

  return {
    getNlrEngine,
    getSafetyNet,
    handleReply,
    handleShadow,
    handleSend,
  };
}

export default createPlugin;
