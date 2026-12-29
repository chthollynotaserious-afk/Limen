import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { verify } from './migration.mjs';
import { composePersonaLayers } from './persona-layers.js';
import { personaNameFromCard, buildPersonaIdentity } from './persona-identity.js';
import { createRecall, formatMemoryBlock } from './recall/recall.mjs';
import { createHiddenChecker } from './recall/sealed.mjs';

const sha = data => createHash('sha256').update(data).digest('hex');
const read = file => fs.readFileSync(file, 'utf8');

// A migrated profile is bound to its original owner. No global or cross-room fallback.
export function openContinuity(home, owner, self) {
  const dir = path.join(home, 'continuity');
  const metaFile = path.join(dir, 'manifest.json');
  if (sha(read(metaFile)) !== read(path.join(home, 'prepared'))) throw new Error('PROFILE_INCOMPLETE');
  const meta = verify(dir);
  if (sha(meta.salt + ':' + owner) !== meta.ownerBinding) throw new Error('PROFILE_OWNER_MISMATCH');
  const base = path.join(dir, 'original');
  const stateDir = path.join(base, 'state');
  if (meta.files['state/self-identity.json']) {
    const expected = JSON.parse(read(path.join(stateDir,'self-identity.json'))).userId;
    if (!expected || String(expected) !== String(self)) throw new Error('PROFILE_BOT_MISMATCH');
  }
  const layer = name => meta.files['character/' + name] ? read(path.join(base,'character',name)).trim() : '';
  const core = layer('persona.md');
  if (!core) throw new Error('PROFILE_EMPTY');
  const persona = composePersonaLayers({
    core, identity: buildPersonaIdentity({ name: personaNameFromCard(core, 'Denia') }),
    tone: layer('persona.tone.md'), daily: layer('persona.daily.md'),
    scene: layer('persona.scenes/qq-private.md'), sceneId: 'qq-private', mode: 'v2', maxChars: 12000,
  });
  const card = JSON.parse(layer('memory/memory-card.json'));
  if (!Array.isArray(card.records)) throw new Error('BAD_MEMORY_CARD');
  const dbPath = path.join(stateDir,'memory-v2.sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY');
    if (db.prepare("SELECT value FROM meta WHERE key='built'").get()?.value !== '1') throw new Error('MEMORY_NOT_BUILT');
    const key = 'private:' + owner;
    const options = { memoryV2: true, stateDir, dbPath, ownerQQ: String(owner), timeZone: 'Europe/London' };
    const hidden = createHiddenChecker(options);
    const recall = createRecall({ ...options, store: { db, dbPath, ownerKey: key, options } });
    return {
      emotion() {
        if (!meta.files['state/emotion-state.json']) return null;
        const { valence, arousal, energy, updatedAt } = JSON.parse(read(path.join(stateDir,'emotion-state.json')));
        return { valence, arousal, energy, updatedAt, frozen: true };
      },
      persona, cards: card.records.length,
      ownerCards() {
        hidden.refresh();
        if (hidden.unreadable()) return [];
        return card.records.slice(-10000).filter(r=>r?.conversationKey===key && !r.groupId &&
          typeof r.text==='string' && r.text.trim() && !hidden({key,text:r.text,at:Date.parse(r.createdAt),messageId:r.messageId}) &&
          !hidden.isTextHidden(r.text,key)).slice(-1000).map(r=>({text:r.text.slice(0,500),at:Date.parse(r.createdAt)}));
      },
      visibleAll(items) {
        hidden.refresh();
        return hidden.unreadable()?[]:items.filter(x=>!hidden.isTextHidden(x.text,key));
      },
      search(room, text, now = Date.now()) {
        if (room !== key || !text.trim()) return '';
        hidden.refresh();
        if (hidden.unreadable()) return '';
        const result = recall.search({ key, text, now, maxChars: 1800, visible: [] });
        const safe = result.items.filter(item => !hidden.isTextHidden(item.gist, key, item.at));
        const block = formatMemoryBlock(safe, 1800);
        return hidden.isTextHidden(block, key) ? '' : block;
      },
      close: () => db.close(),
    };
  } catch (err) { db.close(); throw err; }
}
