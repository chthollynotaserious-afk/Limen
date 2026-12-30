import {localPictures} from './local.mjs';
import {readLocalMedia} from '../../channels/media.mjs';
import { dataPath } from '../../paths.mjs';
/**
 * 自拍（selfie / Denia Selfie System, DSS）标准 Bridge 插件入口。
 *
 * 接管内容（全部走插件宿主受控端口，关闭或移除插件时自动清零）：
 *   1. Visual Creation Bridge 控制台路由（/api/visual-bridge/*，auth: 'console'）；
 *   2. MCP 自拍受控转发路由（POST /api/socialV2/selfie/take，auth: 'owner'，强制不绕过 /approve 审批门禁）；
 *   3. 主人审批命令（/approve / approve / /qwen-approve、/reject-qwen、/qwen-status）；
 *   4. /help 主人命令帮助摘要段落；
 *   5. MCP 工具元数据声明（qq_take_selfie）。
 *
 * 绝不修改 Denia 性格、记忆、提示词，不改动出图 provider 路由与 /approve 审批规则。
 */
import path from 'node:path';
import {loopback} from '../../model.mjs';
import { CloudBridgeService } from './v2/cloud-bridge/bridge-service.mjs';
import {
  isQwenApprovalCommand,
  isQwenRejectCommand,
  grantQwenApproval,
  rejectQwenApproval,
  getQwenApprovalStatus,
} from './src/qwen-approval-gate.mjs';

async function defaultCreateOrchestrator(opts) {
  const { SelfieOrchestrator } = await import('./src/selfie-orchestrator.mjs');
  return new SelfieOrchestrator(opts);
}

const DEFAULT_BASE_DIR = dataPath('selfies');
const DEFAULT_OUTBOUND_BASE_DIR = dataPath('state/outbound-images');
const TAKE_ROUTE_TIMEOUT_MS = 380_000;
const APPROVAL_INSTRUCTION =
  'Qwen 生图已被安全插件拦截，必须等待主人在 QQ 私聊发送 approve（或 appove / /approve）指令后才能继续生成；请如实告知主人需要发送 approve 指令确认，不要假装已生成或发送图片。';

/**
 * 仅白名单提取合法自拍请求字段，彻底杜绝外部请求注入 bypassApprovalGate / approvalStatePath / forceChannel 等绕过参数。
 */
export function sanitizeTakeRequestBody(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const targetKey = String(raw.targetKey || raw.key || '').trim();
  if (targetKey) out.targetKey = targetKey;
  if (raw.userMessage !== undefined) out.userMessage = String(raw.userMessage || '');
  for (const field of [
    'sceneKey',
    'sceneDescription',
    'outfit',
    'customOutfit',
    'customHairstyle',
    'hairstyleId',
    'outfitId',
    'visualPresetId',
    'expression',
    'customExpression',
    'customPose',
    'cameraAngle',
    'caption',
  ]) {
    if (raw[field] !== undefined && raw[field] !== null) {
      out[field] = String(raw[field]);
    }
  }
  if (Array.isArray(raw.accessories)) {
    out.accessories = raw.accessories.map((v) => String(v));
  }
  out.explicitTransition = Boolean(raw.explicitTransition);
  return out;
}

export function resolveSelfiePaths(config = {}) {
  const baseDir = config.baseDir || DEFAULT_BASE_DIR;
  const outboundBaseDir = config.outboundBaseDir || DEFAULT_OUTBOUND_BASE_DIR;
  const visualBridgeDataDir = config.visualBridgeDataDir || path.join(baseDir, 'state', 'visual-bridge');
  const approvalStatePath = config.approvalStatePath || path.join(baseDir, 'state', 'qwen-image-approval.json');
  const unifiedArchivePath = config.unifiedArchivePath || path.join(baseDir, 'visual_assets', 'generated_selfies', 'index.json');
  return {
    baseDir,
    outboundBaseDir,
    visualBridgeDataDir,
    approvalStatePath,
    unifiedArchivePath,
    geminiConfigPath: config.geminiConfigPath || undefined,
    localWorkerEndpoint: config.localWorkerEndpoint===undefined?undefined:loopback(config.localWorkerEndpoint,'http:'),
    secretsPath: config.secretsPath || undefined,
    approvalTtlMs: config.approvalTtlMs,
    leaseTtlMs: config.leaseTtlMs,
  };
}

