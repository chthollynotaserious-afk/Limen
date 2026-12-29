import { dataPath } from '../../../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Denia Selfie System (DSS) — Primary Channel: Google Gemini Image API Provider
 *
 * Supports:
 * - `flash_lite_1k`   -> economical 1K image generation (`gemini-3.1-flash-lite-image` -> `gemini-nano-banana-2.1` -> `gemini-3.1-flash-image` -> `gemini-2.5-flash-image`)
 * - `nano_banana_2_1` -> `gemini-nano-banana-2.1` -> `gemini-3.1-flash-image`
 * - `nano_banana_2`   -> `gemini-3.1-flash-image` -> `gemini-nano-banana-2.1` -> `gemini-2.5-flash-image`
 * - `nano_banana_pro` -> `gemini-3-pro-image` -> `gemini-3-pro-image-preview`
 *
 * Features:
 * - Automatic normalization of Google `AQ.` Express keys (without ever logging or returning keys)
 * - Multimodal reference image injection (`inlineData` base64 parts from `DENIA_HOME/selfies/reference/`)
 * - Explicit 1K resolution & 3:4 aspect ratio configuration (`imageConfig`)
 * - Full usage telemetry: `model`, `inputTokens`, `outputTokens`, `imageCount`, `resolution`, `costUsd`
 * - Structured error classification (402 credits depleted, 429 quota/rate limit, 403, safety, timeout)
 */

export const MODEL_CATALOG = {
  flash_lite_1k: {
    tier: 'flash_lite_1k',
    googleModelIds: [
      'gemini-3.1-flash-lite-image',
      'gemini-nano-banana-2.1',
      'gemini-3.1-flash-image',
      'gemini-2.5-flash-image',
    ],
    openRouterModelId: 'google/gemini-nano-banana-2.1',
    estimatedCostUsd: 0.02,
    inputUsdPer1M: 0.25,
    outputUsdPer1M: 1.50,
    per1kImageUsd: 0.02,
  },
  nano_banana_2_1: {
    tier: 'nano_banana_2_1',
    googleModelIds: ['gemini-nano-banana-2.1', 'gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image'],
    openRouterModelId: 'google/gemini-nano-banana-2.1',
    estimatedCostUsd: 0.045,
    inputUsdPer1M: 0.50,
    outputUsdPer1M: 3.00,
    per1kImageUsd: 0.045,
  },
  nano_banana_2: {
    tier: 'nano_banana_2',
    googleModelIds: ['gemini-3.1-flash-image', 'gemini-nano-banana-2.1', 'gemini-2.5-flash-image'],
    openRouterModelId: 'google/gemini-3.1-flash-image',
    estimatedCostUsd: 0.045,
    inputUsdPer1M: 0.50,
    outputUsdPer1M: 3.00,
    per1kImageUsd: 0.045,
  },
  nano_banana_pro: {
    tier: 'nano_banana_pro',
    googleModelIds: ['gemini-3-pro-image', 'gemini-3-pro-image-preview'],
    openRouterModelId: 'google/gemini-3-pro-image',
    estimatedCostUsd: 0.134,
    inputUsdPer1M: 2.00,
    outputUsdPer1M: 12.00,
    per1kImageUsd: 0.134,
  },
};

export function normalizeGeminiApiKey(rawKey = '') {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('Ab8') && !trimmed.startsWith('AQ.')) {
    return `AQ.${trimmed}`;
  }
  return trimmed;
}

export function loadProviderSecrets(secretsPath = dataPath('private/providers.secrets.json')) {
  const envGeminiKey =
    process.env.DSS_GEMINI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    '';
  const envOpenRouterKey = process.env.DSS_OPENROUTER_API_KEY || process.env.OPENROUTER_API_KEY || '';

  let fileData = {};
  if (secretsPath && fs.existsSync(secretsPath)) {
    try {
      fileData = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    } catch {}
  }

  return {
    geminiApiKey: normalizeGeminiApiKey(envGeminiKey || fileData?.gemini?.apiKey || ''),
    geminiBaseUrl:
      fileData?.gemini?.baseUrl || 'https://generativelanguage.googleapis.com/v1beta',
    openRouterApiKey: String(envOpenRouterKey || fileData?.openrouter?.apiKey || '').trim(),
  };
}

