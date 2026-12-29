// The standalone profile has one source of plugin settings per module.
export const KNOWN_TOP_LEVEL_CONFIG_KEYS = Object.freeze(new Set([
  '$schema','_comment','plugins','pluginCommands','pluginControl','pluginFailure','background',
  'life','continuity','evolution','ownerBinding','routines','publicOutdoors','shadowModel',
  'model','routing','managedModel','onebot','publicPersona','persona',
  'adminPort','adminSettings','adminAccess','adminMaintenance','adminPlugins','toolsPort','tools','appPort','consolePort',
]));

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function validateField(value, propSchema, fieldPath, errors, warnings, pluginId) {
  if (!isPlainObject(propSchema)) return value;
  const type = propSchema.type;

  if (type === 'boolean') {
    if (typeof value !== 'boolean') {
      errors.push(`${fieldPath} 必须是 boolean，收到 ${typeof value}`);
      return undefined;
    }
  } else if (type === 'string') {
    if (typeof value !== 'string') {
      errors.push(`${fieldPath} 必须是 string，收到 ${typeof value}`);
      return undefined;
    }
    if (Number.isFinite(propSchema.minLength) && value.length < propSchema.minLength) {
      errors.push(`${fieldPath} 长度不能小于 ${propSchema.minLength}`);
      return undefined;
    }
    if (Number.isFinite(propSchema.maxLength) && value.length > propSchema.maxLength) {
      errors.push(`${fieldPath} 长度不能大于 ${propSchema.maxLength}`);
      return undefined;
    }
    if (propSchema.pattern) {
      const re = propSchema.pattern instanceof RegExp ? propSchema.pattern : new RegExp(propSchema.pattern);
      if (!re.test(value)) {
        errors.push(`${fieldPath} 不匹配格式 ${String(propSchema.pattern)}`);
        return undefined;
      }
    }
  } else if (type === 'number' || type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push(`${fieldPath} 必须是有限 ${type}，收到 ${typeof value}`);
      return undefined;
    }
    if (type === 'integer' && !Number.isInteger(value)) {
      errors.push(`${fieldPath} 必须是整数，收到 ${value}`);
      return undefined;
    }
    if (Number.isFinite(propSchema.min) && value < propSchema.min) {
      errors.push(`${fieldPath} 不能小于 ${propSchema.min}，收到 ${value}`);
      return undefined;
    }
    if (Number.isFinite(propSchema.max) && value > propSchema.max) {
      errors.push(`${fieldPath} 不能大于 ${propSchema.max}，收到 ${value}`);
      return undefined;
    }
  } else if (type === 'array') {
    if (!Array.isArray(value)) {
      errors.push(`${fieldPath} 必须是 array，收到 ${typeof value}`);
      return undefined;
    }
    if (Number.isFinite(propSchema.minItems) && value.length < propSchema.minItems) {
      errors.push(`${fieldPath} 元素数量不能少于 ${propSchema.minItems}`);
      return undefined;
    }
    if (Number.isFinite(propSchema.maxItems) && value.length > propSchema.maxItems) {
      errors.push(`${fieldPath} 元素数量不能多于 ${propSchema.maxItems}`);
      return undefined;
    }
    if (propSchema.items) {
      return value.map((item, idx) =>
        validateField(item, propSchema.items, `${fieldPath}[${idx}]`, errors, warnings, pluginId)
      );
    }
  } else if (type === 'object') {
    if (!isPlainObject(value)) {
      errors.push(`${fieldPath} 必须是 object，收到 ${Array.isArray(value) ? 'array' : typeof value}`);
      return undefined;
    }
    return validateObject(value, propSchema, fieldPath, errors, warnings, pluginId);
  }

  if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(value)) {
    errors.push(`${fieldPath} 必须是枚举值之一 [${propSchema.enum.join(', ')}]，收到 ${JSON.stringify(value)}`);
    return undefined;
  }

  return value;
}

