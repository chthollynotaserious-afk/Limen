/**
 * 插件宿主默认只读材料端口（仅向获批 materials:self-diary / materials:self-lifesim 的插件注入）。
 * 绝不暴露聊天记录、好友隐私或密钥。
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveDiaryRoot } from '../diary-store.js';

const MAX_DIARY_FILES = 14;

export function createDefaultSelfMaterials({completedLife=()=>[]}={}) {
  return Object.freeze({
    readDiary() {
      const dir = path.join(resolveDiaryRoot(), 'entries');
      const names = fs.readdirSync(dir, { recursive: true })
        .map(String)
        .filter((n) => /^\d{4}-\d{2}-\d{2}.*\.md$/.test(path.basename(n)))
        .sort((a, b) => path.basename(a).localeCompare(path.basename(b)))
        .slice(-MAX_DIARY_FILES);
      return names.map((n) => ({
        text: fs.readFileSync(path.join(dir, n), 'utf8'),
        at: Date.parse(path.basename(n).slice(0, 10) + 'T12:00:00Z'),
      }));
    },
    readLifeFacts() {
      return completedLife();
    },
  });
}
