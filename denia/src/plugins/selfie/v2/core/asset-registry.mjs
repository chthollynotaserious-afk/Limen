import fs from 'node:fs';
import path from 'node:path';

/**
 * AssetRegistry — Phase 2 Unified Asset & Identity Loader
 * Decouples identity constraints, hairstyles, wardrobe, accessories, and visual presets
 * from generation backends and long-term conversation memory.
 */
export class AssetRegistry {
  constructor(assetsRoot) {
    this.assetsRoot = assetsRoot;
    this.identity = this._readJson(path.join(assetsRoot, 'identity', 'identity_constraints.json'));
    this.hairstyles = this._readCatalog(path.join(assetsRoot, 'hairstyles', 'catalog.json'));
    this.wardrobe = this._readCatalog(path.join(assetsRoot, 'wardrobe', 'catalog.json'));
    this.accessories = this._readCatalog(path.join(assetsRoot, 'accessories', 'catalog.json'));
    this.visualPresets = this._readCatalog(path.join(assetsRoot, 'visual_presets', 'catalog.json'));
  }

  _readJson(filePath) {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  }

  _readCatalog(filePath) {
    const raw = this._readJson(filePath);
    const map = new Map();
    for (const item of raw.items || []) {
      if (item?.id) map.set(item.id, item);
    }
    return map;
  }

  getHairstyle(id) {
    return this.hairstyles.get(id) || null;
  }

  getOutfit(id) {
    return this.wardrobe.get(id) || null;
  }

  getAccessory(id) {
    return this.accessories.get(id) || null;
  }

  getVisualPreset(id) {
    return this.visualPresets.get(id) || null;
  }

  resolveReferencePath(filename) {
    const root = this.identity.reference_root;
    if (!root || !filename) return null;
    const abs = path.join(root, filename);
    return fs.existsSync(abs) ? abs : null;
  }

  listSummary() {
    return {
      character_id: this.identity.character_id,
      hairstyles_count: this.hairstyles.size,
      wardrobe_count: this.wardrobe.size,
      accessories_count: this.accessories.size,
      visual_presets_count: this.visualPresets.size,
    };
  }
}
