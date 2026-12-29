import { dataPath } from '../../../paths.mjs';
import fs from 'node:fs';
import { rewriteForEyeState } from './eye-state.mjs';
import { SOFT_DAILY_LIGHT_ZH } from './look.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import { checkAndConsumeQwenApproval } from './qwen-approval-gate.mjs';
import { buildHandClauseZh, applyBodyProportionOverride } from './prompt-intent-parser.mjs';
import { cinematicPostProcess } from './cinematic-post.mjs';

// Optional Qwen Image adapter. Approval is checked before generation.

export const QWEN_IMAGE_MODELS = {
  standard: ['qwen-image-3.0', 'qwen-image-2.1-pro', 'qwen-image-2.0-pro'],
  pro: ['qwen-image-3.0-pro', 'qwen-image-3.0'],
};

// ---- Cinematic look (rollback: set DSS_CINEMATIC=0) ----
const CINEMATIC_ON = process.env.DSS_CINEMATIC !== '0';
const SIZE_DEFAULT = '960*1280';
// Larger size is tried first; on a 400 the same model is retried with SIZE_DEFAULT.
const SIZE_HIRES = process.env.DSS_QWEN_SIZE_HIRES || '1104*1472';
// Models allowed to request SIZE_HIRES (comma-separated override: DSS_QWEN_HIRES_MODELS).
const HIRES_MODELS = new Set(
  (process.env.DSS_QWEN_HIRES_MODELS || 'qwen-image-2.1-pro').split(',').map((s) => s.trim()).filter(Boolean)
);
const CINEMATIC_LIGHT_ZH = '使用方向明确的主光和轻微的轮廓光，避免过曝。';
export function loadQwenApiKey(
  visionKeyPath = dataPath('private/.vision-api-key'),
  secretsPath = dataPath('private/providers.secrets.json')
) {
  if (process.env.DSS_QWEN_API_KEY) return process.env.DSS_QWEN_API_KEY.trim();
  if (process.env.DASHSCOPE_API_KEY) return process.env.DASHSCOPE_API_KEY.trim();

  if (visionKeyPath && fs.existsSync(visionKeyPath)) {
    try {
      const k = fs.readFileSync(visionKeyPath, 'utf8').trim();
      if (k) return k;
    } catch {}
  }

  if (secretsPath && fs.existsSync(secretsPath)) {
    try {
      const s = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
      if (s?.qwen?.apiKey) return String(s.qwen.apiKey).trim();
      if (s?.dashscope?.apiKey) return String(s.dashscope.apiKey).trim();
    } catch {}
  }

  return '';
}

function buildQwenReferenceContent(selectedReferences = [], maxRefs = 2) {
  const content = [];
  for (const ref of selectedReferences.slice(0, maxRefs)) {
    if (!ref?.absPath || !fs.existsSync(ref.absPath)) continue;
    const ext = path.extname(ref.absPath).toLowerCase();
    const mime =
      ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    const b64 = fs.readFileSync(ref.absPath).toString('base64');
    content.push({
      image: `data:${mime};base64,${b64}`,
    });
  }
  return content;
}

const VISION_USAGE_FILE =
  dataPath('state/vision-usage.jsonl');

function recordQwenImageUsage(json, modelId) {
  try {
    const dir = path.dirname(VISION_USAGE_FILE);
    if (!fs.existsSync(dir)) return;
    const usage = json?.usage || {};
    const promptTokens = Math.max(0, Number(usage.input_tokens || usage.prompt_tokens || 0));
    const completionTokens = Math.max(0, Number(usage.output_tokens || usage.completion_tokens || 0));
    const totalTokens = promptTokens + completionTokens;
    const costCny = modelId.includes('pro') ? 0.29 : 0.18;
    const row = {
      ts: Date.now(),
      provider: 'dashscope',
      kind: 'selfie_gen',
      model: modelId,
      prompt_tokens: promptTokens,
      cached_tokens: 0,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
      cost_cny: costCny,
    };
    fs.appendFileSync(VISION_USAGE_FILE, JSON.stringify(row) + '\n', 'utf8');
  } catch {}
}

function isCinematic(meta) {
  return !meta?.lookMode || meta.lookMode === 'cinematic';
}

