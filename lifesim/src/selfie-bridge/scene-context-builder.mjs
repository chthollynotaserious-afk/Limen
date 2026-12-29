import crypto from 'node:crypto';
import {
  HOME_PUBLIC_AREA_LABEL,
  assertNoResidentialLeak,
  detectResidentialLeak,
  sanitizeLocationLabel,
} from '../security/privacy-guard.mjs';

export const RENDERING_MODES = Object.freeze([
  'location_accurate',
  'location_inspired',
  'contextual_scene',
]);

export const LOCATION_SCOPES = Object.freeze([
  'private_residential',
  'public_outdoor',
  'public_indoor',
  'simulated',
]);

export const CAMERA_COMPOSITIONS = Object.freeze([
  'front_handheld_selfie',
  'half_body_selfie',
  'full_body_environmental',
  'wide_angle_travel',
  'mirror_selfie',
  'seated_cafe_selfie',
  'landscape_scenic',
]);

function deriveLighting(weather = {}, localTime = {}) {
  const isDay =
    weather?.isDaylight !== undefined
      ? Boolean(weather.isDaylight)
      : localTime?.hour >= 7 && localTime?.hour < 18;
  const condition = String(weather?.condition || 'unknown');
  if (!isDay) {
    return condition === 'clear' ? 'cool_evening_indoor_warmth' : 'night_ambient';
  }
  if (condition === 'clear' || condition === 'partly_cloudy') {
    return 'natural_daylight_sunlit';
  }
  if (condition === 'overcast' || condition === 'fog') {
    return 'soft_overcast';
  }
  if (condition === 'rain' || condition === 'drizzle' || condition === 'storm') {
    return 'diffused_rain_sky';
  }
  return 'ambient_daylight';
}

function chooseDefaultComposition({ scope, category, renderingMode }) {
  if (scope === 'public_outdoor') {
    return renderingMode === 'location_accurate'
      ? 'full_body_environmental'
      : 'wide_angle_travel';
  }
  if (scope === 'public_indoor') {
    if (category === 'cafe' || category === 'restaurant' || category === 'bakery') {
      return 'seated_cafe_selfie';
    }
    return 'half_body_selfie';
  }
  return 'half_body_selfie';
}

/**
 * Convert real-world/indoor references into a sanitized structured scene context (§25).
 * Strictly enforces residential privacy (§9, §30), imagery-vs-weather date separation (§24.3),
 * and usage-rights filtering (§24.2, §33). Zero LLM calls.
 */