/**
 * 构造自拍插件控制器（支持单测注入 orchestrator / visualBridge 工厂，生产默认使用真实实现）。
 */
export function createSelfieController({
  config = {},
  log = () => {},
  createVisualBridge = (opts) => new CloudBridgeService(opts),
  createOrchestrator = defaultCreateOrchestrator,
} = {}) {
  const paths = resolveSelfiePaths(config);
  let active = false;
  let visualBridge = null;
  let orchestrator = null;

  function ensureVisualBridge() {
    if (!visualBridge) {
      visualBridge = createVisualBridge({
        dataDir: paths.visualBridgeDataDir,
        ...(paths.leaseTtlMs ? { leaseTtlMs: paths.leaseTtlMs } : {}),
      });
    }
    return visualBridge;
  }

  async function ensureOrchestrator() {
    if (!orchestrator) {
      orchestrator = await createOrchestrator({
        baseDir: paths.baseDir,
        outboundBaseDir: paths.outboundBaseDir,
        unifiedArchivePath: paths.unifiedArchivePath,
        ...(paths.localWorkerEndpoint ? { localWorkerEndpoint: paths.localWorkerEndpoint } : {}),
        ...(paths.geminiConfigPath ? { geminiConfigPath: paths.geminiConfigPath } : {}),
        ...(paths.secretsPath ? { secretsPath: paths.secretsPath } : {}),
      });
    }
    return orchestrator;
  }

  function start() {
    active = true;
    log('自拍插件已启动（路由 / 命令 / MCP 转发已就绪）');
  }

  function stop() {
    active = false;
    visualBridge = null;
    orchestrator = null;
    log('自拍插件已停止');
  }

  async function takeSelfie(rawBody = {}) {
    if (!active || !config.providerEnabled) return {ok:false,reasonCode:'PROVIDER_OFF'};
    const clean = sanitizeTakeRequestBody(rawBody);
    const orch = await ensureOrchestrator();
    const res = await orch.enqueue({
      ...clean,
      approvalStatePath: paths.approvalStatePath,
      bypassApprovalGate: false,
      sendToQQ: false,
    });
    if (!res?.ok) {
      return {
        ok: false,
        approvalRequired: Boolean(res?.approvalRequired),
        pendingRequestId: res?.pendingRequestId || null,
        rateLimited: Boolean(res?.rateLimited),
        reasonCode: res?.reasonCode || res?.errorCode || 'SELFIE_FAILED',
        suggestedReply: res?.naturalReply || res?.errorMessage || '自拍生成失败',
        instruction: res?.approvalRequired ? APPROVAL_INSTRUCTION : undefined,
      };
    }
    return {
      ok: true,
      selfieId: res.selfieId,
      channelUsed: res.channelUsed,
      modelUsed: res.modelUsed,
      outboundRelativePath: res.outboundRelativePath,
      caption: res.caption || '',
      sceneSnapshot: res.sceneSnapshot || {},
      continuityState: res.continuityState || {},
    };
  }

  async function handleApproveCommand(cmdCtx) {
    if (!cmdCtx?.isOwner) return { handled: false };
    const plainContent = String(cmdCtx.text || '').trim();
    const {
      key,
      event,
      cfg,
      sendToQQ,
      auditOwner,
      auditActor,
      sendImageV2,
      recordOutboundImageToState,

    } = cmdCtx;

    if (!active || !config.providerEnabled || !sendImageV2) {
      await sendToQQ?.(key,'图片生成或图片投递未接入。');
      return {handled:true,ok:false};
    }
    const grant = grantQwenApproval(
      {
        grantedBy: String(event?.user_id || cfg?.ownerQQ || 'owner'),
        command: plainContent,
        ...(paths.approvalTtlMs ? { ttlMs: paths.approvalTtlMs } : {}),
      },
      { approvalStatePath: paths.approvalStatePath },
    );

    auditOwner?.('qwen.image.approve', {
      actor: auditActor?.(event?.user_id, true),
      rule: 'ownerQQ',
      decision: 'allow',
      ok: true,
      ref: {
        approvalId: grant.approval.id,
        pendingRequestId: grant.pendingRequest?.id || null,
        command: plainContent,
      },
    });

    if (grant.pendingRequest) {
      const pendingReq = grant.pendingRequest;
      const targetKey = pendingReq.key || key;
      await sendToQQ?.(key, `✅ 已收到主人指令（${plainContent}），正在继续使用 Qwen 生成图片...`);
      await (async () => {
        try {
          const orch = await ensureOrchestrator();
          const res = await orch.enqueue({
            ...pendingReq,
            approvalStatePath: paths.approvalStatePath,
            bypassApprovalGate: false,
            sendToQQ: false,
          });
          if (!res?.ok) {
            await sendToQQ?.(
              key,
              `❌ Qwen 生图未能完成：${res?.naturalReply || res?.errorMessage || res?.reasonCode || '未知错误'}`,
            );
            return;
          }
          cmdCtx.signal?.throwIfAborted();
          const image=readLocalMedia(paths.outboundBaseDir,res.outboundRelativePath,'image');
          const sent = await sendImageV2(targetKey, image);
          const explicitCaption = String(pendingReq?.caption || '').trim();
          await recordOutboundImageToState?.(targetKey, {
            image,
            sent,
            caption: explicitCaption,
            saveState: true,
          });
          if (explicitCaption) {
            await sendToQQ?.(targetKey, explicitCaption);
          }
        } catch (err) {
          await sendToQQ?.(key, `❌ Qwen 生图续跑失败：${err?.message ?? err}`);
        }
      })();
      return { handled: true, resumed: true, approvalId: grant.approval.id };
    }

    await sendToQQ?.(
      key,
      `✅ 已授予 1 次 Qwen 生图权限（10 分钟内有效，指令：${plainContent}）。现在可以让已配置的角色生成图片了。`,
    );
    return { handled: true, resumed: false, approvalId: grant.approval.id };
  }

  async function handleRejectCommand(cmdCtx) {
    if (!cmdCtx?.isOwner) return { handled: false };
    const plainContent = String(cmdCtx.text || '').trim();
    const { key, event, cfg, sendToQQ, auditOwner, auditActor } = cmdCtx;
    const rej = rejectQwenApproval(
      {
        rejectedBy: String(event?.user_id || cfg?.ownerQQ || 'owner'),
        command: plainContent,
      },
      { approvalStatePath: paths.approvalStatePath },
    );
    auditOwner?.('qwen.image.reject', {
      actor: auditActor?.(event?.user_id, true),
      rule: 'ownerQQ',
      decision: 'deny',
      ok: true,
      ref: { clearedPending: rej.clearedPending, clearedApproval: rej.clearedApproval },
    });
    await sendToQQ?.(
      key,
      rej.clearedPending || rej.clearedApproval
        ? '❌ 已拒绝并清除本次 Qwen 生图请求/权限。'
        : '当前没有待审批的 Qwen 生图请求。',
    );
    return { handled: true, ...rej };
  }

  async function handleStatusCommand(cmdCtx) {
    if (!cmdCtx?.isOwner) return { handled: false };
    const { key, sendToQQ } = cmdCtx;
    const qst = getQwenApprovalStatus({ approvalStatePath: paths.approvalStatePath });
    const parts = [
      '【Qwen 生图审批状态】',
      `- 当前有效授权：${qst.hasActiveApproval ? `是（剩余 ${qst.approval.remainingUses} 次，有效期至 ${qst.approval.expiresAt}）` : '否（必须由主人发送 approve / /approve 才能生成）'}`,
      `- 待确认生图请求：${qst.hasPendingRequest ? `有（${qst.pendingRequest.id}：${qst.pendingRequest.userMessage || qst.pendingRequest.compiledSummary || '自拍'}）` : '无'}`,
    ];
    await sendToQQ?.(key, parts.join('\n'));
    return { handled: true, status: qst };
  }

  return {
    paths,
    isActive: () => active,
    start,
    stop,
    ensureVisualBridge,
    ensureOrchestrator,
    takeSelfie,
    handleApproveCommand,
    handleRejectCommand,
    handleStatusCommand,
    getApprovalStatus: () => getQwenApprovalStatus({ approvalStatePath: paths.approvalStatePath }),
  };
}

