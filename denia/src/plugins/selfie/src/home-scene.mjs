import { lifeSimDbPath, lifeSimPath } from '../../../lifesim-paths.js';
// 仅从本次模拟场景中读取家具。
// 只读 lifesim.sqlite（readOnly），零网络；DB/目录缺失或任何异常都返回空串，绝不影响出图。
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const DB_PATH = lifeSimDbPath();
const CATALOGUE_PATH = lifeSimPath('config/shop.catalogue.json');

const BASE_VISUAL = {
  carpet: 'a floor carpet', large_desk: 'a large desk', computer: 'a desktop computer', low_bookshelf_reachable: 'a low bookshelf',
  floor_lamp: 'a floor lamp', bed_2x2: 'a 2m-wide bed', dark_solid_bedding: 'dark solid-colour bedding', thick_warm_quilt: 'a thick warm quilt',
  waist_pillow_display: 'a waist pillow', waist_pillow_hug: 'a hugging pillow', semi_open_counter: 'a semi-open kitchen counter',
  fridge: 'a fridge', dishwasher: 'a dishwasher', washing_machine: 'a washing machine', wardrobe: 'a wardrobe',
};

// 位置词 → 区域。顺序即优先级；都不命中时按「家里随便一角」处理。
const ZONE_RULES = [
  { re: /(床|卧室|被子|睡|bed|bedroom|pillow|quilt|sleep)/i, zones: ['bed_area'] },
  { re: /(书桌|电脑|学习|办公|桌前|desk|study|computer|monitor|keyboard)/i, zones: ['study_corner'] },
  { re: /(厨房|做饭|咖啡|煮|kitchen|cook|counter)/i, zones: ['kitchen_utility'] },
  { re: /(窗|阳光|晒太阳|落地窗|window|sunlight|sunbath)/i, zones: ['window_sunlight_spot', 'floor_living'] },
];
const HOME_RE = /(家|房间|屋|客厅|卧室|窗边|书桌|床|厨房|home|apartment|flat|studio|bedroom|living\s*room|room|window|desk|kitchen|cozy_home)/i;
const OUTDOOR_RE = /(cafe|咖啡店|咖啡馆|bookstore|书店|walk|散步|街|park|公园|outdoor|户外|sunset|balcony|阳台|beach|海边|campus|校园|restaurant|餐厅|地铁|商场)/i;

function visualOf(row, catalogue) {
  const itemId = /^(.+)-\d+$/.exec(row.object_id)?.[1];
  const item = itemId ? catalogue.get(itemId) : null;
  if (item?.visual) return item.visual;
  if (row.acquisition_source === 'initial') return BASE_VISUAL[row.label] || null;
  return item?.name || row.label || null;
}

/**
 * @param {{location?:string, sceneDesc?:string, sceneKey?:string, userMessage?:string}} req
 * @returns {string} 一行英文背景说明；不适用或读不到则 ''
 */
export function buildRoomLine({ location = '', sceneDesc = '', sceneKey = '', userMessage = '' } = {}) {
  try {
    const text = `${location} ${sceneKey} ${sceneDesc} ${userMessage}`;
    const tag = `${location} ${sceneKey}`;
    const atHome = HOME_RE.test(tag) || (HOME_RE.test(text) && !OUTDOOR_RE.test(text));
    if (!atHome || OUTDOOR_RE.test(tag)) return '';
    if (!fs.existsSync(DB_PATH)) return '';
    const catalogue = new Map(JSON.parse(fs.readFileSync(CATALOGUE_PATH, 'utf8')).items.map((i) => [i.itemId, i]));
    const rule = ZONE_RULES.find((r) => r.re.test(text));
    const zones = rule ? rule.zones : ['floor_living', 'window_sunlight_spot'];
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    let rows;
    try {
      rows = db.prepare('SELECT object_id, zone_id, label, acquisition_source FROM room_objects WHERE removed = 0 ORDER BY (acquisition_source = \'initial\') ASC, updated_at DESC').all();
    } finally { db.close(); }
    const picked = [];
    for (const z of zones) {
      for (const r of rows.filter((x) => x.zone_id === z)) {
        const v = visualOf(r, catalogue);
        if (v && !picked.includes(v)) picked.push(v);
      }
    }
    if (!picked.length) return '';
    const names = picked.slice(0, 8).join(', ');
    return `Furnishings in this simulated room (keep the background consistent with these; do not invent other large furniture): ${names}.`;
  } catch {
    return '';
  }
}
