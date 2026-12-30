import { dataPath } from '../../../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Denia Selfie System (DSS) — Phase 5: Continuity State & Storage Manager
 *
 * Manages:
 * - `DENIA_HOME/selfies/state/current-state.json`
 * - `DENIA_HOME/selfies/generated/YYYY/MM/DD/<selfie_id>.<ext>`
 * - `DENIA_HOME/state/outbound-images/selfies/<selfie_id>.<ext>`
 * - `DENIA_HOME/selfies/index/selfie-index.json`
 * - `DENIA_HOME/selfies/logs/generation-log.jsonl`
 */

const CONTINUITY_LOCK_MS = 30 * 60 * 1000; // 30 minutes continuity window

export function ensureSelfieDirectories(baseDir = dataPath('selfies'), outboundBaseDir = dataPath('state/outbound-images')) {
  const dirs = {
    baseDir,
    referenceDir: path.join(baseDir, 'reference'),
    generatedDir: path.join(baseDir, 'generated'),
    stateDir: path.join(baseDir, 'state'),
    indexDir: path.join(baseDir, 'index'),
    logsDir: path.join(baseDir, 'logs'),
    flowInboxDir: path.join(baseDir, 'flow-inbox'),
    outboundSelfiesDir: path.join(outboundBaseDir, 'selfies'),
  };

  for (const d of Object.values(dirs)) {
    fs.mkdirSync(d, { recursive: true });
  }

  return dirs;
}

export function getTimeSlotForDate(date = new Date()) {
  const hour = date.getHours();
  if (hour >= 6 && hour < 11) return 'morning';
  if (hour >= 11 && hour < 14) return 'noon';
  if (hour >= 14 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 20) return 'sunset_evening';
  return 'night';
}

export function loadContinuityState(stateDir = dataPath('selfies/state')) {
  const statePath = path.join(stateDir, 'current-state.json');
  const now = new Date();
  const todayStr = now.toISOString().slice(0, 10);

  if (fs.existsSync(statePath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return existing;
    } catch {}
  }

  const initialState = {
    current_date: todayStr,
    time_slot: getTimeSlotForDate(now),
    current_outfit: 'default',
    hairstyle_variant: 'default',
    accessory_state: 'none',
    current_location: 'cafe_window',
    recent_activity: 'having afternoon strawberry cake and reading a book',
    mood_baseline: 'gentle_smile',
    last_selfie_at: null,
    last_scene_hash: null,
  };

  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(initialState, null, 2), 'utf8');
  return initialState;
}

/**
 * Resolves continuity between the current state and an incoming selfie request.
 * Prevents absurd jumps (e.g. changing outfit/location within 30 minutes without an explicit transition reason).
 */
export function resolveContinuityState(request = {}, currentState = {}, now = new Date()) {
  const lastTs = currentState.last_selfie_at ? Date.parse(currentState.last_selfie_at) : 0;
  const elapsedMs = lastTs ? now.getTime() - lastTs : Infinity;
  const withinContinuityWindow = elapsedMs >= 0 && elapsedMs < CONTINUITY_LOCK_MS;
  const explicitTransition = Boolean(request.explicitTransition);

  let resolvedOutfit = request.outfit || currentState.current_outfit || 'default';
  let resolvedLocation = request.location || currentState.current_location || 'cafe_window';
  let resolvedScene =
    request.sceneDescription ||
    request.scene ||
    currentState.recent_activity ||
    'cozy afternoon cafe table by the window';
  let continuityInherited = false;

  if (withinContinuityWindow && !explicitTransition) {
    // Lock outfit and location to maintain 30-minute physical continuity
    resolvedOutfit = currentState.current_outfit || resolvedOutfit;
    resolvedLocation = currentState.current_location || resolvedLocation;
    if (!request.sceneDescription && !request.scene) {
      resolvedScene = currentState.recent_activity || resolvedScene;
    }
    continuityInherited = true;
  }

  return {
    ...request,
    outfit: resolvedOutfit,
    location: resolvedLocation,
    scene: resolvedScene,
    sceneDescription: resolvedScene,
    timeSlot: request.timeSlot || getTimeSlotForDate(now),
    continuityInherited,
    elapsedSinceLastSelfieMs: Number.isFinite(elapsedMs) ? elapsedMs : null,
  };
}

export function loadSelfieIndex(indexDir = dataPath('selfies/index')) {
  const indexPath = path.join(indexDir, 'selfie-index.json');
  if (fs.existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      if (Array.isArray(parsed.items)) return parsed;
    } catch {}
  }
  return {
    schema_version: '1.0.0',
    updated_at: new Date().toISOString(),
    items: [],
  };
}

