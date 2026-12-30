import {lifeData} from '../paths.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { HOME_PUBLIC_AREA_LABEL, assertNoResidentialLeak } from '../security/privacy-guard.mjs';

export const DEFAULT_IDENTITY_PROFILE_PATH =
  lifeData('identity.json');

/**
 * Strictly read-only read of the optional V2 character identity profile.
 * Never edits the configured appearance, hairstyle, proportions, or character cards.
 */
export function loadReadOnlyIdentityRef(profilePath = DEFAULT_IDENTITY_PROFILE_PATH) {
  try {
    if (!profilePath || !fs.existsSync(profilePath)) {
      return {
        characterId: 'unset',
        characterName: { zh: '', en: '' },
        schemaVersion: '2.0.0-draft',
        immutableIdentityPreserved: true,
        availableFromDisk: false,
        sourcePath: profilePath,
      };
    }
    const parsed = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    return {
      characterId: String(parsed.character_id || 'unset'),
      characterName: parsed.character_name || { zh: '', en: '' },
      schemaVersion: String(parsed.schema_version || '2.0.0-draft'),
      immutableIdentityPreserved: true,
      availableFromDisk: true,
      sourcePath: profilePath,
    };
  } catch {
    return {
      characterId: 'unset',
      characterName: { zh: '', en: '' },
      schemaVersion: '2.0.0-draft',
      immutableIdentityPreserved: true,
      availableFromDisk: false,
      sourcePath: profilePath,
    };
  }
}

function mapArchiveRow(row) {
  return {
    photoId: row.photo_id,
    activityId: row.activity_id || null,
    outingId: row.outing_id || null,
    locationId: row.location_id,
    locationCategory: row.location_category,
    locationScope: row.location_scope,
    areaLabel: row.area_label,
    renderingMode: row.rendering_mode,
    accuracy: row.accuracy,
    weatherSnapshot: row.weather_snapshot_json ? JSON.parse(row.weather_snapshot_json) : null,
    referenceMetadata: row.reference_metadata_json ? JSON.parse(row.reference_metadata_json) : null,
    sceneContext: row.scene_context_json ? JSON.parse(row.scene_context_json) : null,
    sceneHash: row.scene_hash,
    characterRefVersion: row.character_ref_version || null,
    outfitRefVersion: row.outfit_ref_version || null,
    generationModel: row.generation_model || null,
    imagePath: row.image_path || null,
    status: row.status,
    isGenerated: Boolean(row.is_generated),
    createdAt: row.created_at,
  };
}

/**
 * Decoupled bridge between Denia LifeSim and the Selfie Generation Pipeline (§26, §31, §33).
 * Runs cleanly without any external image API key (stores pending_backend without retry storms).
 */