/**
 * 标准插件入口（由 PluginHost 调用）。
 */
export function createPlugin(ctx, testDeps = {}) {
  const pictures=localPictures(ctx);
  const controller = createSelfieController({
    config:{...ctx.config,providerEnabled:ctx.config.providerEnabled===true || !!testDeps.createOrchestrator || !!ctx.service?.createOrchestrator},
    log: ctx.log,
    ...(ctx.service?.createVisualBridge ? {createVisualBridge:ctx.service.createVisualBridge}:{}),
    ...(ctx.service?.createOrchestrator ? {createOrchestrator:ctx.service.createOrchestrator}:{}),
    ...(testDeps.createVisualBridge ? { createVisualBridge: testDeps.createVisualBridge } : {}),
    ...(testDeps.createOrchestrator ? { createOrchestrator: testDeps.createOrchestrator } : {}),
  });

  // 1. Visual Creation Bridge 控制台路由（仅控制台可用，宿主强制校验 console auth + agent-gate）
  ctx.registerRoute({
    method: 'GET',
    path: '/api/visual-bridge/status',
    auth: 'console',
    handler: async ({ sendJson }) => {
      sendJson({ ok: true, ...controller.ensureVisualBridge().getState() });
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/visual-bridge/heartbeat',
    auth: 'console',
    handler: async ({ readBody, sendJson }) => {
      const body = await readBody();
      sendJson(controller.ensureVisualBridge().heartbeat(body || {}));
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/visual-bridge/enable',
    auth: 'console',
    handler: async ({ readBody, sendJson }) => {
      const body = await readBody();
      const result = controller.ensureVisualBridge().enableLocalMode(body || {});
      sendJson(result, result.ok ? 200 : 400);
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/visual-bridge/release',
    auth: 'console',
    handler: async ({ readBody, sendJson }) => {
      const body = await readBody();
      sendJson(controller.ensureVisualBridge().releaseLocalMode({ reason: body?.reason || 'manual_release' }));
    },
  });

  ctx.registerRoute({
    method: 'POST',
    path: '/api/visual-bridge/job',
    auth: 'console',
    handler: async ({ readBody, sendJson }) => {
      const body = await readBody();
      sendJson(controller.ensureVisualBridge().createJob(body || {}));
    },
  });

  // 2. MCP 受控自拍转发路由（auth: 'owner'，宿主强制校验 ownerRouteAuth，且绝不绕过 /approve 门禁）
  ctx.registerRoute({
    method: 'POST',
    path: '/api/socialV2/selfie/take',
    auth: 'owner',
    timeoutMs: TAKE_ROUTE_TIMEOUT_MS,
    handler: async ({ readBody, sendJson }) => {
      const body = await readBody();
      const result = pictures ? pictures.prepare(sanitizeTakeRequestBody(body)) : await controller.takeSelfie(body || {});
      sendJson(result, 200);
    },
  });

  // 3. 主人审批命令（仅 ownerQQ 可触发，由宿主在 inbound.mjs 鉴权后路由）
  ctx.registerOwnerCommand({
    name: 'selfie:qwen-approve',
    timeoutMs:TAKE_ROUTE_TIMEOUT_MS,
    match: (text) => isQwenApprovalCommand(text),
    handler: (cmdCtx) => controller.handleApproveCommand(cmdCtx),
  });

  ctx.registerOwnerCommand({
    name: 'selfie:qwen-reject',
    match: (text) => isQwenRejectCommand(text, { approvalStatePath: controller.paths.approvalStatePath }),
    handler: (cmdCtx) => controller.handleRejectCommand(cmdCtx),
  });

  ctx.registerOwnerCommand({
    name: 'selfie:qwen-status',
    match: (text) => text === '/qwen-status',
    handler: (cmdCtx) => controller.handleStatusCommand(cmdCtx),
  });

  // 4. 主人命令帮助摘要
  ctx.registerHelpSection({
    title: '自拍与 Qwen 生图审批',
    lines: ['- Qwen 生图审批：/approve（或 approve / /qwen-approve）、/reject-qwen、/qwen-status。'],
  });

  // 5. MCP 工具转发元数据声明
  ctx.registerMcpTool({
    name: 'qq_take_selfie',
    auth: 'owner',
    routes: {
      take: { method: 'POST', path: '/api/socialV2/selfie/take' },
    },
  });

  return pictures?{...controller,pictures,async start(){
    controller.start();
    await pictures.jobs?.listen();
  }}:controller;
}

export default createPlugin;
