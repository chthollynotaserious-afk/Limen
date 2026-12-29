import {loopback} from '../../../model.mjs';
import { dataPath } from '../../../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { makeSelfieDecision } from './decision-engine.mjs';
import { compileSelfiePrompt } from './prompt-compiler.mjs';
import { generateViaGeminiApi } from './gemini-image-provider.mjs';
import { generateViaQwenImage } from './qwen-image-provider.mjs';
import { recordPendingQwenRequest } from './qwen-approval-gate.mjs';
import { generateViaGoogleFlow } from './google-flow-provider.mjs';
import {
  DEFAULT_GEMINI_CONFIG_PATH,
  loadGeminiSelfieConfig,
  loadGeminiBudgetState,
  evaluateGeminiBudget,
  recordGeminiUsage,
} from './gemini-budget-manager.mjs';
import { CloudBridgeService } from '../v2/cloud-bridge/bridge-service.mjs';
import { inspectGeneratedImage } from '../v2/core/visual_qa.mjs';
import { SelfieArchiveManager } from '../v2/core/archive_manager.mjs';
import { processAndAuditSelfieImage } from './image-processor.mjs';
import {
  ensureSelfieDirectories,
  loadContinuityState,
  resolveContinuityState,
  loadSelfieIndex,
  archiveGeneratedSelfie,
  appendGenerationLog,
} from './state-storage-manager.mjs';
import { evaluateRateLimitAndBudget } from './rate-limit-guard.mjs';
// 实测 Qwen 单张 121–153 秒；原来每次只等 60 秒，4 次全被掐断。
// 单次最多等 200 秒，整轮最多 6 分钟（超出就停，不再换下一个模型干等）。
const QWEN_ATTEMPT_TIMEOUT_MS = 200_000;
const QWEN_TOTAL_BUDGET_MS = 360_000;
import {
  dispatchSelfieToQQ,
  recordSelfieMemoryEvent,
} from './qq-share-dispatcher.mjs';

// 审计用：只记「哪些结构化字段真正进了提示词」，不落盘 prompt 全文。
// prompt_sha256_16 便于对比两次生成是否用了同一份 prompt。
function buildPromptAudit(compiledPrompt) {
  const meta = compiledPrompt?.compiledMetadata || {};
  const intent = meta.promptIntent || {};
  const promptText = String(compiledPrompt?.promptText || '');
  const positives = intent.handQualityHints?.positive || [];
  return {
    camera: meta.cameraAngle,
    requested_camera: meta.shotPlan?.original,
    fixed_pose: meta.shotPlan?.fixedPose,
    both_hands_busy: meta.shotPlan?.busy,
    custom_hairstyle_injected: Boolean(meta.customHairstyle),
    hairstyle_id: meta.pickedHairstyleId || null,
    face_only_references: Boolean(meta.faceOnlyReferences),
    hand_pose_parsed: intent.handPose || null,
    hand_injected: Boolean(intent.handPose || intent.avoidHands || positives.length),
    avoid_hands: Boolean(intent.avoidHands),
    body_proportion_parsed: intent.bodyProportion
      ? `${intent.bodyProportion.min}-${intent.bodyProportion.max}`
      : null,
    body_proportion_injected: Boolean(intent.bodyProportion?.overrideIdentityAnchor),
    user_message_parsed: Boolean(intent.matchedAny),
    prompt_sha256_16: promptText
      ? crypto.createHash('sha256').update(promptText).digest('hex').slice(0, 16)
      : null,
    prompt_chars: promptText.length,
  };
}

/**
 * Denia Selfie System (DSS) — Core Selfie Orchestrator (Hybrid Gemini + Qwen)
 *
 * Default Routing:
 *   1. Primary:   Google Gemini Image API (economical 1K model, $10/mo Credits budget)
 *   2. Secondary: Alibaba Cloud Qwen Image API (fallback on Gemini unavailable / budget / QA fail)
 *   3. Tertiary:  Google Flow Staged Inbox
 *   (Manual local bridge ANIMA/SD override preserved when explicitly authorized.)
 */

