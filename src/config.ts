// dsh-imi 插件的扁平配置校验。
//
// 只校验核心拥有的键；backend 独有键（botTokenEnv/allowedUsers/...）与未知键保留在
// raw 里原样透传给 backend。错误带键名，不打印完整 raw（可能含凭据相关值）。
// 零依赖、零 DSH import。

import {
  DEFAULT_ARGS_LINE_WIDTH,
  DEFAULT_MARKDOWN,
  DEFAULT_SEPARATOR,
  DEFAULT_TEXT_RESULTS_LINE_WIDTH,
  DEFAULT_TOOL_RESULTS_LINE_WIDTH,
  MIN_WIDTH,
} from './output/format.js'

const DEFAULT_TOOL_SETTLE_DELAY_MS = 500
const DEFAULT_OUTPUT_INTERVAL_SEC = 0
const OPTIONAL_STRINGS = ['provider', 'model', 'reasoningEffort', 'permissionPreset', 'preset'] as const

/** 核心配置（冻结；defaults 已应用）。 */
export interface CoreConfig {
  backend: string
  toolSettleDelayMs: number
  outputIntervalSec: number
  argsLineWidth: number
  toolResultsLineWidth: number
  textResultsLineWidth: number
  separator: string
  markdown: boolean
  provider?: string
  model?: string
  reasoningEffort?: string
  permissionPreset?: string
  preset?: string
}

export interface ParsedConfig {
  /** 冻结浅拷贝（含 backend 独有键，原样透传）。 */
  raw: Readonly<Record<string, unknown>>
  /** 冻结核心配置（defaults 已应用）。 */
  core: Readonly<CoreConfig>
}

function shownValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value)
  if (value === undefined) return 'undefined'
  return typeof value
}

function invalidConfig(key: string, expected: string, value: unknown): never {
  throw new Error(`dsh-imi: invalid config "${key}": expected ${expected}, got ${typeof value} ${shownValue(value)}`)
}

function finiteNumber(
  raw: Record<string, unknown>,
  key: string,
  fallback: number,
  { min, max = Infinity }: { min: number; max?: number },
): number {
  const value = raw[key]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) invalidConfig(key, 'a finite number', value)
  if (value < min || value > max) invalidConfig(key, `a number in [${min}, ${max}]`, value)
  return value
}

function positiveInteger(raw: Record<string, unknown>, key: string, fallback: number): number {
  const value = raw[key]
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < MIN_WIDTH) {
    invalidConfig(key, `an integer >= ${MIN_WIDTH}`, value)
  }
  return value
}

function singleLineString(raw: Record<string, unknown>, key: string, fallback: string): string {
  const value = raw[key]
  if (value === undefined) return fallback
  if (typeof value !== 'string') invalidConfig(key, 'a single-line string', value)
  if (/[\r\n]/u.test(value)) invalidConfig(key, 'a single-line string', value)
  return value
}

function booleanValue(raw: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = raw[key]
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') invalidConfig(key, 'a boolean', value)
  return value
}

/**
 * Validate one plugin row's config.
 *
 * @param input - the flat config object from the profile patch.
 * @returns `raw`（冻结浅拷贝，backend 键原样透传）+ `core`（冻结核心配置）。
 * @throws Error with the offending key name; never logs the whole config.
 */
export function parseConfig(input: unknown): ParsedConfig {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('dsh-imi: invalid config: expected an object')
  }
  const raw = { ...(input as Record<string, unknown>) }

  const backend = raw.backend
  if (typeof backend !== 'string' || backend === '') {
    invalidConfig('backend', 'a non-empty string', backend)
  }

  const core: CoreConfig = {
    backend,
    toolSettleDelayMs: finiteNumber(raw, 'toolSettleDelayMs', DEFAULT_TOOL_SETTLE_DELAY_MS, { min: 0 }),
    outputIntervalSec: finiteNumber(raw, 'outputIntervalSec', DEFAULT_OUTPUT_INTERVAL_SEC, { min: 0, max: 86400 }),
    argsLineWidth: positiveInteger(raw, 'argsLineWidth', DEFAULT_ARGS_LINE_WIDTH),
    toolResultsLineWidth: positiveInteger(raw, 'toolResultsLineWidth', DEFAULT_TOOL_RESULTS_LINE_WIDTH),
    textResultsLineWidth: positiveInteger(raw, 'textResultsLineWidth', DEFAULT_TEXT_RESULTS_LINE_WIDTH),
    separator: singleLineString(raw, 'separator', DEFAULT_SEPARATOR),
    markdown: booleanValue(raw, 'markdown', DEFAULT_MARKDOWN),
  }

  for (const key of OPTIONAL_STRINGS) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'string') invalidConfig(key, 'a string', value)
    if (value !== '') core[key] = value
  }

  return { raw: Object.freeze(raw), core: Object.freeze(core) }
}
