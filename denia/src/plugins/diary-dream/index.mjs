import {journal} from './journal.mjs';
import {registerReview} from './review.mjs';
// Only the runtime owns a clock. The plugin provides jobs and the API for
// reading or triggering them. Manual runs use the same history and daily lock.
import {nightTasks} from './night.mjs';
import {dataPath,DIARY_DIR,STATE_DIR} from '../../paths.mjs';
import {loadDreamSchedule,saveDreamSchedule} from './dream-schedule.mjs';
import {
  buildMorningBriefText,listDreamCandidates,reviewDreamCandidates,runDreamCycle,
} from './dream-runner.mjs';

export function createDiaryDreamPluginController({getService}) {
  let active=false;
  function status() {
    const svc=getService();
    const diary=svc.nightStatus?.('diary')??null;
    const dream=svc.nightStatus?.('dream')??null;
    return {enabled:true,active,diaryAvailable:active && !!diary?.enabled,
      dreamAvailable:active && !!dream?.enabled,diary,dream};
  }
  return {
    start(){active=true;},
    stop(){active=false;},
    isActive:()=>active,status,
  };
}

export function createPlugin(ctx,testDeps={}) {
  const getService=()=>testDeps.service ?? ctx.service ?? {};
  const controller=createDiaryDreamPluginController({getService});
  const resolvePaths=svc=>({stateDir:svc.stateDir??STATE_DIR,diaryDir:svc.diaryDir??DIARY_DIR,
    memoryDir:svc.memoryDir??dataPath('cards')});
  const loadDreamSched=testDeps.loadDreamSched??loadDreamSchedule;
  const saveDreamSched=testDeps.saveDreamSched??saveDreamSchedule;
  const buildMorningBrief=testDeps.buildMorningBrief??buildMorningBriefText;
  const listCandidates=testDeps.listCandidates??listDreamCandidates;
  const reviewCandidates=testDeps.reviewCandidates??reviewDreamCandidates;
  const runCycle=testDeps.runCycle??runDreamCycle;
  async function trigger(kind,signal,sendJson) {
    const svc=getService();
    if (!controller.status()[kind+'Available'] || !svc.triggerNight) {
      return sendJson({ok:false,code:'ROUTINE_DISABLED'},503);
    }
    const result=await svc.triggerNight(kind,signal);
    sendJson(result,result?.ok?200:409);
  }

  // 防御：带 x-agent-call 但未带 x-agent-token 的异常代理调用也按未授权拦截
  function rejectAgentCallWithoutToken(req, sendJson) {
    if (req?.headers?.['x-agent-call'] !== undefined && !req?.headers?.['x-agent-token']) {
      sendJson({ ok: false, code: 'DREAM_OWNER_ONLY', error: 'Dream 接口仅限主人私聊或控制台调用' }, 403);
      return true;
    }
    return false;
  }

  // ── 自主日记：状态与手动触发（仅控制台）──────────────────────────────────
  ctx.registerRoute({
    method: 'GET',
    path: '/api/diary/status',
    auth: 'console',
    handler: async ({ sendJson }) => {
      const state=controller.status();
      sendJson({ok:true,status:state.diary,available:state.diaryAvailable});
    },
  });
  ctx.registerRoute({
    method:'POST',path:'/api/diary/trigger',auth:'console',timeoutMs:310000,
    handler:({sendJson,signal})=>trigger('diary',signal,sendJson),
  });

  // ── Dream 夜间自省与候选审批（控制台 或 已验主人私聊会话）────────────────
  ctx.registerRoute({
    method: 'GET',
    path: '/api/dream/status',
    auth: 'owner',
    handler: async ({ req, sendJson }) => {
      if (rejectAgentCallWithoutToken(req, sendJson)) return;
      const svc = getService();
      const { stateDir } = resolvePaths(svc);
      const sched = loadDreamSched(stateDir);
      const current=controller.status();
      const status={schedule:sched,...current.dream};
      const maxItems = Number.isFinite(ctx.config?.dream?.morningBriefMaxItems)
        ? ctx.config.dream.morningBriefMaxItems
        : (sched.morningBriefMaxItems ?? 3);
      const pendingBrief = buildMorningBrief({ stateDir, maxItems });
      sendJson({ ok: true, available: current.dreamAvailable, status, pendingBrief });
    },
  });

  ctx.registerRoute({
    method: 'GET',
    path: '/api/dream/schedule',
    auth: 'owner',
    handler: async ({ req, sendJson }) => {
      if (rejectAgentCallWithoutToken(req, sendJson)) return;
      const svc = getService();
      const { stateDir } = resolvePaths(svc);
      sendJson({ok:true,schedule:loadDreamSched(stateDir),status:controller.status().dream});
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/dream/schedule',
    auth: 'owner',
    handler: async ({ req, readBody, sendJson }) => {
      if (rejectAgentCallWithoutToken(req, sendJson)) return;
      const svc = getService();
      const { stateDir } = resolvePaths(svc);
      const body = await readBody();
      const isAgentCaller = Boolean(req?.headers?.['x-agent-token'] || req?.headers?.['x-agent-call'] !== undefined);
      const updatedBy = String(body?.updatedBy || (isAgentCaller ? 'denia' : 'console'));
      const schedule = saveDreamSched(stateDir, body || {}, updatedBy);
      sendJson({ok:true,schedule,status:controller.status().dream});
    },
  });

  ctx.registerRoute({
    method: 'GET',
    path: '/api/dream/candidates',
    auth: 'owner',
    handler: async ({ req, url, sendJson }) => {
      if (rejectAgentCallWithoutToken(req, sendJson)) return;
      const svc = getService();
      const { stateDir } = resolvePaths(svc);
      const cycleDate = String(url.searchParams.get('cycleDate') ?? '').trim();
      const statusFilter = String(url.searchParams.get('status') ?? 'all').trim() || 'all';
      sendJson(listCandidates({ stateDir, cycleDate, status: statusFilter }));
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/dream/review',
    auth: 'owner',
    handler: async ({ req, readBody, sendJson }) => {
      if (rejectAgentCallWithoutToken(req, sendJson)) return;
      const svc = getService();
      const { stateDir, memoryDir } = resolvePaths(svc);
      const ownerQQ = String(svc.getOwnerQQ?.() ?? '').trim();
      const isAgentCaller = Boolean(req?.headers?.['x-agent-token'] || req?.headers?.['x-agent-call'] !== undefined);
      const body = await readBody();
      if (!['approve','reject'].includes(body?.action)) return sendJson({ok:false,code:'REVIEW_ACTION_REQUIRED'},400);
      const action=body.action;
      const ids = Array.isArray(body?.ids) ? body.ids.map(String) : [];
      const all = body?.all === true;
      const cycleDate = String(body?.cycleDate || '').trim();
      const result = await reviewCandidates({
        stateDir,
        memoryDir,
        memoryConfig: svc.getMemoryCardConfig?.() ?? {},
        ownerQQ,
        action,
        ids,
        all,
        cycleDate,
      });
      if (result.ok && result.action === 'approve' && Array.isArray(result.approvedIds) && result.approvedIds.length > 0) {
        svc.invalidateMemoryPromptCaches?.();
      }
      svc.auditOwner?.('dream.review', {
        actor: svc.auditActor ? svc.auditActor(ownerQQ || 'console', true) : { id: ownerQQ || 'console', owner: true },
        rule: isAgentCaller ? 'owner-agent-mcp' : 'console',
        decision: result.ok ? 'allow' : 'deny',
        ok: result.ok === true,
        ref: { action, approvedIds: result.approvedIds || [], rejectedIds: result.rejectedIds || [] },
      });
      sendJson(result, result.ok ? 200 : 400);
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path:'/api/dream/run',auth:'console',timeoutMs:610000,
    handler:async({readBody,sendJson,signal})=>{
      const body=await readBody();
      if (body?.dryRun===true) {
        const svc=getService();
        const {stateDir,diaryDir,memoryDir}=resolvePaths(svc);
        const preview=await runCycle({ownerQQ:String(svc.getOwnerQQ?.()??''),config:{},
          stateDir,diaryRoot:diaryDir,memoryDir,trigger:'console-dry-run',dryRun:true});
        return sendJson(preview,preview.ok?200:500);
      }
      return trigger('dream',signal,sendJson);
    },
  });

  journal(ctx,getService);
  registerReview(ctx,getService);
  ctx.registerStatusHook('diaryDream', () => controller.status());

  return controller;
}

export default createPlugin;

export function createService(ports,ctx) {
  ports.registerNightTasks(nightTasks(ctx.config,ctx.signal,ctx.state));
  return {...ports,stateDir:STATE_DIR,diaryDir:DIARY_DIR,memoryDir:dataPath('cards')};
}
