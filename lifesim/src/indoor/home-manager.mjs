import {lifeAsset} from '../paths.mjs';
import fs from 'node:fs';
import { assertNoResidentialLeak } from '../security/privacy-guard.mjs';

export const DEFAULT_HOME_CONFIG_PATH = lifeAsset('home.fixture.json');

export function loadHomeConfig(configPath = DEFAULT_HOME_CONFIG_PATH) {
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  assertNoResidentialLeak(parsed.areaLabel, 'homeConfig.areaLabel');
  return parsed;
}

export function getZone(homeConfig, zoneId) {
  const zones = Array.isArray(homeConfig?.zones) ? homeConfig.zones : [];
  return zones.find((z) => z.zoneId === zoneId) || null;
}

export function isActivityAllowedInZone(homeConfig, zoneId, activityId) {
  const zone = getZone(homeConfig, zoneId);
  if (!zone) return false;
  const allowed = Array.isArray(zone.allowedActivities) ? zone.allowedActivities : [];
  return allowed.includes(activityId);
}

export function canPlaceObjectInZone(homeConfig, zoneId, objectSpec = {}) {
  const zone = getZone(homeConfig, zoneId);
  if (!zone) {
    return { ok: false, code: 'UNKNOWN_ZONE', error: `Unknown zone: ${zoneId}` };
  }
  if (zone.reservedEmpty === true || zone.constraints?.reservedEmpty === true) {
    return {
      ok: false,
      code: 'ZONE_RESERVED_EMPTY',
      error: `${zoneId} is reserved empty (window sunlight spot)`,
    };
  }
  if (
    Array.isArray(zone.constraints?.onlyCategories) &&
    !zone.constraints.onlyCategories.includes(objectSpec.category)
  ) {
    return {
      ok: false,
      code: 'ZONE_CATEGORY_RESTRICTED',
      error: `${zoneId} only allows categories: ${zone.constraints.onlyCategories.join(',')}`,
    };
  }
  if (
    zone.constraints?.noHighCabinets === true &&
    (objectSpec.isHighCabinet === true || objectSpec.category === 'high_cabinet')
  ) {
    return {
      ok: false,
      code: 'HIGH_CABINET_FORBIDDEN',
      error: `${zoneId} forbids high cabinets`,
    };
  }
  return { ok: true };
}

export function ensureHomeSeeded(db, homeConfig, nowIso) {
  assertNoResidentialLeak(homeConfig?.areaLabel, 'homeConfig.areaLabel');

  const existingCfg = db
    .prepare('SELECT version FROM home_config WHERE version = ?')
    .get(homeConfig.version);
  if (!existingCfg) {
    db.prepare(
      'INSERT INTO home_config (version, home_id, config_json, created_at) VALUES (?, ?, ?, ?)',
    ).run(homeConfig.version, homeConfig.homeId, JSON.stringify(homeConfig), nowIso);
  }

  const upsertObject = db.prepare(`
    INSERT OR IGNORE INTO room_objects (object_id, zone_id, category, label, position, config_version, updated_at)
    VALUES (?, ?, ?, ?, 'default', ?, ?)
  `);
  for (const zone of homeConfig.zones || []) {
    if (zone.reservedEmpty === true) continue;
    for (const item of zone.furniture || []) {
      const objectId = `${zone.zoneId}:${item}`;
      upsertObject.run(objectId, zone.zoneId, 'furniture', item, homeConfig.version, nowIso);
    }
  }

  const invCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM inventory').get()?.cnt ?? 0);
  if (invCount === 0) {
    const insertInv = db.prepare(`
      INSERT INTO inventory (item_id, name, category, quantity, simulated, updated_at)
      VALUES (?, ?, ?, ?, 1, ?)
    `);
    for (const item of homeConfig.initialInventory || []) {
      insertInv.run(item.itemId, item.name, item.category, item.quantity, nowIso);
    }
  }
}

export function getInventoryMap(db) {
  const rows = db.prepare('SELECT item_id, name, category, quantity, simulated FROM inventory').all();
  const map = {};
  for (const r of rows) {
    map[r.item_id] = {
      itemId: r.item_id,
      name: r.name,
      category: r.category,
      quantity: Number(r.quantity),
      simulated: Boolean(r.simulated),
    };
  }
  return map;
}

export function consumeInventoryItem(db, itemId, qty = 1, nowIso = new Date().toISOString()) {
  const amount = Math.max(1, Math.floor(Number(qty) || 1));
  const row = db.prepare('SELECT quantity FROM inventory WHERE item_id = ?').get(itemId);
  const currentQty = Number(row?.quantity ?? 0);
  if (!row || currentQty < amount) {
    return { ok: false, code: 'INVENTORY_EXHAUSTED', itemId, available: currentQty, required: amount };
  }
  const nextQty = currentQty - amount;
  db.prepare('UPDATE inventory SET quantity = ?, updated_at = ? WHERE item_id = ?').run(
    nextQty,
    nowIso,
    itemId,
  );
  return { ok: true, itemId, remaining: nextQty };
}