export function createSelfieBridge({
  db,
  identityProfilePath = DEFAULT_IDENTITY_PROFILE_PATH,
  selfieGeneratorFn = null,
  timeZone = 'Europe/London',
  now = Date.now,
} = {}) {
  if (!db) {
    throw new Error('createSelfieBridge requires an open SQLite db');
  }

  let savepointSeq = 0;

  function withSavepoint(fn) {
    savepointSeq += 1;
    const spName = `sp_selfie_${savepointSeq}`;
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

  function formatLocalDate(ms) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(ms));
  }

  async function requestSelfie({
    sceneContext,
    outfitReference = { outfitId: 'soft_homewear', version: 'v1' },
    activityId = null,
    outingId = null,
    locationId = null,
    locationCategory = null,
    locationScope = null,
    cameraComposition = null,
    renderingMode = null,
  } = {}) {
    if (!sceneContext || typeof sceneContext !== 'object') {
      return {
        ok: false,
        code: 'INVALID_SCENE_CONTEXT',
        error: 'sceneContext is required',
      };
    }

    assertNoResidentialLeak(JSON.stringify(sceneContext), 'selfieBridge.sceneContext');
    assertNoResidentialLeak(JSON.stringify(outfitReference || {}), 'selfieBridge.outfitReference');

    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    const photoId = `photo_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;
    const identityRef = loadReadOnlyIdentityRef(identityProfilePath);

    const resolvedLocationId = String(locationId || sceneContext.location?.locationId || 'home_fixture_studio');
    const resolvedCategory = String(locationCategory || sceneContext.environment?.category || 'home_studio');
    const resolvedScope = String(locationScope || sceneContext.location?.scope || 'private_residential');
    const resolvedAreaLabel =
      resolvedScope === 'private_residential'
        ? HOME_PUBLIC_AREA_LABEL
        : String(sceneContext.location?.displayName || HOME_PUBLIC_AREA_LABEL);
    const resolvedMode = String(renderingMode || sceneContext.renderingMode || 'location_inspired');
    const resolvedAccuracy = String(sceneContext.accuracy || 'synthetic');
    const resolvedComposition =
      cameraComposition || sceneContext.camera?.composition || 'half_body_selfie';

    const allowExternalRefs =
      resolvedScope !== 'private_residential' &&
      sceneContext.location?.allowExternalReferenceUpload !== false;

    const sceneReference = allowExternalRefs
      ? {
          streetView: sceneContext.references?.streetView || [],
          placePhotos: sceneContext.references?.placePhotos || [],
        }
      : null;

    const normalizedOutfit =
      typeof outfitReference === 'string'
        ? { outfitId: outfitReference, version: 'v1' }
        : {
            outfitId: String(outfitReference?.outfitId || 'soft_homewear'),
            version: String(outfitReference?.version || 'v1'),
          };

    const bridgePayload = {
      characterReference: identityRef,
      outfitReference: normalizedOutfit,
      sceneReference,
      sceneContext,
      cameraComposition: resolvedComposition,
      renderingMode: resolvedMode,
    };

    const weatherSnap = sceneContext.conditions || null;
    const refMeta = sceneContext.references || null;
    const sceneHash = String(sceneContext.sceneHash || photoId);

    if (typeof selfieGeneratorFn !== 'function') {
      withSavepoint(() => {
        db.prepare(`
          INSERT INTO photo_archive (
            photo_id, activity_id, outing_id, location_id, location_category, location_scope,
            area_label, rendering_mode, accuracy, weather_snapshot_json, reference_metadata_json,
            scene_context_json, scene_hash, character_ref_version, outfit_ref_version,
            generation_model, image_path, status, is_generated, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'pending_backend', 0, ?)
        `).run(
          photoId,
          activityId,
          outingId,
          resolvedLocationId,
          resolvedCategory,
          resolvedScope,
          resolvedAreaLabel,
          resolvedMode,
          resolvedAccuracy,
          JSON.stringify(weatherSnap),
          JSON.stringify(refMeta),
          JSON.stringify(sceneContext),
          sceneHash,
          identityRef.schemaVersion,
          normalizedOutfit.version,
          nowIso,
        );

        db.prepare(`
          INSERT OR IGNORE INTO life_events (
            event_id, event_type, zone_id, activity_id, payload_json, shareable, occurred_at
          ) VALUES (?, 'photo_intention_recorded', NULL, ?, ?, 0, ?)
        `).run(
          `evt_${photoId}`,
          activityId,
          JSON.stringify({ photoId, locationId: resolvedLocationId, status: 'pending_backend' }),
          nowIso,
        );
      });

      return {
        ok: true,
        status: 'pending_backend',
        generated: false,
        photoId,
        accuracy: resolvedAccuracy,
        renderingMode: resolvedMode,
        payloadPreview: bridgePayload,
      };
    }

    try {
      const genRes = await selfieGeneratorFn(bridgePayload);
      if (!genRes || genRes.ok === false) {
        const errMsg = String(genRes?.error || 'Selfie backend returned failure');
        withSavepoint(() => {
          db.prepare(`
            INSERT INTO photo_archive (
              photo_id, activity_id, outing_id, location_id, location_category, location_scope,
              area_label, rendering_mode, accuracy, weather_snapshot_json, reference_metadata_json,
              scene_context_json, scene_hash, character_ref_version, outfit_ref_version,
              generation_model, image_path, status, is_generated, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'failed', 0, ?)
          `).run(
            photoId,
            activityId,
            outingId,
            resolvedLocationId,
            resolvedCategory,
            resolvedScope,
            resolvedAreaLabel,
            resolvedMode,
            resolvedAccuracy,
            JSON.stringify(weatherSnap),
            JSON.stringify(refMeta),
            JSON.stringify(sceneContext),
            sceneHash,
            identityRef.schemaVersion,
            normalizedOutfit.version,
            genRes?.generationModel || null,
            nowIso,
          );
        });
        return {
          ok: false,
          code: 'SELFIE_GENERATION_FAILED',
          status: 'failed',
          generated: false,
          photoId,
          error: errMsg,
        };
      }

      const imagePath = genRes.imagePath ? String(genRes.imagePath) : null;
      const generationModel = genRes.generationModel ? String(genRes.generationModel) : 'external_bridge';

      withSavepoint(() => {
        db.prepare(`
          INSERT INTO photo_archive (
            photo_id, activity_id, outing_id, location_id, location_category, location_scope,
            area_label, rendering_mode, accuracy, weather_snapshot_json, reference_metadata_json,
            scene_context_json, scene_hash, character_ref_version, outfit_ref_version,
            generation_model, image_path, status, is_generated, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', 1, ?)
        `).run(
          photoId,
          activityId,
          outingId,
          resolvedLocationId,
          resolvedCategory,
          resolvedScope,
          resolvedAreaLabel,
          resolvedMode,
          resolvedAccuracy,
          JSON.stringify(weatherSnap),
          JSON.stringify(refMeta),
          JSON.stringify(sceneContext),
          sceneHash,
          identityRef.schemaVersion,
          normalizedOutfit.version,
          generationModel,
          imagePath,
          nowIso,
        );

        db.prepare(`
          INSERT OR IGNORE INTO life_events (
            event_id, event_type, zone_id, activity_id, payload_json, shareable, occurred_at
          ) VALUES (?, 'photo_captured', NULL, ?, ?, 1, ?)
        `).run(
          `evt_${photoId}`,
          activityId,
          JSON.stringify({
            photoId,
            locationId: resolvedLocationId,
            areaLabel: resolvedAreaLabel,
            accuracy: resolvedAccuracy,
            renderingMode: resolvedMode,
          }),
          nowIso,
        );
      });

      return {
        ok: true,
        status: 'completed',
        generated: true,
        photoId,
        imagePath,
        generationModel,
        accuracy: resolvedAccuracy,
        renderingMode: resolvedMode,
      };
    } catch (err) {
      const errMsg = String(err?.message || err);
      withSavepoint(() => {
        db.prepare(`
          INSERT INTO photo_archive (
            photo_id, activity_id, outing_id, location_id, location_category, location_scope,
            area_label, rendering_mode, accuracy, weather_snapshot_json, reference_metadata_json,
            scene_context_json, scene_hash, character_ref_version, outfit_ref_version,
            generation_model, image_path, status, is_generated, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'failed', 0, ?)
        `).run(
          photoId,
          activityId,
          outingId,
          resolvedLocationId,
          resolvedCategory,
          resolvedScope,
          resolvedAreaLabel,
          resolvedMode,
          resolvedAccuracy,
          JSON.stringify(weatherSnap),
          JSON.stringify(refMeta),
          JSON.stringify(sceneContext),
          sceneHash,
          identityRef.schemaVersion,
          normalizedOutfit.version,
          nowIso,
        );
      });
      return {
        ok: false,
        code: 'SELFIE_GENERATION_FAILED',
        status: 'failed',
        generated: false,
        photoId,
        error: errMsg,
      };
    }
  }

  function browseByDate(dateStr) {
    const target = String(dateStr || '').trim() || formatLocalDate(Number(now()));
    const anchorMs = Date.parse(`${target}T12:00:00Z`);
    const baseMs = Number.isFinite(anchorMs) ? anchorMs : Number(now());
    const minIso = new Date(baseMs - 36 * 3600_000).toISOString();
    const maxIso = new Date(baseMs + 36 * 3600_000).toISOString();

    const rows = db
      .prepare('SELECT * FROM photo_archive WHERE created_at >= ? AND created_at <= ? ORDER BY created_at ASC')
      .all(minIso, maxIso);
    return rows
      .filter((r) => formatLocalDate(Date.parse(r.created_at)) === target)
      .map(mapArchiveRow);
  }

  function browseByCategory(locationCategory) {
    return db
      .prepare('SELECT * FROM photo_archive WHERE location_category = ? ORDER BY created_at DESC')
      .all(String(locationCategory || ''))
      .map(mapArchiveRow);
  }

  function getByActivity(activityId) {
    return db
      .prepare('SELECT * FROM photo_archive WHERE activity_id = ? ORDER BY created_at DESC')
      .all(String(activityId || ''))
      .map(mapArchiveRow);
  }

  function compareLocationVisits(locationId) {
    const visits = db
      .prepare('SELECT * FROM photo_archive WHERE location_id = ? ORDER BY created_at ASC')
      .all(String(locationId || ''))
      .map(mapArchiveRow);
    return {
      locationId: String(locationId || ''),
      visitCount: visits.length,
      visits: visits.map((v) => ({
        photoId: v.photoId,
        createdAt: v.createdAt,
        weather: v.weatherSnapshot?.weather || 'unknown',
        temperatureC: v.weatherSnapshot?.temperatureC ?? null,
        renderingMode: v.renderingMode,
        accuracy: v.accuracy,
        sceneHash: v.sceneHash,
      })),
    };
  }

  function buildDailyPhotoSummary(dateStr) {
    const photos = browseByDate(dateStr);
    const categories = {};
    for (const p of photos) {
      categories[p.locationCategory] = (categories[p.locationCategory] || 0) + 1;
    }
    return {
      date: String(dateStr || ''),
      totalCount: photos.length,
      generatedCount: photos.filter((p) => p.isGenerated).length,
      pendingBackendCount: photos.filter((p) => p.status === 'pending_backend').length,
      failedCount: photos.filter((p) => p.status === 'failed').length,
      byCategory: categories,
      photos,
    };
  }

  function exportVlogTimeline(dateStr) {
    const photos = browseByDate(dateStr);
    return {
      date: String(dateStr || ''),
      areaLabel: HOME_PUBLIC_AREA_LABEL,
      clipCount: photos.length,
      timeline: photos.map((p, idx) => ({
        seq: idx + 1,
        photoId: p.photoId,
        timestamp: p.createdAt,
        activityId: p.activityId,
        outingId: p.outingId,
        locationId: p.locationId,
        locationCategory: p.locationCategory,
        areaLabel: p.areaLabel,
        weatherCondition: p.weatherSnapshot?.weather || 'unknown',
        temperatureC: p.weatherSnapshot?.temperatureC ?? null,
        renderingMode: p.renderingMode,
        accuracy: p.accuracy,
        imagePath: p.imagePath,
        status: p.status,
      })),
    };
  }

  function listRecent({ limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    return db
      .prepare('SELECT * FROM photo_archive ORDER BY created_at DESC LIMIT ?')
      .all(safeLimit)
      .map(mapArchiveRow);
  }

  return {
    requestSelfie,
    browseByDate,
    browseByCategory,
    getByActivity,
    compareLocationVisits,
    buildDailyPhotoSummary,
    exportVlogTimeline,
    listRecent,
  };
}