export function buildQwenPrompt(compiledPrompt) {
  const meta = compiledPrompt.compiledMetadata || {};
  // 本次请求的结构化解析结果（手部 / 头身比 / 构图）；解析不到时为空。
  const intent = meta.promptIntent || {};
  const handClauseZh = buildHandClauseZh(intent);
  const compositionHintZh = intent.compositionHintZh || null;
  // 双保险：即使 compiledMetadata 来自旧路径，也在 Qwen 侧再覆盖一次头身比。
  const bodyCalibrationZh = applyBodyProportionOverride(
    meta.bodyGuardZh?.calibration || '自然的成年人比例',
    intent
  );
  const bodyLineZh = applyBodyProportionOverride(
    meta.bodyGuardZh?.line || '保持自然的人体比例。',
    intent
  );

  const v2 = meta.v2Compiled || null;
  const noHeadwear = /Headwear:\s*NONE/i.test(compiledPrompt.promptText || '');
  const hair = meta.customHairstyle || v2?.hairstyle?.prompt_zh || v2?.hairstyle?.name_zh;
  const hairAnchorText = [hair, noHeadwear ? '不戴头饰' : v2?.activeAccessories?.map(a=>a.name_zh).join('、')]
    .filter(Boolean).join('，');

  const baseStyleZh =
    v2?.qwenVisual?.style_instruction_zh ||
    v2?.visualPreset?.name_zh ||
    '日系高精二次元插画质感，背景自然景深虚化，光影通透。';
  // Watercolor presets keep their own look; everything else gets the cinematic block.
  const cinematicLook = isCinematic(meta);
  const useCinematic = CINEMATIC_ON && cinematicLook && !/水彩/.test(baseStyleZh);
  const useSoftDaily = CINEMATIC_ON && !cinematicLook && !/水彩/.test(baseStyleZh);

  const qwenPromptTextRaw = [
    '主体为用户配置的原创成年角色。仅按给出的参考素材和要求构图。',
    meta.appearance, bodyCalibrationZh, bodyLineZh, meta.skinToneZh, hairAnchorText,
    meta.hairOrHeadwearChanged ? '发型与配饰按本次要求。' : null,
    meta.cameraAngleZh, meta.framingGuardZh, compositionHintZh,
    meta.outfitDescription || meta.outfitNameZh, meta.pose, handClauseZh, meta.expressionPromptDesc,
    meta.scene, meta.timeSlot, meta.weather, meta.lighting, baseStyleZh,
    useCinematic ? CINEMATIC_LIGHT_ZH : useSoftDaily ? SOFT_DAILY_LIGHT_ZH : null,
  ].filter(Boolean).join('\n');
  // 按眼睛状态统一重写眼睛相关短语（睁眼时只去掉眨眼说明，其余不变）
  return rewriteForEyeState(qwenPromptTextRaw, meta.eyeState || 'open');
}

