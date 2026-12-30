import { dataPath } from '../../../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Denia Selfie System (DSS) — Phase 4 Primary Channel: Google Flow Provider
 *
 * Supports two compliant modes for the Primary Channel ("Google Flow — Nano Banana Pro / 2.1"):
 * 1. Flow Staged Pool Mode (`flowInboxDir`, default `DENIA_HOME/selfies/flow-inbox`):
 *    Matches pre-generated or user-synced Google Flow images (created with Google AI Pro subscription credits)
 *    by expression / outfit / scene tags at $0 API cost.
 * 2. Custom Sanctioned Gateway Mode (`flowEndpointUrl`):
 *    If a sanctioned HTTP bridge/endpoint is configured, dispatches the compiled request to it.
 *
 * When no matching Flow asset or endpoint is available, returns `fallbackEligible: true` so the
 * Selfie Orchestrator seamlessly switches to the Backup Channel (`Gemini API`).
 */

const ALLOWED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

export async function generateViaGoogleFlow(compiledPrompt, options = {}) {
  const startTime = Date.now();
  const flowInboxDir = options.flowInboxDir || dataPath('selfies/flow-inbox');
  const flowEndpointUrl = options.flowEndpointUrl || process.env.DSS_FLOW_ENDPOINT_URL || '';
  const usedHashes = options.usedImageHashes || new Set();
  const consumeOnUse = options.consumeOnUse !== false;

  // Mode 1: Check if a sanctioned HTTP Flow Endpoint is configured
  if (flowEndpointUrl) {
    try {
      const controller = new AbortController();
      const timeoutMs = options.timeoutMs || 35000;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(flowEndpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: compiledPrompt.promptText,
          negativePrompt: compiledPrompt.negativePromptText,
          metadata: compiledPrompt.compiledMetadata,
          model: options.modelTier === 'nano_banana_pro' ? 'nano_banana_pro' : 'nano_banana_2.1',
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.ok) {
        const data = await res.json();
        if (data?.imageBase64) {
          const imageBuffer = Buffer.from(data.imageBase64, 'base64');
          return {
            ok: true,
            channel: 'google_flow',
            mode: 'endpoint',
            modelUsed: data.modelUsed || 'google_flow_nano_banana_2.1',
            imageBuffer,
            mimeType: data.mimeType || 'image/png',
            latencyMs: Date.now() - startTime,
            costUsd: 0,
            metadata: {
              source: 'google_flow_endpoint',
              subscriptionCreditUsed: true,
            },
          };
        }
      }
    } catch (err) {
      // Endpoint unreachable or timed out; fall through to Flow Inbox check
    }
  }

  // Mode 2: Check Flow Staged Pool (`flow-inbox`)
  if (!fs.existsSync(flowInboxDir)) {
    return {
      ok: false,
      channel: 'google_flow',
      errorCode: 'FLOW_INBOX_EMPTY',
      errorMessage: 'Google Flow staged inbox directory does not exist or is empty.',
      fallbackEligible: true,
      latencyMs: Date.now() - startTime,
    };
  }

  const entries = fs
    .readdirSync(flowInboxDir)
    .filter((f) => ALLOWED_IMAGE_EXTS.has(path.extname(f).toLowerCase()))
    .sort();

  if (entries.length === 0) {
    return {
      ok: false,
      channel: 'google_flow',
      errorCode: 'FLOW_NO_STAGED_ASSET',
      errorMessage: 'No staged Google Flow images available in flow-inbox.',
      fallbackEligible: true,
      latencyMs: Date.now() - startTime,
    };
  }

  const targetExpr = String(compiledPrompt.compiledMetadata?.expression || '').toLowerCase();
  const targetOutfit = String(compiledPrompt.compiledMetadata?.outfit || '').toLowerCase();
  const targetLocation = String(compiledPrompt.compiledMetadata?.location || '').toLowerCase();

  let bestCandidate = null;
  let bestScore = -1;

  for (const file of entries) {
    const fullPath = path.join(flowInboxDir, file);
    const stat = fs.statSync(fullPath);
    if (!stat.isFile() || stat.size < 4096) continue;

    const buf = fs.readFileSync(fullPath);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    if (usedHashes.has(sha256)) continue;

    // Check optional sidecar metadata JSON (<basename>.json)
    const sidecarPath = path.join(
      flowInboxDir,
      path.basename(file, path.extname(file)) + '.json'
    );
    let sidecar = {};
    if (fs.existsSync(sidecarPath)) {
      try {
        sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
      } catch {}
    }

    const nameLower = file.toLowerCase();
    let score = 0; // 起步分 0，零匹配不再被选中
    if (
      targetExpr &&
      (nameLower.includes(targetExpr) ||
        String(sidecar.expression || '').toLowerCase() === targetExpr)
    ) {
      score += 5;
    }
    if (
      targetOutfit &&
      (nameLower.includes(targetOutfit) ||
        String(sidecar.outfit || '').toLowerCase() === targetOutfit)
    ) {
      score += 4;
    }
    if (
      targetLocation &&
      (nameLower.includes(targetLocation) ||
        String(sidecar.location || '').toLowerCase() === targetLocation)
    ) {
      score += 3;
    }

    if (score > bestScore) {
      bestScore = score;
      bestCandidate = { file, fullPath, sidecarPath, sidecar, buf, sha256 };
    }
  }

  if (bestCandidate && bestScore < 3) {
    return {
      ok: false,
      channel: 'google_flow',
      errorCode: 'FLOW_NO_MATCHING_ASSET',
      errorMessage: 'No staged Google Flow image matches the requested expression/outfit/location.',
      fallbackEligible: true,
      latencyMs: Date.now() - startTime,
    };
  }
  if (!bestCandidate) {
    return {
      ok: false,
      channel: 'google_flow',
      errorCode: 'FLOW_ALL_STAGED_ASSETS_USED',
      errorMessage: 'All images in flow-inbox have already been used (deduplicated).',
      fallbackEligible: true,
      latencyMs: Date.now() - startTime,
    };
  }

  // Optionally move consumed file to flow-inbox/consumed/ so it isn't reused
  if (consumeOnUse) {
    const consumedDir = path.join(flowInboxDir, 'consumed');
    fs.mkdirSync(consumedDir, { recursive: true });
    try {
      fs.renameSync(
        bestCandidate.fullPath,
        path.join(consumedDir, bestCandidate.file)
      );
      if (fs.existsSync(bestCandidate.sidecarPath)) {
        fs.renameSync(
          bestCandidate.sidecarPath,
          path.join(consumedDir, path.basename(bestCandidate.sidecarPath))
        );
      }
    } catch {}
  }

  return {
    ok: true,
    channel: 'google_flow',
    mode: 'flow_inbox',
    modelUsed: bestCandidate.sidecar?.model || 'google_flow_nano_banana_2.1',
    imageBuffer: bestCandidate.buf,
    imageSha256: bestCandidate.sha256,
    mimeType: getMimeType(bestCandidate.file),
    latencyMs: Date.now() - startTime,
    costUsd: 0,
    metadata: {
      source: 'google_flow_inbox',
      sourceFile: bestCandidate.file,
      matchScore: bestScore,
      subscriptionCreditUsed: true,
    },
  };
}
