import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Unified Selfie Archive Manager — Phase 5
 * Single source of truth for selfie history & metadata across all backends
 * (qwen_image, anima_local, stable_diffusion_local).
 */
export class SelfieArchiveManager {
  constructor(indexPath) {
    this.indexPath = indexPath;
    fs.mkdirSync(path.dirname(indexPath), { recursive: true });
    if (!fs.existsSync(indexPath)) {
      fs.writeFileSync(indexPath, JSON.stringify({ schema_version: '2.0.0', items: [] }, null, 2), 'utf8');
    }
  }

  _load() {
    return JSON.parse(fs.readFileSync(this.indexPath, 'utf8'));
  }

  _save(data) {
    fs.writeFileSync(this.indexPath, JSON.stringify(data, null, 2), 'utf8');
  }

  recordSelfie({
    selfie_id,
    file_path,
    backend,
    backend_version,
    workflow_version = 'v2.0',
    compiledIntent,
    qa_result,
    latency_ms = null,
    vram_peak_mb = null,
    allow_cloud_upload = false,
  }) {
    const data = this._load();
    const sha256 = file_path && fs.existsSync(file_path)
      ? crypto.createHash('sha256').update(fs.readFileSync(file_path)).digest('hex')
      : null;

    const entry = {
      selfie_id: selfie_id || `selfie_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      created_at: new Date().toISOString(),
      backend,
      backend_version,
      workflow_version,
      file_path,
      sha256,
      identity_profile: compiledIntent.identity_profile,
      hairstyle_id: compiledIntent.hairstyle_id,
      outfit_id: compiledIntent.outfit_id,
      visual_preset_id: compiledIntent.visual_preset_id,
      rendering_style: compiledIntent.rendering_style,
      effects: compiledIntent.effects,
      lighting: compiledIntent.lighting,
      qa_result,
      telemetry: { latency_ms, vram_peak_mb },
      privacy: { allow_cloud_upload: Boolean(allow_cloud_upload) },
    };

    data.items.push(entry);
    this._save(data);
    return entry;
  }

  listAll() {
    return this._load().items || [];
  }
}
