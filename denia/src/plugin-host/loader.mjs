/**
 * 插件目录发现与 manifest 规范校验。
 *
 * 目录规范：src/plugins/<id>/{manifest.json, index.mjs}
 * 硬性规矩：所有插件必须声明 enabledByDefault: false。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * 校验插件 manifest 结构是否符合规范。
 * 返回 { ok, errors }
 */
export function validateManifest(manifest, expectedDirName = '') {
  const errors = [];
  if (!isPlainObject(manifest)) {
    return { ok: false, errors: ['manifest 必须是纯对象'] };
  }
  if (typeof manifest.id !== 'string' || !PLUGIN_ID_RE.test(manifest.id)) {
    errors.push(`manifest.id 非法（需匹配 ${PLUGIN_ID_RE}）：${String(manifest.id)}`);
  } else if (expectedDirName && manifest.id !== expectedDirName) {
    errors.push(`manifest.id "${manifest.id}" 与目录名 "${expectedDirName}" 不一致`);
  }
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) {
    errors.push('manifest.version 必须是非空字符串');
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim()) {
    errors.push('manifest.name 必须是非空字符串');
  }
  if (manifest.enabledByDefault !== false) {
    errors.push('manifest.enabledByDefault 必须显式为 false（所有插件默认关闭）');
  }
  if (!Array.isArray(manifest.capabilities)) {
    errors.push('manifest.capabilities 必须是数组');
  }
  if (manifest.ports!==undefined && (!Array.isArray(manifest.ports) ||
      manifest.ports.some(k=>typeof k!=='string' || !/^[a-z][a-zA-Z0-9]{0,47}$/.test(k)) ||
      new Set(manifest.ports).size!==manifest.ports.length)) errors.push('INVALID_SERVICE_PORTS');
  if (!isPlainObject(manifest.configSchema)) {
    errors.push('manifest.configSchema 必须是对象');
  }
  if (manifest.timeouts !== undefined && (!isPlainObject(manifest.timeouts) ||
      Object.values(manifest.timeouts).some(n=>!Number.isInteger(n) || n<1 || n>3600000))) {
    errors.push('INVALID_PLUGIN_TIMEOUT');
  }
  return { ok: errors.length === 0, errors };
}

// Discovery is data-only. Entry code, including top-level imports, runs only
// after explicit enablement, config and capability checks. Native ESM plugins
// are trusted code, not sandboxed processes.
export async function discoverPlugins(pluginsDir, { log = () => {}, includeIds } = {}) {
  const discovered = [], loadErrors = [];
  if (!pluginsDir || !fs.existsSync(pluginsDir)) return { discovered, loadErrors };
  const entries = fs.readdirSync(pluginsDir, { withFileTypes: true })
    .filter(d => (!includeIds || includeIds.has(d.name)) && d.isDirectory() && !/^[._]/.test(d.name))
    .sort((a,b) => a.name.localeCompare(b.name));

  for (const {name:id} of entries) {
    try {
      if (!PLUGIN_ID_RE.test(id)) throw new Error('INVALID_PLUGIN_DIRECTORY');
      const dir = path.join(pluginsDir,id);
      const json = path.join(dir,'manifest.json');
      const file = path.join(dir,'index.mjs');
      const stat=fs.lstatSync(json,{throwIfNoEntry:false});
      if (!stat) throw Error('MANIFEST_JSON_REQUIRED');
      if (!stat.isFile() || stat.size>262144) throw Error('INVALID_MANIFEST_FILE');
      const manifest=JSON.parse(fs.readFileSync(json,'utf8'));
      const check = validateManifest(manifest,id);
      if (!check.ok) throw new Error(check.errors.join('；'));
      const load = async () => {
        if (!fs.lstatSync(file).isFile()) throw new Error('INVALID_PLUGIN_ENTRY');
        const mod = await import(pathToFileURL(file).href);
        const create = mod.createPlugin ?? mod.default;
        if (typeof create !== 'function') throw new Error('INVALID_PLUGIN_FACTORY');
        return { create, createService:mod.createService };
      };
      discovered.push({manifest, dir, load, create:async ctx => (await load()).create(ctx)});
    } catch (error) {
      const reason = error?.message ?? String(error);
      loadErrors.push({id,reason});
      log(`[plugin-host] ${id} discovery failed: ${reason}`);
    }
  }
  return {discovered,loadErrors};
}
