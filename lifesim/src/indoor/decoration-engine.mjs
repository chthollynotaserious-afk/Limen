import crypto from 'node:crypto';
import { canPlaceObjectInZone, consumeInventoryItem, getZone } from './home-manager.mjs';
import { assertNoResidentialLeak, sanitizeLocationLabel } from '../security/privacy-guard.mjs';

export const DEFAULT_MAX_OBJECTS_PER_ZONE = 12;

const SMART_HOME_CONTROL_KEYS = [
  'deviceControl',
  'smartHome',
  'iotCommand',
  'mqttTopic',
  'homeAssistantEntity',
  'physicalDevice',
];

/**
 * Reject any attempt to issue commands to physical smart-home / IoT devices.
 */
export function assertVirtualHomeOnly(spec = {}) {
  if (!spec || typeof spec !== 'object') {
    return { ok: true };
  }
  for (const key of SMART_HOME_CONTROL_KEYS) {
    const val = spec[key];
    if (val !== undefined && val !== null && val !== false && val !== '') {
      return {
        ok: false,
        code: 'REAL_DEVICE_CONTROL_FORBIDDEN',
        error: 'Virtual home only; real smart-home device control is forbidden',
      };
    }
  }
  return { ok: true };
}

function mapObjectRow(row) {
  return {
    objectId: row.object_id,
    zoneId: row.zone_id,
    category: row.category,
    label: row.label,
    position: row.position || 'default',
    visualAsset: row.visual_asset || null,
    acquisitionSource: row.acquisition_source || 'initial',
    virtualCost: Number(row.virtual_cost || 0),
    isHighCabinet: Boolean(row.is_high_cabinet),
    configVersion: Number(row.config_version || 1),
    updatedAt: row.updated_at,
  };
}

/**
 * Create the Stage 5 virtual Home Decoration Engine with spatial rule checks and versioned snapshots.
 */
