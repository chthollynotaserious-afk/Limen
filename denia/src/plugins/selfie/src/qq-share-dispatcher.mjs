import { dataPath } from '../../../paths.mjs';
import fs from 'node:fs';
import path from 'node:path';

// Delivery is an explicit channel capability. No ambient HTTP endpoint or default recipient.
export async function dispatchSelfieToQQ({
  outboundRelativePath, caption, targetType = 'private', targetId, dryRun = false,
}, { sendImage } = {}) {
  if (targetType !== 'private' || !/^\d{1,16}$/.test(String(targetId ?? ''))) {
    return { ok: false, code: 'SELFIE_TARGET_INVALID' };
  }
  const key = 'private:' + targetId;
  if (dryRun) return { ok: true, dryRun, key, imageRef: outboundRelativePath, caption };
  if (!sendImage) return { ok: false, code: 'IMAGE_CHANNEL_UNAVAILABLE' };
  return sendImage(key, outboundRelativePath, caption);
}

/**
 * Writes a lightweight structured `selfie_event` into the shared memory directory
 * (DENIA_HOME/state/selfie-events.json & memory-book.json).
 * NEVER stores Base64 or raw binary data in memory or prompt context.
 */
export function recordSelfieMemoryEvent(
  indexEntry,
  sharedMemoryDir = dataPath('state')
) {
  fs.mkdirSync(sharedMemoryDir, { recursive: true });

  const eventRecord = {
    type: 'selfie_event',
    selfie_id: indexEntry.selfie_id,
    timestamp: indexEntry.timestamp,
    scene: indexEntry.scene,
    location: indexEntry.location,
    outfit: indexEntry.outfit,
    outfit_name_zh: indexEntry.outfit_name_zh,
    mood: indexEntry.mood,
    caption: indexEntry.caption,
    file_path: indexEntry.file_path,
    outbound_relative_path: indexEntry.outbound_relative_path,
    trigger_type: indexEntry.trigger_type,
    channel_used: indexEntry.channel_used,
    model_used: indexEntry.model_used,
  };

  // 1. Append to dedicated DENIA_HOME/state/selfie-events.json
  const eventsPath = path.join(sharedMemoryDir, 'selfie-events.json');
  let eventsDoc = { schema_version: '1.0.0', events: [] };
  if (fs.existsSync(eventsPath)) {
    try {
      eventsDoc = JSON.parse(fs.readFileSync(eventsPath, 'utf8'));
      if (!Array.isArray(eventsDoc.events)) eventsDoc.events = [];
    } catch {}
  }
  eventsDoc.events.push(eventRecord);
  // Keep latest 200 events in active memory file
  if (eventsDoc.events.length > 200) {
    eventsDoc.events = eventsDoc.events.slice(-200);
  }
  eventsDoc.updated_at = new Date().toISOString();
  fs.writeFileSync(eventsPath, JSON.stringify(eventsDoc, null, 2), 'utf8');

  // 2. Also append a human-readable lightweight note into memory-book.json if it exists
  const memoryBookPath = path.join(sharedMemoryDir, 'memory-book.json');
  if (fs.existsSync(memoryBookPath)) {
    try {
      const book = JSON.parse(fs.readFileSync(memoryBookPath, 'utf8'));
      if (Array.isArray(book.entries)) {
        book.entries.push({
          id: `mem_${indexEntry.selfie_id}`,
          ts: Date.now(),
          category: 'selfie_event',
          summary: `[自拍记录 ${indexEntry.timestamp.slice(0, 16)}] 角色在「${indexEntry.location}」穿「${indexEntry.outfit_name_zh || indexEntry.outfit}」拍了一张自拍（表情：${indexEntry.mood}），配文：“${indexEntry.caption}”（文件：${indexEntry.file_path}）`,
          metadata: eventRecord,
        });
        fs.writeFileSync(memoryBookPath, JSON.stringify(book, null, 2), 'utf8');
      }
    } catch {}
  }

  return eventRecord;
}