function validateObject(rawObj, schema, basePath, errors, warnings, pluginId) {
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  const allowAdditional = schema.additionalProperties === true;
  const unknownPolicy = schema.unknownKeyPolicy === 'reject' ? 'reject' : 'warn';
  const out = {};

  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(rawObj, key) || rawObj[key] === undefined) {
      errors.push(`${basePath ? `${basePath}.` : ''}${key} 为必填项，当前缺失`);
    }
  }

  for (const [key, propSchema] of Object.entries(properties)) {
    const fieldPath = basePath ? `${basePath}.${key}` : key;
    if (!Object.prototype.hasOwnProperty.call(rawObj, key) || rawObj[key] === undefined) {
      if (Object.prototype.hasOwnProperty.call(propSchema, 'default')) {
        out[key] = typeof propSchema.default === 'function' ? propSchema.default() : structuredClone(propSchema.default);
      }
      continue;
    }
    const validated = validateField(rawObj[key], propSchema, fieldPath, errors, warnings, pluginId);
    if (validated !== undefined) out[key] = validated;
  }

  for (const key of Object.keys(rawObj)) {
    if (Object.prototype.hasOwnProperty.call(properties, key)) continue;
    const fieldPath = basePath ? `${basePath}.${key}` : key;
    if (allowAdditional) {
      out[key] = rawObj[key];
    } else if (unknownPolicy === 'reject') {
      errors.push(`未知配置键：${fieldPath}`);
    } else {
      warnings.push(`[plugin-host][WARN] 插件 "${pluginId}" 配置包含未知键：${fieldPath}（已忽略）`);
    }
  }

  return out;
}

/**
 * 按 manifest.configSchema 强校验单个插件的配置。
 */
export function validatePluginConfig(pluginId, configSchema, rawConfig) {
  const errors = [];
  const warnings = [];

  if (rawConfig === undefined || rawConfig === null) {
    return { ok: true, config: { enabled: false }, errors, warnings };
  }
  if (!isPlainObject(rawConfig)) {
    errors.push(`插件 "${pluginId}" 配置必须是 JSON 对象`);
    return { ok: false, config: null, errors, warnings };
  }

  // Disabled entries do not need secrets or required activation settings.
  if (rawConfig.enabled===false || !Object.hasOwn(rawConfig,'enabled')) {
    return {ok:true,config:{enabled:false},errors,warnings};
  }

  // enabled 强制严格布尔（即使 schema 漏写 enabled，也保证严格类型校验）
  const effectiveSchema = {
    type: 'object',
    additionalProperties: false,
    ...(isPlainObject(configSchema) ? configSchema : {}),
    properties: {
      enabled: { type: 'boolean', default: false },
      ...(isPlainObject(configSchema?.properties) ? configSchema.properties : {}),
    },
  };

  if (Object.prototype.hasOwnProperty.call(rawConfig, 'enabled') && typeof rawConfig.enabled !== 'boolean') {
    errors.push(`enabled 必须是 boolean，收到 ${typeof rawConfig.enabled}`);
  }

  const normalized = validateObject(rawConfig, effectiveSchema, '', errors, warnings, pluginId);
  if (errors.length > 0) {
    return { ok: false, config: null, errors, warnings };
  }
  normalized.enabled = Object.hasOwn(rawConfig,'enabled') && rawConfig.enabled === true;
  return { ok: true, config: normalized, errors, warnings };
}

/**
 * 检查 config.json 的顶层未知键与 plugins 下的未知插件段，打印明确 WARN，不再静默丢弃。
 */
export function inspectTopLevelConfig(rawFile, {
  knownKeys = KNOWN_TOP_LEVEL_CONFIG_KEYS,
  pluginManifests = null,
  log = () => {},
} = {}) {
  const unknownTopLevelKeys = [];
  const unknownPluginIds = [];
  if (!isPlainObject(rawFile)) {
    return { unknownTopLevelKeys, unknownPluginIds };
  }

  const allKnown = new Set(knownKeys);
  const manifestIds = new Set();
  if (Array.isArray(pluginManifests)) {
    for (const m of pluginManifests) {
      if (m?.id) manifestIds.add(m.id);
    }
  }

  for (const key of Object.keys(rawFile)) {
    if (!allKnown.has(key)) {
      unknownTopLevelKeys.push(key);
      log(`[config][WARN] config.json 存在未知顶层配置段/键 "${key}"（未生效，请检查拼写或移除）`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(rawFile, 'plugins')) {
    if (!isPlainObject(rawFile.plugins)) {
      log('[config][WARN] config.json 的 "plugins" 段必须是 JSON 对象（已忽略）');
    } else if (Array.isArray(pluginManifests)) {
      for (const pluginId of Object.keys(rawFile.plugins)) {
        if (!manifestIds.has(pluginId)) {
          unknownPluginIds.push(pluginId);
          log(`[plugin-host][WARN] config.json 的 plugins.${pluginId} 对应未知或未安装的插件（已忽略）`);
        }
      }
    }
  }

  return { unknownTopLevelKeys, unknownPluginIds };
}

export function resolvePluginRawConfig(cfg,{id}) {
  return isPlainObject(cfg?.plugins) && Object.hasOwn(cfg.plugins,id) ? cfg.plugins[id] : undefined;
}
