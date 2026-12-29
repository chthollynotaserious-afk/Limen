// Private, offline handover. Never infer or open a live configuration file.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';

const databases = ['state/memory-v2.sqlite', 'state/dhma-events.sqlite', 'life.sqlite'];
const text = file => fs.readFileSync(file, 'utf8');
const hash = data => createHash('sha256').update(data).digest('hex');
function check(ok, reason) { if (!ok) throw new Error(reason); }
function names(root) {
  const list = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(p);
      else {
        check(entry.isFile(), 'UNSAFE_ENTRY');
        list.push(path.relative(root, p).split(path.sep).join('/'));
      }
    }
  }
  visit(root);
  return list.sort();
}
function digest(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  const h = createHash('sha256');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf)) > 0) h.update(buf.subarray(0, n));
    return h.digest('hex');
  } finally { fs.closeSync(fd); }
}
function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(to, 0o600);
}
function tableCounts(db) {
  const result = {};
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for (const { name } of tables) {
    check(/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name), 'UNKNOWN_DB_TABLE');
    result[name] = db.prepare('SELECT count(*) AS n FROM "' + name + '"').get().n;
  }
  return result;
}
export function inspectDb(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF');
    const checks = db.prepare('PRAGMA integrity_check').all();
    check(checks.length === 1 && checks[0].integrity_check === 'ok', 'SQLITE_INTEGRITY');
    const foreignKeys = db.prepare('PRAGMA foreign_key_check').all().length;
    return { tables: tableCounts(db), foreignKeys, version: db.prepare('PRAGMA user_version').get().user_version };
  } finally { db.close(); }
}

function inventory(source) {
  const selected = new Map();
  const add = (key, file, required = false) => {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat && !required) return;
    check(stat?.isFile() && fs.realpathSync(file) === path.resolve(file), 'MISSING_OR_LINKED_INPUT');
    selected.set(key, file);
  };
  const group = (key, dir, pattern) => {
    if (!fs.existsSync(dir)) return;
    check(fs.realpathSync(dir) === path.resolve(dir), 'LINKED_INPUT_DIRECTORY');
    for (const name of fs.readdirSync(dir)) if (pattern.test(name)) add(key + '/' + name, path.join(dir, name));
  };
  const { character, state, diary, dreams, life } = source;
  add('character/persona.md', path.join(character, 'persona.md'), true);
  group('character', character, /^(character\.json|persona\.(tone|daily|light)\.md|purpose-outreach\.json)$/);
  group('character/persona.scenes', path.join(character, 'persona.scenes'), /^(qq-private|qq-group|bili|pet)\.md$/);
  add('character/memory/memory-card.json', path.join(character, 'memory/memory-card.json'), true);
  group('character/memory', path.join(character, 'memory'),
    /^(memory-card(-full|-prompt-(qq|bili))?\.md|memory-card-full\.jsonl|memory-card-full-stats\.json|memory-card-prompt-qq-groups\.json|memory-inbox\.jsonl(\.\d+)?|memory-book-index\.json|sync-state\.json|minecraft-events\.jsonl)$/);
  // Historical copies are archival only. Never import service settings or credentials.
  const snapshots = path.join(character,'snapshots');
  const platform = /^(bili-memory(-brief)?\.(json|md)|whale-diary(-private)?\.md|watch-history\.jsonl)$/;
  group('character/bili', path.join(character,'bili'), platform);
  if (fs.existsSync(snapshots)) {
    for (const n of names(snapshots)) {
      const file = path.basename(n);
      if (platform.test(file) || /^(character\.json|persona(\.tone|\.daily|\.light)?\.md|qq-private\.md|qq-group\.md|bili\.md|memory-(card[\w.-]*|inbox|book-index)\.(jsonl?|md))$/.test(file)) {
        add('character/snapshots/' + n, path.join(snapshots,n));
      }
    }
  }
  group('state', state, /^(self-identity\.json|social-affinity\.json|twitter-memory\.json|bili-memory(-brief)?\.(json|md))$/);
  group('state', state, /^(memory-sealed\.json(\.bak)?|memory-self-ops\.jsonl|memory-reconsolidation\.json|dhma-consolidation\.json|dhma-rotation-queue(\.processing)?\.jsonl|purpose-outreach\.json|emotion-a-shadow\.off|emotion-a-shadow(-usage)?\.jsonl?|emotion-shadow-llm-hard\.json|emotion-(state|events|archive)\.json|dream-(state|schedule)\.json)$/);
  group('state/emotion-snapshots', path.join(state, 'emotion-snapshots'), /^[a-zA-Z0-9._-]+\.json$/);
  group('state/dream', path.join(state, 'dream'), /^candidates-\d{4}-\d{2}-\d{2}\.json$/);
  if (fs.existsSync(dreams)) {
    for (const n of names(dreams)) if (n.endsWith('.md')) add('dreams/' + n, path.join(dreams, n));
  }
  if (source.identity) add('identity.json', source.identity, true);
  group('diary/state', path.join(diary, 'state'), /^scheduler\.json$/);
  const entries = path.join(diary, 'entries');
  if (fs.existsSync(entries)) {
    check(fs.realpathSync(entries) === path.resolve(entries), 'LINKED_ENTRIES');
    for (const n of names(entries)) if (n.endsWith('.md')) add('diary/entries/' + n, path.join(entries, n));
  }
  add(databases[0], path.join(state, 'memory-v2.sqlite'), true);
  add(databases[1], path.join(state, 'dhma-events.sqlite'), true);
  add(databases[2], life, true);
  return selected;
}
function privateDir(target) {
  check(path.isAbsolute(target) && !fs.existsSync(target), 'DESTINATION_MUST_BE_NEW');
  fs.mkdirSync(target, { mode: 0o700 });
}
function assertManifest(dir, expected) {
  const found = names(dir);
  check(JSON.stringify(found) === JSON.stringify(Object.keys(expected).sort()), 'FILE_SET_MISMATCH');
  for (const name of found) check(digest(path.join(dir, name)) === expected[name], 'FILE_CONTENT_MISMATCH');
}
export function verify(root) {
  const meta = JSON.parse(text(path.join(root, 'manifest.json')));
  check(meta.version === 1, 'UNKNOWN_LAYOUT');
  const base = path.join(root, 'original');
  assertManifest(base, meta.files);
  for (const name of databases) {
    const actual = inspectDb(path.join(base, name));
    check(!actual.foreignKeys && JSON.stringify(actual) === JSON.stringify(meta.db[name]), 'DATABASE_MISMATCH');
  }
  return meta;
}

