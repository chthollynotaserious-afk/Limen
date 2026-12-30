import {inspectImageBinary} from '../../src/image-processor.mjs';
import fs from 'node:fs';

/**
 * VisualQA — Phase 5 Post-Generation Inspection
 * Uses Qwen3.8 (`qwen3.8-flash`) when DashScope key is available,
 * with deterministic offline fallback for local/unit testing.
 * Enforces bounded repair attempts (max 1) and localized fix hints.
 */

const QA_PROMPT = `Inspect this anime selfie image against the target visual plan.
Check 7 items:
1. identity_consistency (use only the current visual plan)
2. hairstyle_accuracy (matches target hairstyle, no unintended locked bangs)
3. outfit_accuracy (matches target outfit & materials)
4. physics_plausibility (breath vapor/steam origin, translucency, no thick smoke)
5. lighting_consistency (key/rim light matches scene, bloom does not wash out face)
6. art_style (matches requested style without breaking face identity)
7. image_integrity (hands, face, edges, artifacts)
Reply ONLY in JSON:
{"passed":true,"score":0.94,"failed_items":[],"repair_suggestion":null}`;

export async function inspectGeneratedImage(imagePath, compiledIntent, options = {}) {
  if (!imagePath || !fs.existsSync(imagePath)) {
    return {
      passed: false,
      score: 0,
      failed_items: ['image_integrity'],
      repair_suggestion: 'Image file missing on disk.',
      qa_model: 'deterministic-binary-check',
    };
  }

  const stat = fs.lstatSync(imagePath);
  if (!stat.isFile() || stat.nlink!==1 || stat.size < 4096 || stat.size>8388608) {
    return {
      passed: false,
      score: 0,
      failed_items: ['image_integrity'],
      repair_suggestion: 'Image file too small / corrupt.',
      qa_model: 'deterministic-binary-check',
    };
  }

  const bytes=fs.readFileSync(imagePath);
  const binary=inspectImageBinary(bytes);
  if (!binary.valid) return {passed:false,score:0,qa_model:'binary',failed_items:['image_integrity']};
  const apiKey=options.apiKey||'';
  if (!apiKey || options.offline===true) return {
    passed:null,score:null,visualReview:'skipped',binaryVerified:true,failed_items:[],
    repair_suggestion:null,qa_model:'binary',checked_dimensions:['format','size','dimensions'],
  };

  const baseUrl = (options.baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, '');
  const model = options.model || 'qwen3.8-flash';
  const selectedModel = model;
  const b64 = bytes.toString('base64');
  const dataUri = `data:${binary.mimeType};base64,${b64}`;

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',redirect:'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'image_url', image_url: { url: dataUri } },
              {
                type: 'text',
                text: `${QA_PROMPT}\nTarget identity=${compiledIntent.compiled_sections?.identity ?? "unspecified"}, hairstyle=${compiledIntent.hairstyle_id}, outfit=${compiledIntent.outfit_id}, style=${compiledIntent.rendering_style}`,
              },
            ],
          },
        ],
        max_tokens: 220,
      }),
      signal: AbortSignal.timeout(options.timeoutMs || 15000),
    });


    if (!res.ok) {
      throw new Error('AUX_QA_UNAVAILABLE');
    }
    const data = await res.json();
    const content = data?.choices?.[0]?.message?.content || '';
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) {
      throw new Error('AUX_QA_INVALID');
    }
    const parsed = JSON.parse(match[0]);
    if (typeof parsed?.passed !== 'boolean' || !Number.isFinite(parsed.score) || parsed.score<0 || parsed.score>1) throw new Error('AUX_QA_INVALID');
    return {
      passed: parsed.passed !== false,
      score: parsed.score,
      failed_items: Array.isArray(parsed.failed_items) ? parsed.failed_items : [],
      repair_suggestion: parsed.repair_suggestion || null,
      qa_model: selectedModel,
    };
  } catch {
    return { passed: false, score: 0, failed_items: ['qa_unavailable'], repair_suggestion: null, qa_model: selectedModel };
  }
}

export function decideRepairAction(qaResult, attemptCount = 0, maxRepairs = 1) {
  if (qaResult?.passed==null || qaResult.failed_items?.includes('qa_unavailable')) {
    return { action: 'reject_max_retries', attempt: attemptCount, reason: 'Visual QA unavailable' };
  }
  if (qaResult.passed) {
    return { action: 'accept', attempt: attemptCount };
  }
  if (attemptCount >= maxRepairs) {
    return {
      action: 'reject_max_retries',
      attempt: attemptCount,
      reason: `QA failed after ${attemptCount} repair attempt(s): ${(qaResult.failed_items || []).join(', ')}`,
    };
  }
  return {
    action: 'localized_repair',
    attempt: attemptCount + 1,
    target_regions: qaResult.failed_items || [],
    suggestion: qaResult.repair_suggestion || 'Apply localized inpaint/refinement.',
  };
}
