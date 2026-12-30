import {getImageDimensions} from '../../../channels/image-size.mjs';
import { dataPath } from '../../../paths.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';

/**
 * Denia Selfie System (DSS) — Phase 5: Unified Image Processing Layer
 * ("统一图片处理层：人物一致性检查 → 图片审核 → 自拍归档前校验")
 */

const MAX_OUTBOUND_BYTES = 8 * 1024 * 1024; // 8 MB
const MIN_IMAGE_BYTES = 4096; // 4 KB

/**
 * Pure Node.js binary parser for PNG, JPEG, and WebP magic bytes and dimensions.
 */
export function inspectImageBinary(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < MIN_IMAGE_BYTES) {
    return {
      valid: false,
      reason: `Buffer too small (${buffer ? buffer.length : 0} bytes < ${MIN_IMAGE_BYTES} bytes)`,
    };
  }
  if (buffer.length > MAX_OUTBOUND_BYTES) {
    return {
      valid: false,
      reason: `Buffer exceeds 8MB outbound limit (${buffer.length} bytes)`,
    };
  }

  const size=getImageDimensions(buffer);
  const format=buffer.readUInt32BE(0)===0x89504e47?'png':buffer[0]===255?'jpeg':
    buffer.toString('ascii',8,12)==='WEBP'?'webp':null;
  if (!format || !size?.width || !size.height || size.width<256 || size.height<256 ||
      size.width*size.height>24000000) return {valid:false,reason:'Unsupported format or dimensions'};
  return {valid:true,format,...size,sizeBytes:buffer.length,mimeType:'image/'+format,
    ext:format==='jpeg'?'.jpg':'.'+format};
}

async function runOptionalVisionConsistencyAudit(buffer, mimeType, options = {}) {
  if (options.enableVisionAudit!==true) {
    return {
      checkedViaVisionApi: false,
      identityScore: null,
      passed: null,
      notes: 'No visual inspection requested.',
    };
  }

  try {
    const visionKey=options.visionKey || process.env.DSS_VISION_API_KEY;
    if (!visionKey) throw Error('VISION_CREDENTIAL_REQUIRED');
    if (!options.identityCriteria?.trim()) throw Error('VISION_CRITERIA_REQUIRED');
    const dataUri = `data:${mimeType};base64,${buffer.toString('base64')}`;
    const selectedModel = 'qwen-vl-max-latest';
    const res = await fetch(
        'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        {
          method: 'POST',redirect:'error',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${visionKey}`,
          },
          body: JSON.stringify({
            model: selectedModel,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'image_url', image_url: { url: dataUri } },
                  {
                    type: 'text',
                    text: `Check visual consistency, safety and facial integrity against the configured criteria. Return only JSON with passed (boolean), identityScore (0–1) and notes. Criteria: ${options.identityCriteria}`,
                  },
                ],
              },
            ],
            max_tokens: 120,
          }),
          signal: AbortSignal.timeout(12000),
        }
      );
    if (res.ok) {
      const data = await res.json();
      try {
        const usageFile = dataPath('state/vision-usage.jsonl');
        if (fs.existsSync(path.dirname(usageFile)) && data?.usage) {
          const pt = Math.max(0, Number(data.usage.prompt_tokens || 0));
          const ct = Math.max(0, Number(data.usage.completion_tokens || 0));
          const costCny = Number(((pt * 1.6 + ct * 6.4) / 1_000_000).toFixed(6));
          fs.appendFileSync(
            usageFile,
            JSON.stringify({
              ts: Date.now(),
              provider: 'dashscope',
              kind: 'selfie_qa',
              model: selectedModel,
              prompt_tokens: pt,
              cached_tokens: 0,
              completion_tokens: ct,
              total_tokens: pt + ct,
              cost_cny: costCny,
            }) + '\n',
            'utf8'
          );
        }
      } catch {}
      const content = data?.choices?.[0]?.message?.content || '';
      const match = content.match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        if (!Number.isFinite(parsed.identityScore) || parsed.identityScore<0 || parsed.identityScore>1 ||
            typeof parsed.passed!=='boolean') throw Error('INVALID_VISION_REPORT');
        return {
          checkedViaVisionApi: true,
          identityScore: parsed.identityScore,
          passed: parsed.passed === true,
          notes: String(parsed.notes || ''),
        };
      }
    }
  } catch {}

  return {
    checkedViaVisionApi: false,
    identityScore: 0,
    passed: false,
    notes: 'Requested visual audit unavailable.',
  };
}

/**
 * Full Unified Image Processing Pipeline:
 * 1. Binary & Format Validation
 * 2. Identity Consistency Check
 * 3. Size and duplicate checks
 */
export async function processAndAuditSelfieImage(imageBuffer, compiledPrompt, options = {}) {
  const binaryInfo = inspectImageBinary(imageBuffer);
  if (!binaryInfo.valid) {
    return {
      passed: false,
      stage: 'binary_validation',
      reason: binaryInfo.reason || 'Invalid image binary',
      binaryInfo,
    };
  }

  // Verify byte entropy (ensure image isn't solid black/white/corrupt)
  let nonZeroSamples = 0;
  const sampleStep = Math.max(1, Math.floor(imageBuffer.length / 256));
  for (let i = 0; i < imageBuffer.length; i += sampleStep) {
    if (imageBuffer[i] !== 0x00 && imageBuffer[i] !== 0xff) {
      nonZeroSamples++;
    }
  }
  if (nonZeroSamples < 20) {
    return {
      passed: false,
      stage: 'quality_audit',
      reason: 'Image buffer appears blank or low-entropy.',
      binaryInfo,
    };
  }

  const sha256 = crypto.createHash('sha256').update(imageBuffer).digest('hex');

  // Check duplicate hash if provided
  if (options.usedImageHashes && options.usedImageHashes.has(sha256)) {
    return {
      passed: false,
      stage: 'deduplication',
      reason: `Duplicate image SHA-256 detected (${sha256.slice(0, 12)})`,
      sha256,
      binaryInfo,
    };
  }

  const visionAudit = await runOptionalVisionConsistencyAudit(
    imageBuffer,
    binaryInfo.mimeType,
    {...options, identityCriteria: options.identityCriteria ?? compiledPrompt?.compiledMetadata?.identityCriteria}
  );

  if (options.enableVisionAudit===true && (!visionAudit.passed || visionAudit.identityScore < 0.65)) {
    return {
      passed: false,
      stage: 'identity_consistency_check',
      reason: `Identity consistency check failed (score=${visionAudit.identityScore}): ${visionAudit.notes}`,
      sha256,
      binaryInfo,
      visionAudit,
    };
  }

  return {
    passed: true,
    stage: 'completed',
    sha256,
    binaryInfo,
    identityCheck: {
      passed: visionAudit.passed,
      score: visionAudit.identityScore,
      checkedViaVisionApi: visionAudit.checkedViaVisionApi,
      notes: visionAudit.notes,
    },
    safetyAudit: {
      passed: null,
      outboundCompliant: binaryInfo.sizeBytes <= MAX_OUTBOUND_BYTES,
    },
  };
}