export function createDecorationEngine({
  db,
  homeConfig,
  maxObjectsPerZone = DEFAULT_MAX_OBJECTS_PER_ZONE,
  now = Date.now,
} = {}) {
  if (!db) throw new Error('createDecorationEngine requires an open SQLite db');
  if (!homeConfig) throw new Error('createDecorationEngine requires homeConfig');
  assertNoResidentialLeak(homeConfig.areaLabel, 'decorationEngine.areaLabel');

  let savepointSeq = 0;

  function withSavepoint(fn) {
    savepointSeq += 1;
    const spName = `sp_decor_${savepointSeq}`;
    db.exec(`SAVEPOINT ${spName}`);
    try {
      const res = fn();
      db.exec(`RELEASE SAVEPOINT ${spName}`);
      return res;
    } catch (err) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};`);
      } catch {}
      throw err;
    }
  }

  function listActiveObjects(zoneId = null) {
    const rows = zoneId
      ? db
          .prepare(`
            SELECT object_id, zone_id, category, label, position, visual_asset,
                   acquisition_source, virtual_cost, is_high_cabinet, config_version, updated_at
            FROM room_objects
            WHERE removed = 0 AND zone_id = ?
            ORDER BY zone_id ASC, object_id ASC
          `)
          .all(zoneId)
      : db
          .prepare(`
            SELECT object_id, zone_id, category, label, position, visual_asset,
                   acquisition_source, virtual_cost, is_high_cabinet, config_version, updated_at
            FROM room_objects
            WHERE removed = 0
            ORDER BY zone_id ASC, object_id ASC
          `)
          .all();
    return rows.map(mapObjectRow);
  }

  function getNextConfigVersion() {
    const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS max_ver FROM home_config').get();
    return Number(row?.max_ver ?? 0) + 1;
  }

  function saveConfigSnapshot(nextVersion, reason, nowIso, meta = {}) {
    const safeAreaLabel = sanitizeLocationLabel(homeConfig.areaLabel, { isPrivateHome: true });
    assertNoResidentialLeak(safeAreaLabel, 'home_config.snapshot.areaLabel');
    const activeObjects = listActiveObjects();
    const snapshotPayload = {
      ...homeConfig,
      version: nextVersion,
      areaLabel: safeAreaLabel,
      snapshotReason: reason,
      ...meta,
      objects: activeObjects,
    };
    db.prepare(`
      INSERT INTO home_config (version, home_id, config_json, created_at)
      VALUES (?, ?, ?, ?)
    `).run(nextVersion, homeConfig.homeId, JSON.stringify(snapshotPayload), nowIso);
    return snapshotPayload;
  }

  function recordLifeEvent(eventType, zoneId, payload, nowIso) {
    const eventId = `evt_${eventType}_${Date.parse(nowIso) || Number(now())}_${crypto.randomBytes(3).toString('hex')}`;
    db.prepare(`
      INSERT OR IGNORE INTO life_events (
        event_id, event_type, zone_id, activity_id, payload_json, shareable, occurred_at
      ) VALUES (?, ?, ?, NULL, ?, 0, ?)
    `).run(eventId, eventType, zoneId || null, JSON.stringify(payload), nowIso);
    return eventId;
  }

  function checkPositionOccupied(zoneId, position, ignoreObjectId = null) {
    const pos = String(position || 'default').trim() || 'default';
    if (pos === 'default') return false;
    const row = ignoreObjectId
      ? db
          .prepare(`
            SELECT object_id FROM room_objects
            WHERE removed = 0 AND zone_id = ? AND position = ? AND object_id != ?
            LIMIT 1
          `)
          .get(zoneId, pos, ignoreObjectId)
      : db
          .prepare(`
            SELECT object_id FROM room_objects
            WHERE removed = 0 AND zone_id = ? AND position = ?
            LIMIT 1
          `)
          .get(zoneId, pos);
    return Boolean(row);
  }

  function getArrangement() {
    const maxVerRow = db.prepare('SELECT COALESCE(MAX(version), 1) AS max_ver FROM home_config').get();
    const versions = db
      .prepare('SELECT version, created_at FROM home_config ORDER BY version ASC')
      .all()
      .map((r) => ({ version: Number(r.version), createdAt: r.created_at }));
    const activeObjects = listActiveObjects();
    const byZone = new Map();
    for (const obj of activeObjects) {
      if (!byZone.has(obj.zoneId)) byZone.set(obj.zoneId, []);
      byZone.get(obj.zoneId).push(obj);
    }

    const zones = (homeConfig.zones || []).map((z) => {
      const objects = byZone.get(z.zoneId) || [];
      const isReservedEmpty = z.reservedEmpty === true || z.constraints?.reservedEmpty === true;
      const capacity = isReservedEmpty ? 0 : maxObjectsPerZone;
      const remainingCapacity = isReservedEmpty ? 0 : Math.max(0, maxObjectsPerZone - objects.length);
      return {
        zoneId: z.zoneId,
        name: z.name,
        reservedEmpty: isReservedEmpty,
        capacity,
        remainingCapacity,
        objects,
      };
    });

    return {
      homeId: homeConfig.homeId,
      currentVersion: Number(maxVerRow?.max_ver ?? 1),
      areaLabel: sanitizeLocationLabel(homeConfig.areaLabel, { isPrivateHome: true }),
      zones,
      availableVersions: versions,
      activeObjectCount: activeObjects.length,
    };
  }

  function placeObject({
    objectId = '',
    itemId = null,
    zoneId,
    category = 'decoration',
    label = '',
    position = 'default',
    visualAsset = null,
    acquisitionSource = 'inventory',
    virtualCost = 0,
    isHighCabinet = false,
    consumeFromInventory = true,
    ...rest
  } = {}) {
    const deviceCheck = assertVirtualHomeOnly(rest);
    if (!deviceCheck.ok) {
      return deviceCheck;
    }

    const spatialCheck = canPlaceObjectInZone(homeConfig, zoneId, { category, isHighCabinet });
    if (!spatialCheck.ok) {
      return spatialCheck;
    }

    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    const normalizedPos = String(position || 'default').trim() || 'default';

    return withSavepoint(() => {
      const existingInZone = listActiveObjects(zoneId);
      if (existingInZone.length >= maxObjectsPerZone) {
        return {
          ok: false,
          code: 'ZONE_CAPACITY_EXCEEDED',
          error: `Zone ${zoneId} reached max capacity (${maxObjectsPerZone})`,
        };
      }

      if (checkPositionOccupied(zoneId, normalizedPos)) {
        return {
          ok: false,
          code: 'POSITION_OCCUPIED',
          error: `Position "${normalizedPos}" in ${zoneId} is already occupied`,
        };
      }

      let resolvedId = String(objectId || '').trim();
      if (!resolvedId) {
        resolvedId = `${zoneId}:${itemId || category}:${nowMs}_${crypto.randomBytes(2).toString('hex')}`;
      } else {
        const collision = db
          .prepare('SELECT object_id, removed FROM room_objects WHERE object_id = ?')
          .get(resolvedId);
        if (collision && Number(collision.removed) === 0) {
          return {
            ok: false,
            code: 'OBJECT_ID_EXISTS',
            error: `Object ID "${resolvedId}" already exists in active room arrangement`,
          };
        }
      }

      let resolvedLabel = String(label || '').trim();
      if (itemId && consumeFromInventory) {
        if (!resolvedLabel) {
          const invMeta = db.prepare('SELECT name FROM inventory WHERE item_id = ?').get(itemId);
          if (invMeta?.name) resolvedLabel = String(invMeta.name);
        }
        const consumed = consumeInventoryItem(db, itemId, 1, nowIso);
        if (!consumed.ok) {
          return consumed;
        }
      }
      if (!resolvedLabel) {
        resolvedLabel = String(itemId || category || 'decoration');
      }

      const nextVersion = getNextConfigVersion();
      const rowExists = db
        .prepare('SELECT object_id FROM room_objects WHERE object_id = ?')
        .get(resolvedId);
      if (rowExists) {
        db.prepare(`
          UPDATE room_objects
          SET zone_id = ?, category = ?, label = ?, position = ?, visual_asset = ?,
              acquisition_source = ?, virtual_cost = ?, is_high_cabinet = ?, removed = 0,
              config_version = ?, updated_at = ?
          WHERE object_id = ?
        `).run(
          zoneId,
          String(category || 'decoration'),
          resolvedLabel,
          normalizedPos,
          visualAsset || null,
          String(acquisitionSource || 'inventory'),
          Math.max(0, Math.round(Number(virtualCost) || 0)),
          isHighCabinet ? 1 : 0,
          nextVersion,
          nowIso,
          resolvedId,
        );
      } else {
        db.prepare(`
          INSERT INTO room_objects (
            object_id, zone_id, category, label, position, visual_asset,
            acquisition_source, virtual_cost, is_high_cabinet, removed, config_version, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        `).run(
          resolvedId,
          zoneId,
          String(category || 'decoration'),
          resolvedLabel,
          normalizedPos,
          visualAsset || null,
          String(acquisitionSource || 'inventory'),
          Math.max(0, Math.round(Number(virtualCost) || 0)),
          isHighCabinet ? 1 : 0,
          nextVersion,
          nowIso,
        );
      }

      saveConfigSnapshot(nextVersion, 'place_object', nowIso, {
        affectedObjectId: resolvedId,
        zoneId,
      });
      recordLifeEvent(
        'room_decorated',
        zoneId,
        {
          objectId: resolvedId,
          itemId: itemId || null,
          zoneId,
          category,
          label: resolvedLabel,
          position: normalizedPos,
          configVersion: nextVersion,
        },
        nowIso,
      );

      return {
        ok: true,
        objectId: resolvedId,
        zoneId,
        category: String(category || 'decoration'),
        label: resolvedLabel,
        position: normalizedPos,
        visualAsset: visualAsset || null,
        acquisitionSource: String(acquisitionSource || 'inventory'),
        virtualCost: Math.max(0, Math.round(Number(virtualCost) || 0)),
        isHighCabinet: Boolean(isHighCabinet),
        configVersion: nextVersion,
      };
    });
  }

  function moveObject({ objectId, targetZoneId, targetPosition = 'default', ...rest } = {}) {
    const deviceCheck = assertVirtualHomeOnly(rest);
    if (!deviceCheck.ok) {
      return deviceCheck;
    }

    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    const normalizedPos = String(targetPosition || 'default').trim() || 'default';

    return withSavepoint(() => {
      const existing = db
        .prepare(`
          SELECT object_id, zone_id, category, label, position, visual_asset,
                 acquisition_source, virtual_cost, is_high_cabinet, config_version
          FROM room_objects
          WHERE object_id = ? AND removed = 0
        `)
        .get(objectId);

      if (!existing) {
        return {
          ok: false,
          code: 'OBJECT_NOT_FOUND',
          error: `Active room object not found: ${objectId}`,
        };
      }

      const spatialCheck = canPlaceObjectInZone(homeConfig, targetZoneId, {
        category: existing.category,
        isHighCabinet: Boolean(existing.is_high_cabinet),
      });
      if (!spatialCheck.ok) {
        return spatialCheck;
      }

      if (targetZoneId !== existing.zone_id) {
        const destObjects = listActiveObjects(targetZoneId);
        if (destObjects.length >= maxObjectsPerZone) {
          return {
            ok: false,
            code: 'ZONE_CAPACITY_EXCEEDED',
            error: `Target zone ${targetZoneId} reached max capacity (${maxObjectsPerZone})`,
          };
        }
      }

      if (checkPositionOccupied(targetZoneId, normalizedPos, objectId)) {
        return {
          ok: false,
          code: 'POSITION_OCCUPIED',
          error: `Position "${normalizedPos}" in ${targetZoneId} is already occupied`,
        };
      }

      const nextVersion = getNextConfigVersion();
      db.prepare(`
        UPDATE room_objects
        SET zone_id = ?, position = ?, config_version = ?, updated_at = ?
        WHERE object_id = ?
      `).run(targetZoneId, normalizedPos, nextVersion, nowIso, objectId);

      saveConfigSnapshot(nextVersion, 'move_object', nowIso, {
        affectedObjectId: objectId,
        fromZoneId: existing.zone_id,
        toZoneId: targetZoneId,
      });
      recordLifeEvent(
        'room_object_moved',
        targetZoneId,
        {
          objectId,
          fromZoneId: existing.zone_id,
          toZoneId: targetZoneId,
          position: normalizedPos,
          configVersion: nextVersion,
        },
        nowIso,
      );

      return {
        ok: true,
        objectId,
        fromZoneId: existing.zone_id,
        targetZoneId,
        position: normalizedPos,
        configVersion: nextVersion,
      };
    });
  }

  function removeObject({ objectId, returnToInventory = false, itemId = null, ...rest } = {}) {
    const deviceCheck = assertVirtualHomeOnly(rest);
    if (!deviceCheck.ok) {
      return deviceCheck;
    }

    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();

    return withSavepoint(() => {
      const existing = db
        .prepare(`
          SELECT object_id, zone_id, category, label
          FROM room_objects
          WHERE object_id = ? AND removed = 0
        `)
        .get(objectId);

      if (!existing) {
        return {
          ok: false,
          code: 'OBJECT_NOT_FOUND',
          error: `Active room object not found: ${objectId}`,
        };
      }

      const nextVersion = getNextConfigVersion();
      db.prepare(`
        UPDATE room_objects
        SET removed = 1, config_version = ?, updated_at = ?
        WHERE object_id = ?
      `).run(nextVersion, nowIso, objectId);

      let returnedToInventory = false;
      if (returnToInventory && itemId) {
        db.prepare(`
          INSERT INTO inventory (item_id, name, category, quantity, simulated, updated_at)
          VALUES (?, ?, ?, 1, 1, ?)
          ON CONFLICT (item_id) DO UPDATE SET
            quantity = inventory.quantity + 1,
            simulated = 1,
            updated_at = excluded.updated_at
        `).run(itemId, existing.label || itemId, existing.category || 'decoration', nowIso);
        returnedToInventory = true;
      }

      saveConfigSnapshot(nextVersion, 'remove_object', nowIso, {
        affectedObjectId: objectId,
        zoneId: existing.zone_id,
      });
      recordLifeEvent(
        'room_object_removed',
        existing.zone_id,
        {
          objectId,
          zoneId: existing.zone_id,
          returnedToInventory,
          itemId: itemId || null,
          configVersion: nextVersion,
        },
        nowIso,
      );

      return {
        ok: true,
        objectId,
        zoneId: existing.zone_id,
        returnedToInventory,
        configVersion: nextVersion,
      };
    });
  }

  function replaceObject({
    oldObjectId,
    newObject = {},
    returnOldToInventory = false,
    oldItemId = null,
  } = {}) {
    const deviceCheck = assertVirtualHomeOnly(newObject);
    if (!deviceCheck.ok) {
      return deviceCheck;
    }

    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();

    return withSavepoint(() => {
      const oldRow = db
        .prepare(`
          SELECT object_id, zone_id, category, label, position
          FROM room_objects
          WHERE object_id = ? AND removed = 0
        `)
        .get(oldObjectId);

      if (!oldRow) {
        return {
          ok: false,
          code: 'OBJECT_NOT_FOUND',
          error: `Active room object not found: ${oldObjectId}`,
        };
      }

      const targetZoneId = newObject.zoneId || oldRow.zone_id;
      const targetPosition = String(newObject.position ?? oldRow.position ?? 'default').trim() || 'default';
      const newCategory = String(newObject.category || 'decoration');
      const isHighCabinet = Boolean(newObject.isHighCabinet);

      const spatialCheck = canPlaceObjectInZone(homeConfig, targetZoneId, {
        category: newCategory,
        isHighCabinet,
      });
      if (!spatialCheck.ok) {
        return spatialCheck;
      }

      if (targetZoneId !== oldRow.zone_id) {
        const destObjects = listActiveObjects(targetZoneId);
        if (destObjects.length >= maxObjectsPerZone) {
          return {
            ok: false,
            code: 'ZONE_CAPACITY_EXCEEDED',
            error: `Zone ${targetZoneId} reached max capacity (${maxObjectsPerZone})`,
          };
        }
      }

      if (checkPositionOccupied(targetZoneId, targetPosition, oldObjectId)) {
        return {
          ok: false,
          code: 'POSITION_OCCUPIED',
          error: `Position "${targetPosition}" in ${targetZoneId} is already occupied`,
        };
      }

      let resolvedNewId = String(newObject.objectId || '').trim();
      if (!resolvedNewId) {
        resolvedNewId = `${targetZoneId}:${newObject.itemId || newCategory}:${nowMs}_${crypto.randomBytes(2).toString('hex')}`;
      } else if (resolvedNewId !== oldObjectId) {
        const collision = db
          .prepare('SELECT object_id, removed FROM room_objects WHERE object_id = ?')
          .get(resolvedNewId);
        if (collision && Number(collision.removed) === 0) {
          return {
            ok: false,
            code: 'OBJECT_ID_EXISTS',
            error: `Object ID "${resolvedNewId}" already exists`,
          };
        }
      }

      let resolvedLabel = String(newObject.label || '').trim();
      if (newObject.itemId && newObject.consumeFromInventory !== false) {
        if (!resolvedLabel) {
          const invMeta = db.prepare('SELECT name FROM inventory WHERE item_id = ?').get(newObject.itemId);
          if (invMeta?.name) resolvedLabel = String(invMeta.name);
        }
        const consumed = consumeInventoryItem(db, newObject.itemId, 1, nowIso);
        if (!consumed.ok) {
          return consumed;
        }
      }
      if (!resolvedLabel) {
        resolvedLabel = String(newObject.itemId || newCategory || 'decoration');
      }

      const nextVersion = getNextConfigVersion();
      db.prepare(`
        UPDATE room_objects
        SET removed = 1, config_version = ?, updated_at = ?
        WHERE object_id = ?
      `).run(nextVersion, nowIso, oldObjectId);

      if (returnOldToInventory && oldItemId) {
        db.prepare(`
          INSERT INTO inventory (item_id, name, category, quantity, simulated, updated_at)
          VALUES (?, ?, ?, 1, 1, ?)
          ON CONFLICT (item_id) DO UPDATE SET
            quantity = inventory.quantity + 1,
            simulated = 1,
            updated_at = excluded.updated_at
        `).run(oldItemId, oldRow.label || oldItemId, oldRow.category || 'decoration', nowIso);
      }

      const existingTargetRow = db
        .prepare('SELECT object_id FROM room_objects WHERE object_id = ?')
        .get(resolvedNewId);
      if (existingTargetRow) {
        db.prepare(`
          UPDATE room_objects
          SET zone_id = ?, category = ?, label = ?, position = ?, visual_asset = ?,
              acquisition_source = ?, virtual_cost = ?, is_high_cabinet = ?, removed = 0,
              config_version = ?, updated_at = ?
          WHERE object_id = ?
        `).run(
          targetZoneId,
          newCategory,
          resolvedLabel,
          targetPosition,
          newObject.visualAsset || null,
          String(newObject.acquisitionSource || 'inventory'),
          Math.max(0, Math.round(Number(newObject.virtualCost) || 0)),
          isHighCabinet ? 1 : 0,
          nextVersion,
          nowIso,
          resolvedNewId,
        );
      } else {
        db.prepare(`
          INSERT INTO room_objects (
            object_id, zone_id, category, label, position, visual_asset,
            acquisition_source, virtual_cost, is_high_cabinet, removed, config_version, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        `).run(
          resolvedNewId,
          targetZoneId,
          newCategory,
          resolvedLabel,
          targetPosition,
          newObject.visualAsset || null,
          String(newObject.acquisitionSource || 'inventory'),
          Math.max(0, Math.round(Number(newObject.virtualCost) || 0)),
          isHighCabinet ? 1 : 0,
          nextVersion,
          nowIso,
        );
      }

      saveConfigSnapshot(nextVersion, 'replace_object', nowIso, {
        oldObjectId,
        newObjectId: resolvedNewId,
        zoneId: targetZoneId,
      });
      recordLifeEvent(
        'room_object_replaced',
        targetZoneId,
        {
          oldObjectId,
          newObjectId: resolvedNewId,
          zoneId: targetZoneId,
          configVersion: nextVersion,
        },
        nowIso,
      );

      return {
        ok: true,
        oldObjectId,
        newObjectId: resolvedNewId,
        zoneId: targetZoneId,
        position: targetPosition,
        label: resolvedLabel,
        configVersion: nextVersion,
      };
    });
  }

  function restoreVersion(targetVersion) {
    const verNum = Number(targetVersion);
    if (!Number.isInteger(verNum) || verNum < 1) {
      return {
        ok: false,
        code: 'VERSION_NOT_FOUND',
        error: `Invalid home_config version: ${targetVersion}`,
      };
    }

    const row = db
      .prepare('SELECT version, home_id, config_json FROM home_config WHERE version = ?')
      .get(verNum);
    if (!row) {
      return {
        ok: false,
        code: 'VERSION_NOT_FOUND',
        error: `Home configuration version ${verNum} not found`,
      };
    }

    const parsed = JSON.parse(row.config_json);
    let objectsToRestore = [];
    if (Array.isArray(parsed.objects)) {
      objectsToRestore = parsed.objects.map((o) => ({
        objectId: o.objectId,
        zoneId: o.zoneId,
        category: o.category || 'decoration',
        label: o.label || o.objectId,
        position: o.position || 'default',
        visualAsset: o.visualAsset || null,
        acquisitionSource: o.acquisitionSource || 'initial',
        virtualCost: Math.max(0, Math.round(Number(o.virtualCost) || 0)),
        isHighCabinet: Boolean(o.isHighCabinet),
      }));
    } else {
      for (const zone of parsed.zones || []) {
        if (zone.reservedEmpty === true) continue;
        for (const item of zone.furniture || []) {
          objectsToRestore.push({
            objectId: `${zone.zoneId}:${item}`,
            zoneId: zone.zoneId,
            category: 'furniture',
            label: item,
            position: 'default',
            visualAsset: null,
            acquisitionSource: 'initial',
            virtualCost: 0,
            isHighCabinet: false,
          });
        }
      }
    }

    for (const obj of objectsToRestore) {
      const check = canPlaceObjectInZone(homeConfig, obj.zoneId, {
        category: obj.category,
        isHighCabinet: obj.isHighCabinet,
      });
      if (!check.ok) {
        return check;
      }
    }

    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();

    return withSavepoint(() => {
      const nextVersion = getNextConfigVersion();
      db.prepare('DELETE FROM room_objects').run();
      const insertStmt = db.prepare(`
        INSERT INTO room_objects (
          object_id, zone_id, category, label, position, visual_asset,
          acquisition_source, virtual_cost, is_high_cabinet, removed, config_version, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
      `);
      for (const obj of objectsToRestore) {
        insertStmt.run(
          obj.objectId,
          obj.zoneId,
          obj.category,
          obj.label,
          obj.position || 'default',
          obj.visualAsset || null,
          obj.acquisitionSource || 'initial',
          obj.virtualCost,
          obj.isHighCabinet ? 1 : 0,
          nextVersion,
          nowIso,
        );
      }

      saveConfigSnapshot(nextVersion, 'restore', nowIso, {
        restoredFromVersion: verNum,
      });
      recordLifeEvent(
        'home_config_restored',
        null,
        {
          restoredFromVersion: verNum,
          newVersion: nextVersion,
          objectCount: objectsToRestore.length,
        },
        nowIso,
      );

      return {
        ok: true,
        restoredFromVersion: verNum,
        newVersion: nextVersion,
        objectCount: objectsToRestore.length,
      };
    });
  }

  return {
    getArrangement,
    placeObject,
    moveObject,
    removeObject,
    replaceObject,
    restoreVersion,
    getZoneInfo: (zoneId) => getZone(homeConfig, zoneId),
  };
}
