import crypto from 'node:crypto';
import { HOME_PUBLIC_AREA_LABEL, detectResidentialLeak } from '../security/privacy-guard.mjs';

export function createOutingEngine({
  db,
  mapsProvider,
  worldConfig,
  now = Date.now,
} = {}) {
  if (!db) throw new Error('createOutingEngine requires an open SQLite db');
  if (!mapsProvider) throw new Error('createOutingEngine requires mapsProvider');
  if (!worldConfig?.coarseCoordinates) throw new Error('createOutingEngine requires worldConfig.coarseCoordinates');

  async function planOuting({
    preferredTypes = ['park', 'cafe', 'book_store', 'bakery'],
    placeId = null,
    stayDurationMin = 30,
    weatherSnapshot = null,
    seed = 1,
    waitForSpacing = false,
    sleepFn = null,
    requireVerifiedRoute = false,
  } = {}) {
    const origin = worldConfig.coarseCoordinates;
    const placesRes = await mapsProvider.searchNearbyPlaces({
      origin,
      includedTypes: preferredTypes,
      radiusMeters: 900,
      maxResultCount: 5,
      waitForSpacing,
      sleepFn,
      requireVerifiedRoute,
    });
    if (!placesRes.ok) {
      return placesRes;
    }
    const places = Array.isArray(placesRes.places) ? placesRes.places : [];
    if (places.length === 0) {
      return { ok: false, code: 'NO_NEARBY_PLACES', error: 'No places returned near origin' };
    }

    const picked = placeId == null ? places[Math.abs(Number(seed) || 0) % places.length]
      : places.find(place => place.placeId === placeId);
    if (!picked) return { ok: false, code: 'DESTINATION_NOT_IN_CANDIDATES', hint: 'Refresh selectable nearby destinations' };
    const destCoords = { latitude: picked.lat, longitude: picked.lng };

    const outboundRoute = await mapsProvider.computeWalkingRoute({
      origin,
      destination: destCoords,
      waitForSpacing,
      sleepFn,
      requireVerifiedRoute,
    });
    if (!outboundRoute.ok) {
      return outboundRoute;
    }

    const returnRoute = await mapsProvider.computeWalkingRoute({
      origin: destCoords,
      destination: origin,
      waitForSpacing,
      sleepFn,
      requireVerifiedRoute,
    });
    if (!returnRoute.ok) {
      return returnRoute;
    }

    const nowMs = Number(now());
    const nowIso = new Date(nowMs).toISOString();
    const outingId = `out_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;
    const safeStayMin = Math.max(5, Math.min(180, Math.round(Number(stayDurationMin) || 30)));
    const safeAddr = detectResidentialLeak(picked.shortAddress) ? '' : String(picked.shortAddress || '');
    const factSources = [...new Set([
      picked.factSource || placesRes.source,
      outboundRoute.factSource,
      returnRoute.factSource,
    ].filter(Boolean))];
    if (weatherSnapshot?.available) {
      factSources.push('open_meteo_weather');
    }

    const weatherSummary = weatherSnapshot?.available
      ? {
          condition: weatherSnapshot.condition,
          temperatureC: weatherSnapshot.data?.current?.temperatureC ?? null,
          fetchedAt: weatherSnapshot.fetchedAt || null,
          stale: Boolean(weatherSnapshot.stale),
        }
      : null;

    function persistPlan(startedAt) {
      db.prepare(`
        INSERT INTO outing_sessions (
          outing_id, status, origin_area_label,
          destination_place_id, destination_name, destination_category, destination_address,
          destination_lat, destination_lng,
          outbound_distance_m, outbound_duration_sec,
          return_distance_m, return_duration_sec,
          stay_duration_min, weather_snapshot_json, street_view_refs_json, fact_sources_json,
          started_at, updated_at
        ) VALUES (?, 'walking_outbound', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?)
      `).run(
        outingId,
        HOME_PUBLIC_AREA_LABEL,
        picked.placeId,
        picked.name,
        picked.category,
        safeAddr,
        picked.lat,
        picked.lng,
        outboundRoute.distanceMeters,
        outboundRoute.durationSec,
        returnRoute.distanceMeters,
        returnRoute.durationSec,
        safeStayMin,
        weatherSummary ? JSON.stringify(weatherSummary) : null,
        JSON.stringify(factSources),
        startedAt,
        startedAt,
      );

      const stmtInsertStep = db.prepare(`
        INSERT INTO route_progress (
          outing_id, leg, step_index, instruction, distance_m, duration_sec,
          cumulative_duration_sec, lat, lng, is_meaningful_waypoint, reached_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `);

      for (const s of outboundRoute.steps) {
        stmtInsertStep.run(
          outingId,
          'outbound',
          s.stepIndex,
          s.instruction,
          s.distanceMeters,
          s.durationSec,
          s.cumulativeDurationSec,
          s.lat,
          s.lng,
          s.isMeaningfulWaypoint ? 1 : 0,
        );
      }

      for (const s of returnRoute.steps) {
        stmtInsertStep.run(
          outingId,
          'return',
          s.stepIndex,
          s.instruction,
          s.distanceMeters,
          s.durationSec,
          s.cumulativeDurationSec,
          s.lat,
          s.lng,
          s.isMeaningfulWaypoint ? 1 : 0,
        );
      }
    }

    const outingMeta = {
      outingId,
      status: 'walking_outbound',
      destinationPlaceId: picked.placeId,
      destinationName: picked.name,
      destinationCategory: picked.category,
      outboundDistanceM: outboundRoute.distanceMeters,
      outboundDurationSec: outboundRoute.durationSec,
      returnDistanceM: returnRoute.distanceMeters,
      returnDurationSec: returnRoute.durationSec,
      stayDurationMin: safeStayMin,
      legElapsedSec: 0,
      stayElapsedSec: 0,
      startedAt: nowIso,
      factSources,
    };

    return { ok: true, outingId, outingMeta, persistPlan };
  }

  function markReachedSteps(outingId, leg, legElapsedSec, cursorIso) {
    const newlyReached = db
      .prepare(`
        SELECT step_index, instruction, is_meaningful_waypoint
        FROM route_progress
        WHERE outing_id = ? AND leg = ? AND reached_at IS NULL AND cumulative_duration_sec <= ?
        ORDER BY step_index ASC
      `)
      .all(outingId, leg, legElapsedSec);

    if (newlyReached.length > 0) {
      db.prepare(`
        UPDATE route_progress
        SET reached_at = ?
        WHERE outing_id = ? AND leg = ? AND reached_at IS NULL AND cumulative_duration_sec <= ?
      `).run(cursorIso, outingId, leg, legElapsedSec);
    }

    const meaningful = newlyReached.filter((r) => Number(r.is_meaningful_waypoint) === 1);
    return {
      reachedNewWaypoint: meaningful.length > 0,
      lastWaypoint: newlyReached[newlyReached.length - 1] || null,
    };
  }

  function advanceActiveOuting({ outingMeta, elapsedSec, cursorMs }) {
    const cursorIso = new Date(cursorMs).toISOString();
    const meta = { ...outingMeta };
    let remainingSec = Math.max(0, Number(elapsedSec) || 0);
    let completed = false;
    let reachedNewWaypoint = false;
    let currentWaypoint = null;

    if (meta.status === 'walking_outbound' && remainingSec > 0) {
      meta.legElapsedSec = (Number(meta.legElapsedSec) || 0) + remainingSec;
      remainingSec = 0;

      const stepRes = markReachedSteps(meta.outingId, 'outbound', meta.legElapsedSec, cursorIso);
      if (stepRes.reachedNewWaypoint) reachedNewWaypoint = true;
      if (stepRes.lastWaypoint) currentWaypoint = stepRes.lastWaypoint;

      if (meta.legElapsedSec >= Number(meta.outboundDurationSec || 60)) {
        remainingSec = meta.legElapsedSec - Number(meta.outboundDurationSec || 60);
        meta.legElapsedSec = Number(meta.outboundDurationSec || 60);
        meta.status = 'at_destination';
        meta.arrivedAt = new Date(cursorMs - remainingSec * 1000).toISOString();
        meta.stayElapsedSec = 0;
        db.prepare(`
          UPDATE outing_sessions SET status = 'at_destination', arrived_at = ?, updated_at = ?
          WHERE outing_id = ?
        `).run(meta.arrivedAt, cursorIso, meta.outingId);
      }
    }

    if (meta.status === 'at_destination' && remainingSec > 0) {
      meta.stayElapsedSec = (Number(meta.stayElapsedSec) || 0) + remainingSec;
      remainingSec = 0;
      const stayTotalSec = Math.max(60, Number(meta.stayDurationMin || 30) * 60);
      if (meta.stayElapsedSec >= stayTotalSec) {
        remainingSec = meta.stayElapsedSec - stayTotalSec;
        meta.stayElapsedSec = stayTotalSec;
        meta.status = 'walking_return';
        meta.returnStartedAt = new Date(cursorMs - remainingSec * 1000).toISOString();
        meta.legElapsedSec = 0;
        db.prepare(`
          UPDATE outing_sessions SET status = 'walking_return', return_started_at = ?, updated_at = ?
          WHERE outing_id = ?
        `).run(meta.returnStartedAt, cursorIso, meta.outingId);
      }
    }

    if (meta.status === 'walking_return' && remainingSec > 0) {
      meta.legElapsedSec = (Number(meta.legElapsedSec) || 0) + remainingSec;
      remainingSec = 0;

      const stepRes = markReachedSteps(meta.outingId, 'return', meta.legElapsedSec, cursorIso);
      if (stepRes.reachedNewWaypoint) reachedNewWaypoint = true;
      if (stepRes.lastWaypoint) currentWaypoint = stepRes.lastWaypoint;

      if (meta.legElapsedSec >= Number(meta.returnDurationSec || 60)) {
        remainingSec = meta.legElapsedSec - Number(meta.returnDurationSec || 60);
        meta.legElapsedSec = Number(meta.returnDurationSec || 60);
        meta.status = 'completed';
        meta.completedAt = new Date(cursorMs - remainingSec * 1000).toISOString();
        completed = true;
        db.prepare(`
          UPDATE outing_sessions SET status = 'completed', completed_at = ?, updated_at = ?
          WHERE outing_id = ?
        `).run(meta.completedAt, cursorIso, meta.outingId);
      }
    }

    return {
      outingMeta: meta,
      completed,
      reachedNewWaypoint,
      currentWaypoint,
    };
  }

  async function inspectCurrentStreetView({
    outingMeta,
    fetchImage = false,
    waitForSpacing = false,
    sleepFn = null,
  } = {}) {
    if (!outingMeta?.outingId) {
      return { ok: false, code: 'NO_ACTIVE_OUTING', error: 'No active outing session' };
    }

    const session = db
      .prepare('SELECT destination_lat, destination_lng, street_view_refs_json, fact_sources_json FROM outing_sessions WHERE outing_id = ?')
      .get(outingMeta.outingId);
    if (!session) {
      return { ok: false, code: 'OUTING_NOT_FOUND', error: 'Outing session record not found' };
    }

    let loc = { latitude: session.destination_lat, longitude: session.destination_lng };
    if (outingMeta.status === 'walking_outbound' || outingMeta.status === 'walking_return') {
      const leg = outingMeta.status === 'walking_return' ? 'return' : 'outbound';
      const reachedStep = db
        .prepare(`
          SELECT lat, lng FROM route_progress
          WHERE outing_id = ? AND leg = ? AND reached_at IS NOT NULL
          ORDER BY step_index DESC LIMIT 1
        `)
        .get(outingMeta.outingId, leg);
      const fallbackStep = reachedStep || db
        .prepare(`
          SELECT lat, lng FROM route_progress
          WHERE outing_id = ? AND leg = ?
          ORDER BY step_index ASC LIMIT 1
        `)
        .get(outingMeta.outingId, leg);
      if (fallbackStep) {
        loc = { latitude: fallbackStep.lat, longitude: fallbackStep.lng };
      }
    }

    const svRes = await mapsProvider.fetchStreetViewOnDemand({
      location: loc,
      fetchImage,
      waitForSpacing,
      sleepFn,
    });
    if (!svRes.ok) {
      return svRes;
    }

    let refs = [];
    let sources = [];
    try { refs = JSON.parse(session.street_view_refs_json || '[]'); } catch {}
    try { sources = JSON.parse(session.fact_sources_json || '[]'); } catch {}

    refs.push({
      panoId: svRes.panoId,
      captureDate: svRes.captureDate,
      acquiredAt: svRes.acquiredAt,
      isHistoricalReference: true,
      factSource: 'google_street_view_historical',
      imageFetched: Boolean(svRes.imageFetched),
      ...(svRes.imagePath ? { imagePath: svRes.imagePath } : {}),
      phase: outingMeta.status,
    });
    if (!sources.includes('google_street_view_historical')) {
      sources.push('google_street_view_historical');
    }

    const nowIso = new Date(Number(now())).toISOString();
    db.prepare(`
      UPDATE outing_sessions SET street_view_refs_json = ?, fact_sources_json = ?, updated_at = ?
      WHERE outing_id = ?
    `).run(JSON.stringify(refs), JSON.stringify(sources), nowIso, outingMeta.outingId);

    return svRes;
  }

  function resumeOrReplan({ outingMeta, action = 'resume', cursorMs }) {
    const cursorIso = new Date(cursorMs).toISOString();
    const meta = { ...outingMeta };

    if (action === 'abort') {
      meta.status = 'aborted';
      db.prepare("UPDATE outing_sessions SET status = 'aborted', updated_at = ? WHERE outing_id = ?")
        .run(cursorIso, meta.outingId);
      return { ok: true, outingMeta: meta, aborted: true };
    }

    if (action === 'return_home') {
      const prevStatus = meta.pausedFromStatus || meta.status;
      if (prevStatus === 'walking_outbound') {
        const walkedBackSec = Math.max(60, Math.round(Number(meta.legElapsedSec || 60)));
        meta.status = 'walking_return';
        meta.returnDurationSec = walkedBackSec;
        meta.legElapsedSec = 0;
        meta.returnStartedAt = cursorIso;
        delete meta.pausedFromStatus;
        db.prepare(`
          UPDATE outing_sessions
          SET status = 'walking_return', return_duration_sec = ?, return_started_at = ?, updated_at = ?
          WHERE outing_id = ?
        `).run(walkedBackSec, cursorIso, cursorIso, meta.outingId);
        return { ok: true, outingMeta: meta, aborted: false };
      }
      meta.status = prevStatus === 'at_destination' ? 'walking_return' : 'walking_return';
      meta.legElapsedSec = prevStatus === 'walking_return' ? Number(meta.legElapsedSec || 0) : 0;
      delete meta.pausedFromStatus;
      db.prepare("UPDATE outing_sessions SET status = 'walking_return', updated_at = ? WHERE outing_id = ?")
        .run(cursorIso, meta.outingId);
      return { ok: true, outingMeta: meta, aborted: false };
    }

    const restoredStatus = meta.pausedFromStatus && meta.pausedFromStatus !== 'paused_after_restart'
      ? meta.pausedFromStatus
      : 'walking_outbound';
    meta.status = restoredStatus;
    delete meta.pausedFromStatus;
    db.prepare('UPDATE outing_sessions SET status = ?, updated_at = ? WHERE outing_id = ?')
      .run(restoredStatus, cursorIso, meta.outingId);
    return { ok: true, outingMeta: meta, aborted: false };
  }

  function getOutingDetails(outingId) {
    if (!outingId) return null;
    const row = db.prepare(`
      SELECT outing_id, status, origin_area_label, destination_place_id, destination_name,
             destination_category, outbound_distance_m, outbound_duration_sec,
             return_distance_m, return_duration_sec, stay_duration_min,
             street_view_refs_json, fact_sources_json, started_at, arrived_at,
             return_started_at, completed_at
      FROM outing_sessions
      WHERE outing_id = ?
    `).get(outingId);
    if (!row) return null;

    const counts = db.prepare(`
      SELECT COUNT(*) AS total,
             SUM(CASE WHEN reached_at IS NOT NULL THEN 1 ELSE 0 END) AS reached
      FROM route_progress
      WHERE outing_id = ?
    `).get(outingId);

    let streetViewRefs = [];
    let factSources = [];
    try { streetViewRefs = JSON.parse(row.street_view_refs_json || '[]'); } catch {}
    try { factSources = JSON.parse(row.fact_sources_json || '[]'); } catch {}

    return {
      outingId: row.outing_id,
      status: row.status,
      originAreaLabel: row.origin_area_label,
      destinationPlaceId: row.destination_place_id,
      destinationName: row.destination_name,
      destinationCategory: row.destination_category,
      outboundDistanceM: Number(row.outbound_distance_m),
      outboundDurationSec: Number(row.outbound_duration_sec),
      returnDistanceM: Number(row.return_distance_m),
      returnDurationSec: Number(row.return_duration_sec),
      stayDurationMin: Number(row.stay_duration_min),
      waypointsTotal: Number(counts?.total ?? 0),
      waypointsReached: Number(counts?.reached ?? 0),
      streetViewRefs,
      factSources,
      startedAt: row.started_at,
      arrivedAt: row.arrived_at,
      returnStartedAt: row.return_started_at,
      completedAt: row.completed_at,
    };
  }

  return {
    planOuting,
    advanceActiveOuting,
    inspectCurrentStreetView,
    resumeOrReplan,
    getOutingDetails,
  };
}