export class SelfieOrchestrator {
  constructor(options = {}) {
    this.sendImage = options.sendImage;
    this.localWorkerEndpoint = options.localWorkerEndpoint;
    this.baseDir = options.baseDir || dataPath('selfies');
    this.outboundBaseDir =
      options.outboundBaseDir || dataPath('state/outbound-images');
    this.sharedMemoryDir =
      options.sharedMemoryDir || dataPath('state');
    this.secretsPath =
      options.secretsPath || dataPath('private/providers.secrets.json');
    this.geminiConfigPath =
      options.geminiConfigPath || DEFAULT_GEMINI_CONFIG_PATH;
    this.rateLimitConfig = options.rateLimitConfig || {};
    this.dirs = ensureSelfieDirectories(this.baseDir, this.outboundBaseDir);

    this.visualBridgeDir = path.join(this.dirs.stateDir, 'visual-bridge');
    this.unifiedArchive = new SelfieArchiveManager(
      options.unifiedArchivePath || dataPath('selfies/visual_assets/generated_selfies/index.json')
    );

    // Injectable provider & audit hooks (default to production implementations)
    this._generateGemini = options.geminiGenerateFn || generateViaGeminiApi;
    this._generateQwen = options.qwenGenerateFn || generateViaQwenImage;
    this._auditImage = options.auditImageFn || processAndAuditSelfieImage;

    // Serial execution queue to prevent concurrent quota races
    this._queue = Promise.resolve();
    this._activeCount = 0;
  }

  enqueue(taskRequest = {}) {
    this._activeCount++;
    const run = async () => {
      try {
        return await this.executeSelfiePipeline(taskRequest);
      } finally {
        this._activeCount--;
      }
    };
    const next = this._queue.then(run, run);
    this._queue = next.catch(() => {});
    return next;
  }

  _getSharedBridgeState(now = new Date()) {
    const stateFile = path.join(this.visualBridgeDir, 'backend-state.json');
    try {
      if (fs.existsSync(stateFile)) {
        const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        const expMs = st.lease_expires_at ? Date.parse(st.lease_expires_at) : 0;
        if (st.local_authorized === true && Number.isFinite(expMs) && now.getTime() < expMs) {
          const active_backend =
            st.mode === 'LOCAL_ANIMA' ? 'anima_local'
            : st.mode === 'LOCAL_SD' ? 'stable_diffusion_local'
            : 'qwen_image';
          return { ...st, active_backend };
        }
      }
    } catch (_) {}
    return { mode: 'QWEN_CLOUD', local_authorized: false, active_backend: 'qwen_image' };
  }

  _logGenerationAttempt({
    provider,
    model,
    promptId,
    referenceImageIds,
    resolution,
    success,
    generationCost,
    retryCount,
    qualityCheckResult,
    inputTokens = 0,
    outputTokens = 0,
    imageCount = 0,
    errorCode = null,
    budgetStage = null,
    promptAudit = null,
  }) {
    appendGenerationLog(this.dirs.logsDir, {
      event: 'SELFIE_GENERATION_RECORD',
      provider,
      model: model || null,
      prompt_id: promptId,
      reference_image_ids: referenceImageIds || [],
      resolution: resolution || null,
      success: Boolean(success),
      generation_cost: Number(generationCost || 0),
      retry_count: Number(retryCount || 0),
      quality_check_result: qualityCheckResult || null,
      input_tokens: Number(inputTokens || 0),
      output_tokens: Number(outputTokens || 0),
      image_count: Number(imageCount || 0),
      error_code: errorCode,
      budget_stage: budgetStage,
      prompt_audit: promptAudit,
    });
  }

  getStatus() {
    const state = loadContinuityState(this.dirs.stateDir);
    const index = loadSelfieIndex(this.dirs.indexDir);
    const quota = evaluateRateLimitAndBudget({
      selfieIndex: index,
      config: this.rateLimitConfig,
    });
    const geminiCfg = loadGeminiSelfieConfig(this.geminiConfigPath);
    const geminiBudgetState = loadGeminiBudgetState(this.dirs.stateDir);
    const geminiBudgetEval = evaluateGeminiBudget({
      stateDir: this.dirs.stateDir,
      config: geminiCfg,
    });
    const flowFiles = fs.existsSync(this.dirs.flowInboxDir)
      ? fs
          .readdirSync(this.dirs.flowInboxDir)
          .filter((f) => /\.(png|jpg|jpeg|webp)$/i.test(f))
      : [];

    return {
      ok: true,
      queueActive: this._activeCount,
      continuityState: state,
      totalArchivedSelfies: index.items.length,
      flowInboxStagedCount: flowFiles.length,
      quotaStatus: {
        allowedNow: quota.allowed,
        reasonCode: quota.reasonCode || 'OK',
        countToday: quota.countToday,
        countProToday: quota.countProToday || 0,
        monthlySpendUsd: quota.monthlySpendUsd,
      },
      geminiStatus: {
        enabled: geminiCfg.geminiEnabled,
        forceProvider: geminiCfg.forceProvider,
        primaryModelTier: geminiCfg.primaryModelTier,
        budgetStage: geminiBudgetEval.stage,
        localEstimated: geminiBudgetState.localEstimated,
        googleBillingActual: geminiBudgetState.googleBillingActual,
      },
    };
  }