// Pin each SQLite read transaction and compare all tables against the online backup.
// Quiescence across independent databases is reported separately, never inferred.
export async function capture(source, target, owner) {
  check(/^\d{5,16}$/.test(String(owner)), 'INVALID_OWNER');
  for (const p of Object.values(source)) check(path.isAbsolute(p) && fs.realpathSync(p) === path.resolve(p), 'INVALID_SOURCE_ROOT');
  check(fs.realpathSync(path.dirname(target)) === path.dirname(target), 'LINKED_TARGET');
  const selected = inventory(source);
  for (const p of Object.values(source)) {
    const rel = path.relative(p, target);
    check(rel.startsWith('..' + path.sep) || path.isAbsolute(rel), 'OVERLAPPING_ROOT');
  }
  privateDir(target);
  const base = path.join(target, 'original');
  const salt = randomUUID();
  const meta = { version: 1, salt, ownerBinding: hash(salt + ':' + owner),
    started: Date.now(), db: {}, files: {}, changedDuringCapture: [] };
  const handles = [];
  try {
    for (const name of databases) {
      const db = new DatabaseSync(selected.get(name), { readOnly: true });
      handles.push(db);
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1500; BEGIN');
      db.prepare('SELECT count(*) FROM sqlite_schema').get();
    }
    for (const [name, from] of selected) {
      if (databases.includes(name)) continue;
      const dest = path.join(base, name);
      copy(from, dest);
      meta.files[name] = digest(dest);
    }
    // Check loose files while all three database snapshots are pinned.
    // Later writes belong to the running source, outside this observation window.
    for (const [name, file] of selected) {
      if (!databases.includes(name) && digest(file) !== meta.files[name]) meta.changedDuringCapture.push(name);
    }
    check([...inventory(source).keys()].sort().join('\n') === [...selected.keys()].sort().join('\n'), 'SOURCE_SET_CHANGED');
    check(meta.changedDuringCapture.length === 0, 'SOURCE_CHANGED');
    meta.filesChecked = Date.now();
    for (const [i, db] of handles.entries()) {
      const name = databases[i], dest = path.join(base, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      const counts = tableCounts(db);
      await backup(db, dest, { rate: 512 });
      db.exec('ROLLBACK');
      fs.chmodSync(dest, 0o600);
      const isolated = new DatabaseSync(dest);
      try { isolated.exec('PRAGMA journal_mode=DELETE'); } finally { isolated.close(); }
      const report = inspectDb(dest);
      check(JSON.stringify(counts) === JSON.stringify(report.tables), 'LIVE_BACKUP_COUNT_MISMATCH');
      check(!report.foreignKeys, 'FOREIGN_KEY_VIOLATION');
      meta.db[name] = report;
      meta.files[name] = digest(dest);
    }
    meta.finished = Date.now();
    fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(meta), { flag: 'wx', mode: 0o600 });
    return meta;
  } finally { for (const db of handles) db.close(); }
}

export function prepare(snapshot, target) {
  check(!path.resolve(target).startsWith(path.resolve(snapshot) + path.sep), 'OVERLAPPING_ROOT');
  const meta = verify(snapshot);
  privateDir(target);
  const profile = path.join(target, 'continuity');
  for (const name of Object.keys(meta.files)) {
    const from = path.join(snapshot, 'original', name);
    copy(from, path.join(profile, 'original', name));
    if (name === 'life.sqlite' || name === 'identity.json' || name.startsWith('diary/') || name.startsWith('state/')) {
      copy(from, path.join(target, name));
      check(digest(path.join(target,name)) === meta.files[name], 'WORKING_COPY_MISMATCH');
    }
  }
  copy(path.join(snapshot, 'manifest.json'), path.join(profile, 'manifest.json'));
  verify(profile);
  fs.writeFileSync(path.join(target,'prepared'), digest(path.join(profile,'manifest.json')), { flag: 'wx', mode: 0o600 });
  return profile;
}

export function restore(profile, target) {
  check(!path.resolve(target).startsWith(path.resolve(profile) + path.sep), 'OVERLAPPING_ROOT');
  const meta = verify(profile);
  privateDir(target);
  for (const name of Object.keys(meta.files)) copy(path.join(profile,'original',name),path.join(target,name));
  assertManifest(target,meta.files);
  return Object.keys(meta.files).length;
}