export async function generateViaQwenImage(compiledPrompt, options = {}) {
  const startTime = Date.now();
  const apiKey = options.apiKey || loadQwenApiKey(options.visionKeyPath, options.secretsPath);

  if (!apiKey) {
    return {
      ok: false,
      channel: 'qwen_image',
      errorCode: 'MISSING_QWEN_API_KEY',
      errorMessage: 'No DashScope / Qwen API key found.',
      latencyMs: Date.now() - startTime,
    };
  }

  if (options.bypassApprovalGate !== true) {
    const approval = checkAndConsumeQwenApproval({
      stateDir: options.stateDir,
      approvalStatePath: options.approvalStatePath,
    });
    if (!approval.approved) {
      return {
        ok: false,
        channel: 'qwen_image',
        approvalRequired: true,
        errorCode: 'QWEN_APPROVAL_REQUIRED',
        errorMessage: approval.reasonMessage,
        latencyMs: Date.now() - startTime,
      };
    }
  }

  const isPro =
    options.modelTier === 'nano_banana_pro' ||
    options.modelTier === 'qwen_image_3_pro' ||
    options.forcePro === true;

  const candidateModels = isPro ? QWEN_IMAGE_MODELS.pro : QWEN_IMAGE_MODELS.standard;
  const refItems = buildQwenReferenceContent(compiledPrompt.selectedReferences, 2);
  const qwenPromptText = buildQwenPrompt(compiledPrompt);

  const attemptErrors = [];

  // Hires only for models known to accept it (observed qwen-image-3.0 times out at
  // SIZE_HIRES and wastes ~60s per request; qwen-image-2.1-pro returns 1104x1472 fine).
  const baseSizes = [options.size || SIZE_DEFAULT];
  const hiresSizes =
    !options.size && CINEMATIC_ON && SIZE_HIRES !== SIZE_DEFAULT ? [SIZE_HIRES, SIZE_DEFAULT] : baseSizes;
  const attempts = candidateModels.flatMap((modelId) =>
    (HIRES_MODELS.has(modelId) ? hiresSizes : baseSizes).map((size) => ({ modelId, size }))
  );

  const totalBudgetMs = options.totalBudgetMs || 360000;
  for (const { modelId, size: reqSize } of attempts) {
    const remaining = totalBudgetMs - (Date.now() - startTime);
    if (remaining < 15000) {
      attemptErrors.push({ modelId, errorCode: 'TOTAL_BUDGET_EXHAUSTED', summary: `skipped: ${Math.round((Date.now() - startTime) / 1000)}s used of ${Math.round(totalBudgetMs / 1000)}s budget` });
      break;
    }
    const controller = new AbortController();
    const timeoutMs = Math.min(options.timeoutMs || 200000, remaining);
    const attemptStart = Date.now();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(
        'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: modelId,
            input: {
              messages: [
                {
                  role: 'user',
                  content: [...refItems, { text: qwenPromptText }],
                },
              ],
            },
            parameters: {
              size: reqSize,
              n: 1,
            },
          }),
          signal: controller.signal,
        }
      );
      clearTimeout(timer);

      const rawText = await res.text();
      if (!res.ok) {
        attemptErrors.push({
          modelId,
          status: res.status,
          elapsedMs: Date.now() - attemptStart,
          summary: rawText.slice(0, 250),
        });
        continue;
      }

      const json = JSON.parse(rawText);
      const contentList = json?.output?.choices?.[0]?.message?.content || [];
      const imgObj = contentList.find((c) => c?.image);

      if (!imgObj?.image) {
        attemptErrors.push({
          modelId,
          status: 200,
          summary: `No image URL in response: ${rawText.slice(0, 200)}`,
        });
        continue;
      }

      // Download generated PNG from DashScope OSS URL
      const imgRes = await fetch(imgObj.image, {
        signal: AbortSignal.timeout(30000),
      });
      if (!imgRes.ok) {
        attemptErrors.push({
          modelId,
          status: imgRes.status,
          summary: `Failed to download generated image from OSS (${imgRes.status})`,
        });
        continue;
      }

      const arrayBuf = await imgRes.arrayBuffer();
      const rawBuffer = Buffer.from(arrayBuf);
      const imageBuffer = (CINEMATIC_ON && isCinematic(compiledPrompt.compiledMetadata)) ? await cinematicPostProcess(rawBuffer) : rawBuffer;
      const imageSha256 = crypto.createHash('sha256').update(imageBuffer).digest('hex');

      recordQwenImageUsage(json, modelId);

      return {
        ok: true,
        channel: 'qwen_image',
        modelUsed: modelId,
        imageBuffer,
        imageSha256,
        mimeType: 'image/png',
        latencyMs: Date.now() - startTime,
        costUsd: modelId.includes('pro') ? 0.04 : 0.025,
        metadata: {
          requestId: json?.request_id || null,
          referenceCount: refItems.length,
          size: reqSize.replace('*', 'x'),
          postProcessed: imageBuffer !== rawBuffer,
        },
      };
    } catch (err) {
      clearTimeout(timer);
      attemptErrors.push({
        modelId,
        errorCode: 'NETWORK_OR_TIMEOUT',
        elapsedMs: Date.now() - attemptStart,
        summary: `${err?.name || 'Error'}: ${String(err?.message || err)} (timeout ${Math.round(timeoutMs / 1000)}s)`,
      });
    }
  }

  return {
    ok: false,
    channel: 'qwen_image',
    errorCode: 'QWEN_IMAGE_ALL_FAILED',
    errorMessage: attemptErrors[0]?.summary || 'All Qwen Image models failed.',
    attempts: attemptErrors,
    latencyMs: Date.now() - startTime,
  };
}