function redactErrorText(text = '') {
  return String(text || '').replace(/key=[^&\s"']+/gi, 'key=[REDACTED]');
}

function classifyGeminiError(status, errorBodyText = '') {
  const safeText = redactErrorText(errorBodyText);
  const lower = safeText.toLowerCase();
  if (status === 402 || lower.includes('prepayment credits are depleted')) {
    return {
      errorCode: 'CREDITS_DEPLETED_402',
      retryable: false,
      summary: 'Gemini API prepayment credits are depleted (HTTP 402 RESOURCE_EXHAUSTED).',
    };
  }
  if (status === 429) {
    if (lower.includes('free_tier') && lower.includes('limit: 0')) {
      return {
        errorCode: 'QUOTA_FREE_TIER_LIMIT_0',
        retryable: false,
        summary:
          'Google AI Studio Free Tier has limit: 0 for image generation; link Cloud Billing to unlock paid API quota.',
      };
    }
    return {
      errorCode: 'RATE_LIMITED_429',
      retryable: true,
      summary: 'Gemini API rate limit or quota exceeded (HTTP 429).',
    };
  }
  if (status === 400 && lower.includes('api_key_invalid')) {
    return {
      errorCode: 'INVALID_API_KEY',
      retryable: false,
      summary: 'Gemini API key is invalid.',
    };
  }
  if (status === 403) {
    return {
      errorCode: 'PERMISSION_DENIED_403',
      retryable: false,
      summary: 'Gemini API permission denied (HTTP 403).',
    };
  }
  if (lower.includes('safety') || lower.includes('blocked')) {
    return {
      errorCode: 'SAFETY_BLOCKED',
      retryable: false,
      summary: 'Generation blocked by safety filter.',
    };
  }
  return {
    errorCode: `HTTP_${status || 'ERROR'}`,
    retryable: status >= 500,
    summary: `Gemini API returned HTTP ${status}: ${safeText.slice(0, 200)}`,
  };
}

function buildReferenceParts(selectedReferences = []) {
  const parts = [];
  for (const ref of selectedReferences) {
    if (!ref?.absPath || !fs.existsSync(ref.absPath)) continue;
    const ext = path.extname(ref.absPath).toLowerCase();
    const mimeType =
      ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    const data = fs.readFileSync(ref.absPath).toString('base64');
    parts.push({
      inlineData: {
        mimeType,
        data,
      },
    });
  }
  return parts;
}

function parseImageResolution(buffer, fallback = '1K') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return fallback;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return `${buffer.readUInt32BE(16)}x${buffer.readUInt32BE(20)}`;
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    let offset = 2;
    while (offset < buffer.length - 9) {
      if (buffer[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = buffer[offset + 1];
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        const h = buffer.readUInt16BE(offset + 5);
        const w = buffer.readUInt16BE(offset + 7);
        return `${w}x${h}`;
      }
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
      } else {
        const segLen = buffer.readUInt16BE(offset + 2);
        if (segLen < 2) break;
        offset += 2 + segLen;
      }
    }
  }
  return fallback;
}

function estimateGeminiCostUsd(spec, { inputTokens = 0, outputTokens = 0, imageCount = 1 } = {}) {
  if (inputTokens > 0 || outputTokens > 0) {
    const tokenCost =
      (inputTokens * (spec.inputUsdPer1M || 0.25) +
        outputTokens * (spec.outputUsdPer1M || 1.50)) /
      1_000_000;
    const baseImageCost = (spec.per1kImageUsd || spec.estimatedCostUsd || 0.02) * Math.max(1, imageCount);
    return Number(Math.max(tokenCost, baseImageCost).toFixed(6));
  }
  return Number(((spec.estimatedCostUsd || 0.02) * Math.max(1, imageCount)).toFixed(6));
}

async function callGoogleOfficialGenerateContent({
  modelId,
  apiKey,
  baseUrl,
  promptText,
  referenceParts,
  aspectRatio = '3:4',
  imageSize = '1K',
  timeoutMs = 45000,
}) {
  const url = `${baseUrl.replace(/\/$/, '')}/models/${modelId}:generateContent?key=${encodeURIComponent(
    apiKey
  )}`;

  const payload = {
    contents: [
      {
        role: 'user',
        parts: [...referenceParts, { text: promptText }],
      },
    ],
    generationConfig: {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: {
        aspectRatio,
        imageSize,
      },
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);

    const rawText = await res.text();
    if (!res.ok) {
      const classified = classifyGeminiError(res.status, rawText);
      return {
        ok: false,
        status: res.status,
        ...classified,
      };
    }

    const json = JSON.parse(rawText);
    const usage = json?.usageMetadata || {};
    const inputTokens = Math.max(0, Number(usage.promptTokenCount || 0));
    const outputTokens = Math.max(0, Number(usage.candidatesTokenCount || 0));
    const totalTokens = Math.max(0, Number(usage.totalTokenCount || inputTokens + outputTokens));

    const candidate = json?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const imageParts = parts.filter((p) => p?.inlineData?.data);
    const imagePart = imageParts[0];

    if (!imagePart) {
      const finishReason = candidate?.finishReason || 'NO_IMAGE_PART';
      return {
        ok: false,
        errorCode: finishReason === 'SAFETY' ? 'SAFETY_BLOCKED' : 'EMPTY_IMAGE_RESPONSE',
        retryable: false,
        inputTokens,
        outputTokens,
        totalTokens,
        imageCount: 0,
        summary: `Model ${modelId} returned no inlineData image part (finishReason=${finishReason}).`,
      };
    }

    const imageBuffer = Buffer.from(imagePart.inlineData.data, 'base64');
    const imageSha256 = crypto.createHash('sha256').update(imageBuffer).digest('hex');
    const resolution = parseImageResolution(imageBuffer, imageSize);

    return {
      ok: true,
      modelUsed: modelId,
      imageBuffer,
      imageSha256,
      mimeType: imagePart.inlineData.mimeType || 'image/png',
      resolution,
      inputTokens,
      outputTokens,
      totalTokens,
      imageCount: imageParts.length,
    };
  } catch (err) {
    clearTimeout(timer);
    const isTimeout = err?.name === 'AbortError' || String(err?.message).includes('abort');
    return {
      ok: false,
      errorCode: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
      retryable: true,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      imageCount: 0,
      summary: isTimeout
        ? `Request to ${modelId} timed out after ${timeoutMs}ms`
        : `Network error calling ${modelId}: ${redactErrorText(err?.message || err)}`,
    };
  }
}