export function buildSceneContext({
  location = {},
  activity = {},
  localTime = {},
  weather = null,
  streetViewReferences = [],
  placeReferences = [],
  roomObjects = [],
  renderingMode = 'location_inspired',
  cameraComposition = null,
} = {}) {
  const requestedMode = RENDERING_MODES.includes(renderingMode)
    ? renderingMode
    : 'location_inspired';

  const rawScope = location?.isPrivateHome === true
    ? 'private_residential'
    : String(location?.scope || 'private_residential');
  const scope = LOCATION_SCOPES.includes(rawScope) ? rawScope : 'private_residential';
  const isPrivateHome = scope === 'private_residential';

  const locationId = isPrivateHome
    ? 'home_fixture_studio'
    : String(location?.locationId || location?.placeId || 'loc_unspecified');

  const displayName = isPrivateHome
    ? HOME_PUBLIC_AREA_LABEL
    : sanitizeLocationLabel(location?.displayName || location?.name || HOME_PUBLIC_AREA_LABEL, {
        isPrivateHome: false,
      });

  const allowExternalReferenceUpload = isPrivateHome
    ? Boolean(location?.explicitPrivateUploadAuthorized === true)
    : true;

  const excludedReferences = [];
  const rawSv = Array.isArray(streetViewReferences) ? streetViewReferences : [];
  const usableStreetView = [];

  for (const sv of rawSv) {
    if (!sv || typeof sv !== 'object') continue;
    if (isPrivateHome && !allowExternalReferenceUpload) {
      excludedReferences.push({
        type: 'street_view',
        panoId: sv.panoId || null,
        reason: 'private_home_upload_forbidden',
      });
      continue;
    }
    if (sv.usageRightsPermitted === false) {
      excludedReferences.push({
        type: 'street_view',
        panoId: sv.panoId || null,
        reason: 'usage_rights_unclear',
      });
      continue;
    }
    usableStreetView.push({
      panoId: sv.panoId ? String(sv.panoId) : null,
      captureDate: sv.captureDate ? String(sv.captureDate) : null,
      acquiredAt: sv.acquiredAt ? String(sv.acquiredAt) : null,
      copyright: sv.copyright ? String(sv.copyright) : null,
      imageFetched: Boolean(sv.imageFetched),
      imagePath: sv.imagePath ? String(sv.imagePath) : null,
      isHistoricalReference: true,
      factSource: 'google_street_view_historical',
    });
  }

  const rawPlaces = Array.isArray(placeReferences) ? placeReferences : [];
  const usablePlacePhotos = [];
  for (const pr of rawPlaces) {
    if (!pr || typeof pr !== 'object') continue;
    if (isPrivateHome && !allowExternalReferenceUpload) {
      excludedReferences.push({
        type: 'places_photo',
        photoId: pr.photoId || pr.name || null,
        reason: 'private_home_upload_forbidden',
      });
      continue;
    }
    if (pr.usageRightsPermitted !== true) {
      excludedReferences.push({
        type: 'places_photo',
        photoId: pr.photoId || pr.name || null,
        reason: 'usage_rights_unclear',
      });
      continue;
    }
    const rawAddr = pr.attribution ? String(pr.attribution) : '';
    if (detectResidentialLeak(rawAddr)) {
      excludedReferences.push({
        type: 'places_photo',
        photoId: pr.photoId || null,
        reason: 'residential_leak_excluded',
      });
      continue;
    }
    usablePlacePhotos.push({
      photoId: pr.photoId ? String(pr.photoId) : null,
      attribution: rawAddr,
      uri: pr.uri ? String(pr.uri) : null,
      captureDate: pr.captureDate ? String(pr.captureDate) : null,
      usageRightsPermitted: true,
      factSource: 'google_places_photo',
    });
  }

  const hasVisualRef =
    usableStreetView.some((sv) => sv.imageFetched && sv.imagePath) ||
    usablePlacePhotos.length > 0;
  const hasMetadataRef =
    usableStreetView.some((sv) => Boolean(sv.panoId)) ||
    Boolean(!isPrivateHome && location?.verified === true);

  let effectiveRenderingMode = requestedMode;
  let degradedFromMode = null;
  if (requestedMode === 'location_accurate' && !hasVisualRef && !hasMetadataRef) {
    effectiveRenderingMode = 'contextual_scene';
    degradedFromMode = 'location_accurate';
  }

  let accuracy;
  if (effectiveRenderingMode === 'contextual_scene') {
    accuracy = 'synthetic';
  } else if (isPrivateHome) {
    accuracy = Array.isArray(roomObjects) && roomObjects.length > 0 ? 'inspired' : 'synthetic';
  } else if (hasVisualRef) {
    accuracy = 'verified';
  } else if (hasMetadataRef) {
    accuracy = 'partially_verified';
  } else if (location?.category) {
    accuracy = 'inspired';
  } else {
    accuracy = 'synthetic';
  }

  const category = String(
    location?.category || (isPrivateHome ? 'home_studio' : 'public_place'),
  );
  const composition = CAMERA_COMPOSITIONS.includes(cameraComposition)
    ? cameraComposition
    : chooseDefaultComposition({
        scope,
        category,
        renderingMode: effectiveRenderingMode,
      });

  const activeRoomObjs = Array.isArray(roomObjects) ? roomObjects : [];
  const foreground = [];
  const midground = [];
  const background = [];
  for (const obj of activeRoomObjs.slice(0, 8)) {
    const lbl = String(obj?.label || obj?.name || '').trim();
    if (!lbl) continue;
    if (obj?.category === 'furniture') background.push(lbl);
    else midground.push(lbl);
  }
  if (activity?.label) {
    foreground.push(String(activity.label));
  }

  const safeLandmarks =
    effectiveRenderingMode === 'contextual_scene' || isPrivateHome
      ? []
      : (Array.isArray(location?.landmarks) ? location.landmarks.map(String) : []);

  const latestSvCaptureDate = usableStreetView.find((sv) => sv.captureDate)?.captureDate || null;
  const latestSvAcquiredAt = usableStreetView.find((sv) => sv.acquiredAt)?.acquiredAt || null;

  const hh = Number.isFinite(Number(localTime?.hour)) ? String(localTime.hour).padStart(2, '0') : '12';
  const mm = Number.isFinite(Number(localTime?.minute)) ? String(localTime.minute).padStart(2, '0') : '00';
  const hhMm = localTime?.hhMm || `${hh}:${mm}`;

  const timeBucket = `${hh}:00`;
  const weatherCondition = weather?.available ? String(weather.condition || 'unknown') : 'unknown';
  const sceneHashInput = [
    locationId,
    category,
    String(activity?.activityId || 'rest'),
    effectiveRenderingMode,
    weatherCondition,
    timeBucket,
    composition,
  ].join('|');
  const sceneHash = crypto.createHash('sha256').update(sceneHashInput).digest('hex').slice(0, 16);

  const sceneContext = {
    location: {
      locationId,
      displayName,
      scope,
      verified: accuracy === 'verified' || accuracy === 'partially_verified',
      isGeneratedEnvironment: accuracy === 'synthetic',
      claimsAccurateReconstruction:
        effectiveRenderingMode !== 'contextual_scene' &&
        (accuracy === 'verified' || accuracy === 'partially_verified'),
      allowExternalReferenceUpload,
    },
    environment: {
      category,
      zoneId: activity?.zoneId || location?.zoneId || null,
      foreground,
      midground,
      background,
      architecture: effectiveRenderingMode === 'contextual_scene' || !Array.isArray(location?.architecture)
        ? []
        : location.architecture.map(String),
      vegetation: Array.isArray(location?.vegetation) ? location.vegetation.map(String) : [],
      terrain: Array.isArray(location?.terrain) ? location.terrain.map(String) : [],
      landmarks: safeLandmarks,
    },
    conditions: {
      localTime: hhMm,
      weather: weatherCondition,
      temperatureC: weather?.available ? (weather.temperatureC ?? null) : null,
      isDaylight: weather?.isDaylight ?? (Number(hh) >= 7 && Number(hh) < 18),
      weatherCapturedAt: weather?.fetchedAt || null,
      weatherStale: Boolean(weather?.stale),
      lighting: deriveLighting(weather || {}, localTime),
    },
    camera: {
      perspective: composition === 'landscape_scenic' ? 'scenic' : 'selfie',
      distance: scope === 'public_outdoor' ? 'wide' : 'arm_length',
      composition,
      environmentVisible: true,
    },
    references: {
      streetViewAvailable: usableStreetView.length > 0,
      placesPhotosAvailable: usablePlacePhotos.length > 0,
      referenceCaptureDate: latestSvCaptureDate,
      referenceAcquiredAt: latestSvAcquiredAt,
      weatherCapturedAt: weather?.fetchedAt || null,
      weatherAndImageryDatesSeparated: true,
      streetView: usableStreetView,
      placePhotos: usablePlacePhotos,
      excludedReferences,
    },
    renderingMode: effectiveRenderingMode,
    requestedRenderingMode: requestedMode,
    ...(degradedFromMode ? { degradedFromMode } : {}),
    accuracy,
    sceneHash,
  };

  assertNoResidentialLeak(JSON.stringify(sceneContext), 'sceneContext');
  return sceneContext;
}