export function appendGenerationLog(logsDir, logEntry) {
  fs.mkdirSync(logsDir, { recursive: true });
  const logPath = path.join(logsDir, 'generation-log.jsonl');
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    ...logEntry,
  });
  fs.appendFileSync(logPath, line + '\n', 'utf8');
}

export function archiveGeneratedSelfie({
  imageBuffer,
  ext = '.jpg',
  mimeType = 'image/jpeg',
  sha256,
  compiledPrompt,
  providerResult,
  auditResult,
  request,
  caption,
  baseDir = dataPath('selfies'),
  outboundBaseDir = dataPath('state/outbound-images'),
  now = new Date(),
}) {
  const dirs = ensureSelfieDirectories(baseDir, outboundBaseDir);
  const iso = now.toISOString();
  const [yyyy, mm, dd] = iso.slice(0, 10).split('-');

  const selfieId = `selfie_${yyyy}${mm}${dd}_${now
    .toTimeString()
    .slice(0, 8)
    .replace(/:/g, '')}_${crypto.randomBytes(3).toString('hex')}`;

  const cleanExt = ext.startsWith('.') ? ext : `.${ext}`;
  const filename = `${selfieId}${cleanExt}`;

  // 1. Save to DENIA_HOME/selfies/generated/YYYY/MM/DD/<selfie_id>.<ext>
  const dayDir = path.join(dirs.generatedDir, yyyy, mm, dd);
  fs.mkdirSync(dayDir, { recursive: true });
  const generatedFilePath = path.join(dayDir, filename);
  fs.writeFileSync(generatedFilePath, imageBuffer);

  // 2. Stage flat filename directly to DENIA_HOME/state/outbound-images/<selfie_id>.<ext>
  // (Matches outbound-image.js requirement: name === path.basename(name) && dirname(actual) === root)
  fs.mkdirSync(outboundBaseDir, { recursive: true });
  const outboundFilePath = path.join(outboundBaseDir, filename);
  fs.writeFileSync(outboundFilePath, imageBuffer);
  const outboundRelativePath = filename;

  // 3. Update Continuity State (DENIA_HOME/selfies/state/current-state.json)
  const meta = compiledPrompt.compiledMetadata || {};
  const newState = {
    current_date: `${yyyy}-${mm}-${dd}`,
    time_slot: meta.timeSlot || getTimeSlotForDate(now),
    current_outfit: meta.outfit || 'default',
    hairstyle_variant: 'default',
    accessory_state: 'none',
    current_location: meta.location || 'cafe_window',
    recent_activity: meta.scene || 'taking a casual daily selfie',
    mood_baseline: meta.expression || 'gentle_smile',
    last_selfie_at: iso,
    last_scene_hash: compiledPrompt.sceneHash,
    last_selfie_id: selfieId,
  };
  fs.writeFileSync(
    path.join(dirs.stateDir, 'current-state.json'),
    JSON.stringify(newState, null, 2),
    'utf8'
  );

  // 4. Update Selfie Index (DENIA_HOME/selfies/index/selfie-index.json)
  const indexData = loadSelfieIndex(dirs.indexDir);
  const indexEntry = {
    selfie_id: selfieId,
    timestamp: iso,
    trigger_type: request?.triggerType || 'explicit_user_request',
    channel_used: providerResult.channel,
    model_used: providerResult.modelUsed,
    cost_usd: Number(providerResult.costUsd || 0),
    latency_ms: Number(providerResult.latencyMs || 0),
    scene: meta.scene,
    location: meta.location,
    outfit: meta.outfit,
    outfit_name_zh: meta.outfitNameZh,
    mood: meta.expression,
    time_slot: meta.timeSlot,
    scene_hash: compiledPrompt.sceneHash,
    image_sha256: sha256,
    mime_type: mimeType,
    width: auditResult?.binaryInfo?.width || 1080,
    height: auditResult?.binaryInfo?.height || 1440,
    size_bytes: imageBuffer.length,
    identity_score: auditResult?.identityCheck?.score || 0.95,
    caption: caption || '',
    file_path: generatedFilePath,
    outbound_relative_path: outboundRelativePath,
    reference_files_used: meta.referenceFilenames || [],
  };

  indexData.items.push(indexEntry);
  indexData.updated_at = iso;
  fs.writeFileSync(
    path.join(dirs.indexDir, 'selfie-index.json'),
    JSON.stringify(indexData, null, 2),
    'utf8'
  );

  // 5. Append to Generation Log (DENIA_HOME/selfies/logs/generation-log.jsonl)
  appendGenerationLog(dirs.logsDir, {
    event: 'SELFIE_GENERATED_AND_ARCHIVED',
    ...indexEntry,
  });

  return {
    selfieId,
    generatedFilePath,
    outboundFilePath,
    outboundRelativePath,
    indexEntry,
    updatedState: newState,
  };
}