  async executeSelfiePipeline(rawRequest = {}) {
    const now = rawRequest.now instanceof Date ? rawRequest.now : new Date();

    // Step 1: Denia Autonomous Decision Layer
    const decision = makeSelfieDecision({ ...rawRequest, now });

    // Step 2: Continuity State Resolution (30-min outfit & location lock unless explicit transition)
    const currentState = loadContinuityState(this.dirs.stateDir);
    const resolvedRequest = resolveContinuityState(decision, currentState, now);

    // Step 3: Compile Structured Multimodal Prompt & Select Reference Images (Unified across providers)
    let compiledPrompt;
    try {
      compiledPrompt = compileSelfiePrompt(resolvedRequest, {
        referenceDir: this.dirs.referenceDir,
        visualAssetsDir: path.join(this.baseDir, 'visual_assets'),
      });
    } catch (err) {
      if (err.message !== 'SELFIE_HAND_CONFLICT') throw err;
      return { ok: false, errorCode: err.message, retryable: false, naturalReply: '双手动作与持机方式冲突，请调整动作或使用定时拍摄。' };
    }
    const refIds = compiledPrompt.compiledMetadata?.referenceFilenames || [];
    const promptId = compiledPrompt.sceneHash;
    const promptAudit = buildPromptAudit(compiledPrompt);

    // Step 4: Quota, Rate Limit, Scene Dedupe & Monthly Budget Guard
    const preRoute = this._getSharedBridgeState(now);
    const isLocalRoute =
      rawRequest.forceChannel !== 'qwen_image' &&
      rawRequest.forceChannel !== 'gemini_api' &&
      rawRequest.forceChannel !== 'google_flow' &&
      (preRoute.active_backend === 'anima_local' || preRoute.active_backend === 'stable_diffusion_local');
    const selfieIndex = loadSelfieIndex(this.dirs.indexDir);
    const rateEval = evaluateRateLimitAndBudget({
      selfieIndex,
      request: { ...rawRequest, isLocalBackend: isLocalRoute },
      sceneHash: compiledPrompt.sceneHash,
      config: this.rateLimitConfig,
      now,
    });

    if (!rateEval.allowed) {
      appendGenerationLog(this.dirs.logsDir, {
        event: 'SELFIE_RATE_LIMITED',
        reasonCode: rateEval.reasonCode,
        reasonMessage: rateEval.reasonMessage,
        sceneHash: compiledPrompt.sceneHash,
        triggerType: resolvedRequest.triggerType,
      });

      return {
        ok: false,
        rateLimited: true,
        reasonCode: rateEval.reasonCode,
        reasonMessage: rateEval.reasonMessage,
        naturalReply: rateEval.naturalRefusalReply,
        compiledMetadata: compiledPrompt.compiledMetadata,
      };
    }

    const effectiveModelTier = rateEval.effectiveModelTier || resolvedRequest.modelTier;

    // Step 5: Hybrid Multi-Channel Generation with Bounded Retry & Automatic Failover
    let providerResult = null;
    let passedAuditResult = null;
    const channelTrail = [];

    // 5a. If forceChannel === 'google_flow' or preferFlowInbox === true, try Google Flow first
    if (rawRequest.forceChannel === 'google_flow' || rawRequest.preferFlowInbox === true) {
      const flowRes = await generateViaGoogleFlow(compiledPrompt, {
        flowInboxDir: this.dirs.flowInboxDir,
        flowEndpointUrl: rawRequest.flowEndpointUrl,
        modelTier: effectiveModelTier,
        usedImageHashes: rateEval.usedImageHashes,
        consumeOnUse: rawRequest.consumeFlowInbox !== false,
      });
      channelTrail.push({
        channel: 'google_flow',
        ok: flowRes.ok,
        errorCode: flowRes.errorCode || null,
        mode: flowRes.mode || null,
      });
      if (flowRes.ok) {
        providerResult = flowRes;
      }
    }

    // 5a-local. Check Cloud Bridge routing (default QWEN_CLOUD; local only when manually enabled)
    const bridgeRoute = this._getSharedBridgeState(now);
    const localBackend = bridgeRoute.active_backend;
    if (
      !providerResult &&
      rawRequest.forceChannel !== 'qwen_image' &&
      rawRequest.forceChannel !== 'gemini_api' &&
      rawRequest.forceChannel !== 'google_flow' &&
      (localBackend === 'anima_local' || localBackend === 'stable_diffusion_local')
    ) {
      const localWorkerUrl = this.localWorkerEndpoint;
      if (!localWorkerUrl) {
        channelTrail.push({
          channel: localBackend,
          ok: false,
          errorCode: 'LOCAL_WORKER_UNREACHABLE',
        });
        return {
          ok: false,
          providerFailed: true,
          errorCode: 'LOCAL_EXECUTION_FAILED',
          channelTrail,
          naturalReply: '本地渲染工作站当前未连接，已按安全策略中止，不会静默回退到云端~',
        };
      }
      try {
        const res = await fetch(loopback(localWorkerUrl.replace(/\/$/,'')+'/render','http:'), {redirect:'error',
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            backend: localBackend,
            compiledPrompt,
            request: { ...resolvedRequest, cameraAngle: compiledPrompt.compiledMetadata.cameraAngle, customPose: compiledPrompt.compiledMetadata.pose },
          }),
          signal: AbortSignal.timeout(rawRequest.timeoutMs || 180000),
        });
        const data = await res.json();
        if (!res.ok || !data?.ok || !data?.imageBase64) {
          throw new Error(data?.error || `HTTP_${res.status}`);
        }
        providerResult = {
          ok: true,
          channel: localBackend,
          modelUsed: data.modelUsed || localBackend,
          imageBuffer: Buffer.from(data.imageBase64, 'base64'),
          mimeType: data.mimeType || 'image/png',
          costUsd: 0,
          latencyMs: data.latencyMs || 0,
        };
        channelTrail.push({ channel: localBackend, ok: true, modelUsed: providerResult.modelUsed });
      } catch (err) {
        channelTrail.push({
          channel: localBackend,
          ok: false,
          errorCode: 'LOCAL_EXECUTION_FAILED',
          errorMessage: err?.message || String(err),
        });
        return {
          ok: false,
          providerFailed: true,
          errorCode: 'LOCAL_EXECUTION_FAILED',
          channelTrail,
          naturalReply: '本地渲染执行失败，已按安全策略中止，不会静默上传云端~',
        };
      }
    }

    // 5b. Primary Channel: Google Gemini Image API (unless forced to Qwen/Flow or disabled/over-budget)
    const geminiCfg = loadGeminiSelfieConfig(this.geminiConfigPath);
    const geminiBudgetEval = evaluateGeminiBudget({
      stateDir: this.dirs.stateDir,
      config: geminiCfg,
      request: resolvedRequest,
      now,
    });

    const shouldTryGemini =
      !providerResult &&
      rawRequest.forceChannel !== 'qwen_image' &&
      rawRequest.forceChannel !== 'google_flow' &&
      (rawRequest.forceChannel === 'gemini_api' || geminiBudgetEval.allowGemini);

    if (shouldTryGemini) {
      const geminiTier = rawRequest.geminiModelTier || geminiCfg.primaryModelTier || 'flash_lite_1k';
      const maxAttempts = 1 + (rawRequest.forceChannel === 'gemini_api' ? 0 : (geminiBudgetEval.maxRetries || 0));

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const geminiRes = await this._generateGemini(compiledPrompt, {
          secretsPath: this.secretsPath,
          modelTier: geminiTier,
          aspectRatio: geminiCfg.defaultAspectRatio || '3:4',
          imageSize: geminiCfg.defaultResolution || '1K',
          timeoutMs: rawRequest.timeoutMs || 45000,
        });

        // Persist Gemini budget & token telemetry (even if QA later rejects)
        if (geminiRes.ok || geminiRes.costUsd > 0 || geminiRes.inputTokens > 0 || geminiRes.outputTokens > 0) {
          recordGeminiUsage({
            stateDir: this.dirs.stateDir,
            model: geminiRes.modelUsed || geminiTier,
            inputTokens: geminiRes.inputTokens || 0,
            outputTokens: geminiRes.outputTokens || 0,
            imageCount: geminiRes.imageCount || (geminiRes.ok ? 1 : 0),
            costUsd: geminiRes.costUsd || 0,
            success: Boolean(geminiRes.ok),
            now,
          });
        }

        if (!geminiRes.ok) {
          channelTrail.push({
            channel: 'gemini_api',
            ok: false,
            attempt,
            errorCode: geminiRes.errorCode || 'GEMINI_ERROR',
            modelUsed: geminiRes.modelUsed || null,
            budgetStage: geminiBudgetEval.stage,
          });
          this._logGenerationAttempt({
            provider: 'gemini_api',
            model: geminiRes.modelUsed || geminiTier,
            promptId,
            referenceImageIds: refIds,
            resolution: geminiCfg.defaultResolution || '1K',
            success: false,
            generationCost: geminiRes.costUsd || 0,
            retryCount: attempt,
            qualityCheckResult: null,
            inputTokens: geminiRes.inputTokens || 0,
            outputTokens: geminiRes.outputTokens || 0,
            imageCount: geminiRes.imageCount || 0,
            errorCode: geminiRes.errorCode || 'GEMINI_ERROR',
            budgetStage: geminiBudgetEval.stage,
            promptAudit,
          });
          if (!geminiRes.retryable) {
            break;
          }
          continue;
        }

        // Run Character Consistency & Quality Check
        const qa = await this._auditImage(geminiRes.imageBuffer, compiledPrompt, {
          usedImageHashes: rateEval.usedImageHashes,
          enableVisionAudit: rawRequest.enableVisionAudit,
        });
        const resStr =
          qa?.binaryInfo?.width && qa?.binaryInfo?.height
            ? `${qa.binaryInfo.width}x${qa.binaryInfo.height}`
            : geminiRes.resolution || '1K';
        const qaSummary = {
          passed: Boolean(qa.passed),
          stage: qa.passed ? 'passed' : qa.stage || 'rejected',
          identityScore: qa.identityCheck?.score ?? null,
          reason: qa.reason || null,
        };

        this._logGenerationAttempt({
          provider: 'gemini_api',
          model: geminiRes.modelUsed,
          promptId,
          referenceImageIds: refIds,
          resolution: resStr,
          success: Boolean(qa.passed),
          generationCost: geminiRes.costUsd || 0,
          retryCount: attempt,
          qualityCheckResult: qaSummary,
          inputTokens: geminiRes.inputTokens || 0,
          outputTokens: geminiRes.outputTokens || 0,
          imageCount: geminiRes.imageCount || 1,
          errorCode: qa.passed ? null : 'QA_REJECTED',
          budgetStage: geminiBudgetEval.stage,
          promptAudit,
        });

        channelTrail.push({
          channel: 'gemini_api',
          ok: Boolean(qa.passed),
          attempt,
          modelUsed: geminiRes.modelUsed,
          qaPassed: Boolean(qa.passed),
          qaReason: qa.reason || null,
          budgetStage: geminiBudgetEval.stage,
        });

        if (qa.passed) {
          providerResult = geminiRes;
          passedAuditResult = qa;
          break;
        }
      }
    } else if (!providerResult && rawRequest.forceChannel !== 'qwen_image' && rawRequest.forceChannel !== 'google_flow') {
      channelTrail.push({
        channel: 'gemini_api',
        ok: false,
        skipped: true,
        reasonCode: geminiBudgetEval.stage,
        reason: geminiBudgetEval.reason,
      });
    }

    let qwenFailure = null;
    // 5c. Secondary / Fallback Channel: Alibaba Cloud Qwen Image (when Gemini unavailable, over budget, failed, or QA failed)
    if (
      !providerResult &&
      rawRequest.forceChannel !== 'google_flow' &&
      rawRequest.forceChannel !== 'gemini_api'
    ) {
      const qwenRes = await this._generateQwen(compiledPrompt, {
        secretsPath: this.secretsPath,
        stateDir: this.dirs.stateDir,
        approvalStatePath: rawRequest.approvalStatePath,
        bypassApprovalGate: rawRequest.bypassApprovalGate === true,
        modelTier: effectiveModelTier,
        timeoutMs: rawRequest.timeoutMs || QWEN_ATTEMPT_TIMEOUT_MS,
        totalBudgetMs: rawRequest.qwenTotalBudgetMs || QWEN_TOTAL_BUDGET_MS,
      });
      channelTrail.push({
        channel: 'qwen_image',
        ok: qwenRes.ok,
        errorCode: qwenRes.errorCode || null,
        modelUsed: qwenRes.modelUsed || null,
      });
      if (!qwenRes.ok && !qwenRes.approvalRequired && qwenRes.errorCode !== 'QWEN_APPROVAL_REQUIRED') {
        qwenFailure = {
          errorCode: qwenRes.errorCode || 'QWEN_FAILED',
          message: String(qwenRes.errorMessage || '').slice(0, 200),
          latencyMs: qwenRes.latencyMs ?? null,
        };
        appendGenerationLog(this.dirs.logsDir, {
          event: 'SELFIE_QWEN_FAILED',
          sceneHash: compiledPrompt.sceneHash,
          errorCode: qwenFailure.errorCode,
          latencyMs: qwenFailure.latencyMs,
          attempts: (qwenRes.attempts || []).map((a) => ({
            modelId: a.modelId || null, status: a.status ?? null, errorCode: a.errorCode || null,
            elapsedMs: a.elapsedMs ?? null, summary: String(a.summary || '').slice(0, 200),
          })),
        });
      }
      if (qwenRes.approvalRequired || qwenRes.errorCode === 'QWEN_APPROVAL_REQUIRED') {
        const pending = recordPendingQwenRequest(
          {
            ...rawRequest,
            modelTier: effectiveModelTier,
            compiledSummary:
              compiledPrompt.compiledMetadata?.sceneDescription ||
              compiledPrompt.compiledMetadata?.sceneKey ||
              '',
          },
          {
            stateDir: this.dirs.stateDir,
            approvalStatePath: rawRequest.approvalStatePath,
          }
        );
        appendGenerationLog(this.dirs.logsDir, {
          event: 'SELFIE_QWEN_APPROVAL_REQUIRED',
          pendingRequestId: pending.id,
          sceneHash: compiledPrompt.sceneHash,
          triggerType: resolvedRequest.triggerType,
          channelTrail,
        });
        return {
          ok: false,
          approvalRequired: true,
          reasonCode: 'QWEN_APPROVAL_REQUIRED',
          errorCode: 'QWEN_APPROVAL_REQUIRED',
          pendingRequestId: pending.id,
          channelTrail,
          naturalReply:
            '检测到本次将使用 Qwen 生成图片，需要主人发送一条指令（例如 approve 或 /approve）确认后才能继续生成哦~',
        };
      }
      if (qwenRes.ok) {
        const qa = await this._auditImage(qwenRes.imageBuffer, compiledPrompt, {
          usedImageHashes: rateEval.usedImageHashes,
          enableVisionAudit: rawRequest.enableVisionAudit,
        });
        const resStr =
          qa?.binaryInfo?.width && qa?.binaryInfo?.height
            ? `${qa.binaryInfo.width}x${qa.binaryInfo.height}`
            : qwenRes.metadata?.size || '960x1280';
        const qaSummary = {
          passed: Boolean(qa.passed),
          stage: qa.passed ? 'passed' : qa.stage || 'rejected',
          identityScore: qa.identityCheck?.score ?? null,
          reason: qa.reason || null,
        };
        this._logGenerationAttempt({
          provider: 'qwen_image',
          model: qwenRes.modelUsed,
          promptId,
          referenceImageIds: refIds,
          resolution: resStr,
          success: Boolean(qa.passed),
          generationCost: qwenRes.costUsd || 0,
          retryCount: 0,
          qualityCheckResult: qaSummary,
          imageCount: 1,
          errorCode: qa.passed ? null : 'QA_REJECTED',
          promptAudit,
        });
        if (qa.passed) {
          providerResult = qwenRes;
          passedAuditResult = qa;
        } else {
          appendGenerationLog(this.dirs.logsDir, {
            event: 'SELFIE_AUDIT_REJECTED',
            stage: qa.stage,
            reason: qa.reason,
            channel: qwenRes.channel,
            modelUsed: qwenRes.modelUsed,
          });
        }
      } else {
        this._logGenerationAttempt({
          provider: 'qwen_image',
          model: qwenRes.modelUsed || 'qwen-image-3.0',
          promptId,
          referenceImageIds: refIds,
          resolution: '960x1280',
          success: false,
          generationCost: 0,
          retryCount: 0,
          qualityCheckResult: null,
          errorCode: qwenRes.errorCode || 'QWEN_ERROR',
          promptAudit,
        });
      }
    }

    // 5d. Tertiary Fallback: Google Flow Staged Inbox
    // 暂存池只是一组预置旧图，不按描述生成。主人配置固定 Qwen（forceProvider），
    // 或这次带了自定义场景/发型/穿搭/动作/表情时，一律不走它——宁可如实说没拍成。
    const forcedQwenOnly = geminiCfg?.forceProvider === 'qwen_image';
    const hasCustomScene = Boolean(
      rawRequest.sceneDescription || rawRequest.customOutfit || rawRequest.customHairstyle ||
      rawRequest.hairstyleId || rawRequest.customPose || rawRequest.customExpression
    );
    if (!providerResult && (forcedQwenOnly || hasCustomScene)) {
      channelTrail.push({
        channel: 'google_flow', ok: false, skipped: true,
        reasonCode: forcedQwenOnly ? 'FLOW_DISABLED_FORCED_QWEN' : 'FLOW_SKIPPED_CUSTOM_SCENE',
      });
    }
    if (
      !providerResult &&
      !forcedQwenOnly &&
      !hasCustomScene &&
      rawRequest.forceChannel !== 'qwen_image' &&
      rawRequest.forceChannel !== 'gemini_api'
    ) {
      const flowRes = await generateViaGoogleFlow(compiledPrompt, {
        flowInboxDir: this.dirs.flowInboxDir,
        flowEndpointUrl: rawRequest.flowEndpointUrl,
        modelTier: effectiveModelTier,
        usedImageHashes: rateEval.usedImageHashes,
        consumeOnUse: rawRequest.consumeFlowInbox !== false,
      });
      channelTrail.push({
        channel: 'google_flow',
        ok: flowRes.ok,
        errorCode: flowRes.errorCode || null,
        mode: flowRes.mode || null,
      });

      if (flowRes.ok) {
        providerResult = flowRes;
      }
    }

    if (!providerResult || !providerResult.ok) {
      appendGenerationLog(this.dirs.logsDir, {
        event: 'SELFIE_PROVIDER_FAILED',
        channelTrail,
      });
      return {
        ok: false,
        providerFailed: true,
        errorCode: 'NO_CHANNEL_SUCCEEDED',
        channelTrail,
        naturalReply: qwenFailure
          ? `这次没拍成：Qwen 生图${qwenFailure.errorCode === 'QWEN_IMAGE_ALL_FAILED' && /abort|timeout/i.test(qwenFailure.message) ? '超时' : '失败'}（${qwenFailure.errorCode}），没有拿旧图凑数，可以稍后再试一次。`
          : '这次没拍成：所有生图通道都没成功，没有拿旧图凑数，可以稍后再试一次。',
      };
    }

    // Step 6: Unified Image Processing Layer (reuse QA result if already audited in Step 5)
    const auditResult =
      passedAuditResult ||
      (await this._auditImage(providerResult.imageBuffer, compiledPrompt, {
        usedImageHashes: rateEval.usedImageHashes,
        enableVisionAudit: rawRequest.enableVisionAudit,
      }));

    if (!auditResult.passed) {
      appendGenerationLog(this.dirs.logsDir, {
        event: 'SELFIE_AUDIT_REJECTED',
        stage: auditResult.stage,
        reason: auditResult.reason,
        channel: providerResult.channel,
        modelUsed: providerResult.modelUsed,
      });

      return {
        ok: false,
        auditRejected: true,
        stage: auditResult.stage,
        reason: auditResult.reason,
        channelTrail,
        naturalReply: '刚拍完看了一眼觉得光线有点糊，我重拍一张好看的再发给你！',
      };
    }

    // Step 7: Selfie Archiver & Continuity State Update
    const archived = archiveGeneratedSelfie({
      imageBuffer: providerResult.imageBuffer,
      ext: auditResult.binaryInfo.ext || '.jpg',
      mimeType: auditResult.binaryInfo.mimeType || providerResult.mimeType,
      sha256: auditResult.sha256,
      compiledPrompt,
      providerResult,
      auditResult,
      request: resolvedRequest,
      caption: resolvedRequest.caption,
      baseDir: this.baseDir,
      outboundBaseDir: this.outboundBaseDir,
      now,
    });

    try {
      const qaRes = await inspectGeneratedImage(
        archived.generatedFilePath,
        compiledPrompt.compiledMetadata?.v2Compiled?.intent || {},
        { offline: true }
      );
      this.unifiedArchive.recordSelfie({
        selfie_id: archived.selfieId,
        file_path: archived.generatedFilePath,
        backend: providerResult.channel || 'qwen_image',
        backend_version: providerResult.modelUsed || 'qwen-image-3.0',
        compiledIntent: compiledPrompt.compiledMetadata?.v2Compiled?.intent || {},
        qa_result: qaRes,
        latency_ms: providerResult.latencyMs || null,
      });
    } catch (_) {}

    // Step 8: Lightweight Structured Memory Event Write (Zero Base64 in context)
    const memoryEvent = recordSelfieMemoryEvent(
      archived.indexEntry,
      this.sharedMemoryDir
    );

    // Step 9: Dispatch through the supplied channel (unless sendToQQ === false).
    let qqDispatchResult = { ok: true, skipped: true };
    if (rawRequest.sendToQQ !== false) {
      qqDispatchResult = await dispatchSelfieToQQ({
        outboundRelativePath: archived.outboundRelativePath,
        caption: resolvedRequest.caption,
        targetType: rawRequest.targetType || 'private',
        targetId: rawRequest.targetId,
        dryRun: Boolean(rawRequest.dryRunSend),
      }, { sendImage: this.sendImage });
    }

    const effectiveLocation = archived.updatedState?.location || resolvedRequest.location || decision.sceneSnapshot?.location || null;
    const effectiveIndoorOutdoor = /户外|室外|街头|公园|露台|阳台|散步|outdoor|street|park|balcony|walk/i.test(
      `${effectiveLocation || ''} ${resolvedRequest.sceneDescription || resolvedRequest.scene || ''}`
    )
      ? 'outdoor'
      : (decision.sceneSnapshot?.indoorOutdoor || 'indoor');
    const continuityInherited = Boolean(
      resolvedRequest.continuityLocked ||
      (effectiveLocation && decision.sceneSnapshot?.location && effectiveLocation !== decision.sceneSnapshot.location)
    );
    const sceneSnapshot = {
      capturedAt: decision.sceneSnapshot?.capturedAt || now.toISOString(),
      sceneKey: resolvedRequest.sceneKey || decision.sceneKey || null,
      location: effectiveLocation,
      activity: decision.sceneSnapshot?.activity || null,
      indoorOutdoor: effectiveIndoorOutdoor,
      outfit: archived.updatedState?.outfit_name_zh || archived.updatedState?.outfit || resolvedRequest.outfit || null,
      continuityInherited,
      source: continuityInherited ? 'continuity_lock' : (decision.sceneSnapshot?.source || 'preset'),
    };

    return {
      ok: true,
      selfieId: archived.selfieId,
      channelUsed: providerResult.channel,
      modelUsed: providerResult.modelUsed,
      costUsd: providerResult.costUsd,
      latencyMs: providerResult.latencyMs,
      channelTrail,
      caption: resolvedRequest.caption,
      sceneSnapshot,
      generatedFilePath: archived.generatedFilePath,
      outboundRelativePath: archived.outboundRelativePath,
      auditResult: {
        identityScore: auditResult.identityCheck.score,
        width: auditResult.binaryInfo.width,
        height: auditResult.binaryInfo.height,
        sizeBytes: auditResult.binaryInfo.sizeBytes,
        sha256: auditResult.sha256,
      },
      continuityState: archived.updatedState,
      memoryEvent,
      qqDispatch: qqDispatchResult,
    };
  }
}

