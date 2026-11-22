// dsh-imi 插件的扁平配置校验。
//
// 只校验核心拥有的键；backend 独有键（server/allowedUsers/...）与未知键保留在
// raw 里原样透传给 backend。错误带键名，不打印完整 raw（可能含凭据相关值）。
// 零依赖、零 DSH import。

const DEFAULT_TOOL_SETTLE_DELAY_MS = 500
const DEFAULT_TOOL_ARG_MAX_CHARS = 100
const DEFAULT_OUTPUT_INTERVAL_SEC = 0
const OPTIONAL_STRINGS = ['provider', 'model', 'reasoningEffort', 'permissionPreset', 'preset']

function shownValue(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value)
  if (value === undefined) return 'undefined'
  return typeof value
}

function invalidConfig(key, expected, value) {
  throw new Error(`dsh-imi: invalid config "${key}": expected ${expected}, got ${typeof value} ${shownValue(value)}`)
}

function finiteNumber(raw, key, fallback, { min, max = Infinity }) {
  const value = raw[key]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) invalidConfig(key, 'a finite number', value)
  if (value < min || value > max) invalidConfig(key, `a number in [${min}, ${max}]`, value)
  return value
}

/**
 * Validate one plugin row's config.
 *
 * @param {unknown} input - the flat config object from the profile patch.
 * @returns {{ raw: Readonly<object>, core: Readonly<object> }}
 *   `raw` is a frozen shallow copy of the input (backend-specific keys included);
 *   `core` is the frozen core config with defaults applied.
 * @throws {Error} with the offending key name; never logs the whole config.
 */
export function parseConfig(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('dsh-imi: invalid config: expected an object')
  }
  const raw = { ...input }

  const backend = raw.backend
  if (typeof backend !== 'string' || backend === '') {
    invalidConfig('backend', 'a non-empty string', backend)
  }

  const core = {
    backend,
    toolSettleDelayMs: finiteNumber(raw, 'toolSettleDelayMs', DEFAULT_TOOL_SETTLE_DELAY_MS, { min: 0 }),
    toolArgMaxChars: finiteNumber(raw, 'toolArgMaxChars', DEFAULT_TOOL_ARG_MAX_CHARS, { min: 1 }),
    outputIntervalSec: finiteNumber(raw, 'outputIntervalSec', DEFAULT_OUTPUT_INTERVAL_SEC, { min: 0, max: 86400 }),
  }

  for (const key of OPTIONAL_STRINGS) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'string') invalidConfig(key, 'a string', value)
    if (value !== '') core[key] = value
  }

  return { raw: Object.freeze(raw), core: Object.freeze(core) }
}