export async function generateViaGeminiApi(compiledPrompt, options = {}) {
  const startTime = Date.now();
  const secrets = loadProviderSecrets(options.secretsPath);
  const apiKey = normalizeGeminiApiKey(options.apiKey || secrets.geminiApiKey);
  const baseUrl = options.baseUrl || secrets.geminiBaseUrl;

  const requestedTier =
    options.modelTier && MODEL_CATALOG[options.modelTier]
      ? options.modelTier
      : 'flash_lite_1k';

  if (!apiKey) {
    return {
      ok: false,
      channel: 'gemini_api',
      errorCode: 'MISSING_API_KEY',
      retryable: false,
      errorMessage: 'No Gemini API Key configured in providers.secrets.json or environment.',
      inputTokens: 0,
      outputTokens: 0,
      imageCount: 0,
      costUsd: 0,
      latencyMs: Date.now() - startTime,
    };
  }

  const referenceParts = buildReferenceParts(compiledPrompt.selectedReferences);

  const tierChain =
    requestedTier === 'nano_banana_pro'
      ? ['nano_banana_pro', 'flash_lite_1k']
      : [requestedTier];

  const attemptErrors = [];

  for (const tier of tierChain) {
    const spec = MODEL_CATALOG[tier];
    for (const modelId of spec.googleModelIds) {
      const result = await callGoogleOfficialGenerateContent({
        modelId,
        apiKey,
        baseUrl,
        promptText: compiledPrompt.promptText,
        referenceParts,
        aspectRatio: options.aspectRatio || '3:4',
        imageSize: options.imageSize || '1K',
        timeoutMs: options.timeoutMs || 45000,
      });

      if (result.ok) {
        const costUsd = estimateGeminiCostUsd(spec, {
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          imageCount: result.imageCount,
        });
        return {
          ok: true,
          channel: 'gemini_api',
          tierUsed: tier,
          modelUsed: result.modelUsed,
          imageBuffer: result.imageBuffer,
          imageSha256: result.imageSha256,
          mimeType: result.mimeType,
          resolution: result.resolution,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          totalTokens: result.totalTokens,
          imageCount: result.imageCount,
          latencyMs: Date.now() - startTime,
          costUsd,
          metadata: {
            referenceCount: referenceParts.length,
            downgradedFromPro: requestedTier === 'nano_banana_pro' && tier !== 'nano_banana_pro',
          },
        };
      }

      attemptErrors.push({
        modelId,
        errorCode: result.errorCode,
        retryable: Boolean(result.retryable),
        summary: result.summary,
      });

      // Project-wide non-retryable errors: break immediately so router can failover to Qwen
      if (
        result.errorCode === 'CREDITS_DEPLETED_402' ||
        result.errorCode === 'QUOTA_FREE_TIER_LIMIT_0' ||
        result.errorCode === 'INVALID_API_KEY' ||
        result.errorCode === 'PERMISSION_DENIED_403'
      ) {
        break;
      }
    }
    if (
      attemptErrors.some(
        (e) =>
          e.errorCode === 'CREDITS_DEPLETED_402' ||
          e.errorCode === 'QUOTA_FREE_TIER_LIMIT_0' ||
          e.errorCode === 'INVALID_API_KEY' ||
          e.errorCode === 'PERMISSION_DENIED_403'
      )
    ) {
      break;
    }
  }

  const primaryError = attemptErrors[0] || {
    errorCode: 'UNKNOWN_GEMINI_ERROR',
    retryable: false,
    summary: 'All Gemini image model attempts failed.',
  };

  return {
    ok: false,
    channel: 'gemini_api',
    modelUsed: primaryError.modelId || null,
    errorCode: primaryError.errorCode,
    retryable: Boolean(primaryError.retryable),
    errorMessage: primaryError.summary,
    attempts: attemptErrors,
    inputTokens: 0,
    outputTokens: 0,
    imageCount: 0,
    costUsd: 0,
    latencyMs: Date.now() - startTime,
  };
}