/** Pure helper for testing integrated sceneSnapshot synchronization after 30-min continuity resolution. */
export function buildIntegratedSelfieSnapshot({ decision = {}, resolvedRequest = {}, continuityState = {}, now = new Date() } = {}) {
  const effectiveLocation = continuityState.location || resolvedRequest.location || decision.sceneSnapshot?.location || null;
  const effectiveIndoorOutdoor = /户外|室外|街头|公园|露台|阳台|散步|outdoor|street|park|balcony|walk/i.test(
    `${effectiveLocation || ''} ${resolvedRequest.sceneDescription || resolvedRequest.scene || ''}`
  )
    ? 'outdoor'
    : (decision.sceneSnapshot?.indoorOutdoor || 'indoor');
  const continuityInherited = Boolean(
    resolvedRequest.continuityLocked ||
    (effectiveLocation && decision.sceneSnapshot?.location && effectiveLocation !== decision.sceneSnapshot.location)
  );
  return {
    capturedAt: decision.sceneSnapshot?.capturedAt || now.toISOString(),
    sceneKey: resolvedRequest.sceneKey || decision.sceneKey || null,
    location: effectiveLocation,
    activity: decision.sceneSnapshot?.activity || null,
    indoorOutdoor: effectiveIndoorOutdoor,
    outfit: continuityState.outfit_name_zh || continuityState.outfit || resolvedRequest.outfit || null,
    continuityInherited,
    source: continuityInherited ? 'continuity_lock' : (decision.sceneSnapshot?.source || 'preset'),
  };
}
