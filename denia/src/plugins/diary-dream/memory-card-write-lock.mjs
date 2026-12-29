import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const held = new Set();

// SQLite supplies an OS-released lock. The lock file holds no memory records.
// Keep callbacks synchronous and do all model/transport work outside the lock.
export function withMemoryCardWrite(paths, write) {
  const dir = path.dirname(path.resolve(paths.json));
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(fs.realpathSync(dir), '.memory-card-write.sqlite');
  if (held.has(lockPath)) return write();

  const db = new DatabaseSync(lockPath);
  try {
    db.exec('PRAGMA busy_timeout=2000; BEGIN IMMEDIATE');
    held.add(lockPath);
    try {
      return write();
    } finally {
      held.delete(lockPath);
      db.exec('ROLLBACK');
    }
  } finally {
    db.close();
  }
}
