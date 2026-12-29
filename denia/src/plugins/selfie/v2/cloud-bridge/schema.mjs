/**
 * Denia Selfie & Visual System — Phase 1 Unified Schema & Validation
 * No Gemini backend. Default backend is always cloud `qwen_image`.
 */

export const IMAGE_BACKENDS = Object.freeze([
  'qwen_image',
  'anima_local',
  'stable_diffusion_local',
]);

export const BACKEND_MODES = Object.freeze([
  'QWEN_CLOUD',
  'LOCAL_ANIMA',
  'LOCAL_SD',
  'TRANSITIONING',
  'ERROR',
]);

export const JOB_STATUSES = Object.freeze([
  'QUEUED',
  'DISPATCHED',
  'RUNNING',
  'COMPLETED',
  'FAILED',
  'INTERRUPTED',
]);

export const DEFAULT_LEASE_TTL_MS = 60_000;
export const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MB JSON limit for Phase 1 control/job payloads

export function modeToBackend(mode) {
  if (mode === 'LOCAL_ANIMA') return 'anima_local';
  if (mode === 'LOCAL_SD') return 'stable_diffusion_local';
  return 'qwen_image';
}

export function engineToMode(engine) {
  if (engine === 'anima' || engine === 'anima_local' || engine === 'LOCAL_ANIMA') {
    return 'LOCAL_ANIMA';
  }
  if (engine === 'sd' || engine === 'stable_diffusion' || engine === 'stable_diffusion_local' || engine === 'LOCAL_SD') {
    return 'LOCAL_SD';
  }
  return null;
}

export function isLocalBackend(backend) {
  return backend === 'anima_local' || backend === 'stable_diffusion_local';
}

export function validateSelfieJobInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Job payload must be a JSON object.' };
  }
  const identityProfile = typeof raw.identity_profile === 'string' && raw.identity_profile.trim()
    ? raw.identity_profile.trim()
    : 'default';

  const appearance = raw.appearance && typeof raw.appearance === 'object' && !Array.isArray(raw.appearance)
    ? raw.appearance
    : {};
  const scene = raw.scene && typeof raw.scene === 'object' && !Array.isArray(raw.scene)
    ? raw.scene
    : {};
  const visualStyle = raw.visual_style && typeof raw.visual_style === 'object' && !Array.isArray(raw.visual_style)
    ? raw.visual_style
    : {};
  const effects = Array.isArray(raw.effects) ? raw.effects : [];
  const references = Array.isArray(raw.references)
    ? raw.references.filter((r) => r && typeof r.asset_id === 'string' && typeof r.role === 'string')
    : [];

  const allowCloudUpload = Boolean(raw.privacy_policy?.allow_cloud_upload === true);

  return {
    ok: true,
    value: {
      identity_profile: identityProfile,
      appearance,
      scene,
      visual_style: visualStyle,
      effects,
      references,
      privacy_policy: {
        allow_cloud_upload: allowCloudUpload,
      },
      prompt_hint: typeof raw.prompt_hint === 'string' ? raw.prompt_hint.slice(0, 2000) : '',
    },
  };
}

export function validateHealthCheckPayload(health) {
  if (!health || typeof health !== 'object' || Array.isArray(health)) {
    return { ok: false, error: 'Missing local health check payload.' };
  }
  if (health.comfyui_reachable !== true) {
    return { ok: false, error: 'ComfyUI API is not reachable.' };
  }
  if (health.workflow_ready !== true) {
    return { ok: false, error: 'Selected local workflow/model is not ready.' };
  }
  if (health.gpu_ok === false) {
    return { ok: false, error: 'GPU VRAM check failed.' };
  }
  return { ok: true };
}
