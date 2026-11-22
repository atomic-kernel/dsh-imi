/**
 * Scenario validation, auxiliary-request classification, and rule matching.
 *
 * A scenario is `{name?, description?, rules: Rule[]}`. Rules are evaluated in
 * order, first eligible match wins, and `times` bounds how often one rule may
 * be used (default: unlimited). A rule without an explicit `match.purpose`
 * targets ordinary chat requests only, so session-title and compaction calls
 * cannot accidentally consume conversation rules.
 */

import { DEFAULT_USAGE, FINISH_REASONS, normalizeUsage } from './protocol.mjs'

/** Prefix of the shipped first-prompt session-title system prompt (DSH 0.2.2-rc.5). */
export const TITLE_SYSTEM_PREFIX = 'Create a concise title for an AI coding-assistant session'

/** Request purposes the fake gateway distinguishes. */
export const PURPOSES = new Set(['chat', 'compaction', 'session-title'])

const MATCH_KEYS = new Set([
  'purpose', 'model', 'sessionId', 'hasToolResult', 'toolResultCount',
  'lastUserText', 'lastUserTextIncludes', 'toolsInclude', 'purposeIndex',
])
const SCENARIO_KEYS = new Set(['name', 'description', 'rules'])
const RULE_KEYS = new Set(['match', 'times', 'respond', 'description'])
const STREAM_RESPONSE_KEYS = new Set(['kind', 'parts', 'usage', 'finish', 'explanation'])
const HTTP_ERROR_RESPONSE_KEYS = new Set(['kind', 'status', 'errorType', 'message', 'retryAfterMs'])
const CLOSE_RESPONSE_KEYS = new Set(['kind'])
const USAGE_KEYS = new Set(['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'])
const PART_KEYS = {
  text: new Set(['type', 'text', 'chunkSize', 'chunkDelayMs', 'delayMs']),
  reasoning: new Set(['type', 'text', 'signature', 'chunkSize', 'chunkDelayMs', 'delayMs']),
  toolCall: new Set(['type', 'name', 'input', 'arguments', 'id', 'chunkSize', 'chunkDelayMs', 'delayMs']),
  delay: new Set(['type', 'ms']),
  gate: new Set(['type', 'name']),
  error: new Set(['type', 'errorType', 'message']),
  close: new Set(['type']),
}

function fail(path, message) {
  throw new Error(`fake-gateway scenario: ${path} ${message}`)
}

function assertObject(value, path) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be an object')
  return value
}

function assertKnownKeys(value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${path}.${key}`, 'is not a supported field')
  }
}

function assertString(value, path, { nonEmpty = false } = {}) {
  if (typeof value !== 'string') fail(path, 'must be a string')
  if (nonEmpty && value.length === 0) fail(path, 'must not be empty')
  return value
}

function assertBoolean(value, path) {
  if (typeof value !== 'boolean') fail(path, 'must be a boolean')
  return value
}

function assertInteger(value, path, minimum) {
  if (!Number.isSafeInteger(value) || value < minimum) fail(path, `must be an integer >= ${minimum}`)
  return value
}

function assertNonNegativeNumber(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) fail(path, 'must be a non-negative finite number')
  return value
}

function headerValue(headers, name) {
  const value = headers?.[name]
  return Array.isArray(value) ? value[0] : value
}

/**
 * Classify one model request by purpose.
 * @param {Record<string, unknown>} body parsed Messages request.
 * @param {Record<string, unknown>} headers lower-cased request headers.
 * @returns {'chat'|'compaction'|'session-title'}
 */
export function classifyPurpose(body, headers) {
  if (headerValue(headers, 'x-deepseek-harness-compact') === '1') return 'compaction'
  if (typeof body?.system === 'string' && body.system.startsWith(TITLE_SYSTEM_PREFIX)) return 'session-title'
  return 'chat'
}

function toolResultCount(messages) {
  let count = 0
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue
    for (const block of message.content) {
      if (block?.type === 'tool_result') count += 1
    }
  }
  return count
}

function lastUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role !== 'user') continue
    const content = Array.isArray(message.content) ? message.content : []
    return content
      .filter(block => block?.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
  }
  return ''
}

/**
 * Derive the matchable facts of one request.
 * @param {object} input
 * @param {Record<string, unknown>} input.body
 * @param {Record<string, unknown>} input.headers
 * @param {string} input.purpose
 * @param {number} input.purposeIndex
 * @returns {object}
 */
export function buildRequestInfo({ body, headers, purpose, purposeIndex }) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const tools = Array.isArray(body?.tools) ? body.tools : []
  return {
    purpose,
    purposeIndex,
    model: typeof body?.model === 'string' ? body.model : undefined,
    sessionId: headerValue(headers, 'x-deepseek-harness-session-id'),
    hasToolResult: toolResultCount(messages) > 0,
    toolResultCount: toolResultCount(messages),
    lastUserText: lastUserText(messages),
    toolNames: tools.map(tool => tool?.name).filter(name => typeof name === 'string'),
  }
}

function normalizeMatch(raw, path) {
  const match = assertObject(raw, path)
  assertKnownKeys(match, MATCH_KEYS, path)
  const normalized = {}
  if (match.purpose !== undefined) {
    if (!PURPOSES.has(match.purpose)) fail(`${path}.purpose`, 'must be "chat", "compaction", or "session-title"')
    normalized.purpose = match.purpose
  }
  if (match.model !== undefined) normalized.model = assertString(match.model, `${path}.model`, { nonEmpty: true })
  if (match.sessionId !== undefined) normalized.sessionId = assertString(match.sessionId, `${path}.sessionId`, { nonEmpty: true })
  if (match.hasToolResult !== undefined) normalized.hasToolResult = assertBoolean(match.hasToolResult, `${path}.hasToolResult`)
  if (match.toolResultCount !== undefined) normalized.toolResultCount = assertInteger(match.toolResultCount, `${path}.toolResultCount`, 0)
  if (match.lastUserText !== undefined) normalized.lastUserText = assertString(match.lastUserText, `${path}.lastUserText`)
  if (match.lastUserTextIncludes !== undefined) normalized.lastUserTextIncludes = assertString(match.lastUserTextIncludes, `${path}.lastUserTextIncludes`)
  if (match.toolsInclude !== undefined) normalized.toolsInclude = assertString(match.toolsInclude, `${path}.toolsInclude`, { nonEmpty: true })
  if (match.purposeIndex !== undefined) normalized.purposeIndex = assertInteger(match.purposeIndex, `${path}.purposeIndex`, 0)
  // A rule without a purpose targets ordinary conversation only.
  if (normalized.purpose === undefined) normalized.purpose = 'chat'
  return normalized
}

function normalizeUsageInput(raw, path) {
  const usage = assertObject(raw, path)
  assertKnownKeys(usage, USAGE_KEYS, path)
  for (const [key, value] of Object.entries(usage)) {
    if (value !== undefined) assertInteger(value, `${path}.${key}`, 0)
  }
  return normalizeUsage(usage)
}

function normalizePart(raw, path) {
  const part = assertObject(raw, path)
  if (typeof part.type !== 'string') fail(`${path}.type`, 'must be a string')
  const allowed = PART_KEYS[part.type]
  if (allowed === undefined) fail(`${path}.type`, `must be one of ${Object.keys(PART_KEYS).join(', ')}`)
  assertKnownKeys(part, allowed, path)
  const normalized = { type: part.type }
  if (part.type === 'text' || part.type === 'reasoning') {
    normalized.text = assertString(part.text, `${path}.text`)
    if (part.signature !== undefined) normalized.signature = assertString(part.signature, `${path}.signature`, { nonEmpty: true })
  } else if (part.type === 'toolCall') {
    normalized.name = assertString(part.name, `${path}.name`, { nonEmpty: true })
    if (part.id !== undefined) normalized.id = assertString(part.id, `${path}.id`, { nonEmpty: true })
    if (part.input !== undefined && part.arguments !== undefined) {
      fail(path, 'cannot set both input and arguments')
    }
    if (part.arguments !== undefined) {
      normalized.arguments = assertString(part.arguments, `${path}.arguments`)
    } else if (part.input !== undefined) {
      const input = assertObject(part.input, `${path}.input`)
      normalized.input = structuredClone(input)
    } else {
      normalized.input = {}
    }
  } else if (part.type === 'delay') {
    if (part.ms === null) normalized.ms = null
    else normalized.ms = assertNonNegativeNumber(part.ms, `${path}.ms`)
  } else if (part.type === 'gate') {
    normalized.name = assertString(part.name, `${path}.name`, { nonEmpty: true })
  } else if (part.type === 'error') {
    if (part.errorType !== undefined) {
      normalized.errorType = assertString(part.errorType, `${path}.errorType`, { nonEmpty: true })
    }
    if (part.message !== undefined) normalized.message = assertString(part.message, `${path}.message`)
  }
  if (part.chunkSize !== undefined) normalized.chunkSize = assertInteger(part.chunkSize, `${path}.chunkSize`, 1)
  if (part.chunkDelayMs !== undefined) normalized.chunkDelayMs = assertNonNegativeNumber(part.chunkDelayMs, `${path}.chunkDelayMs`)
  if (part.delayMs !== undefined) normalized.delayMs = assertNonNegativeNumber(part.delayMs, `${path}.delayMs`)
  return normalized
}

function normalizeResponse(raw, path) {
  const response = assertObject(raw, path)
  if (typeof response.kind !== 'string') fail(`${path}.kind`, 'must be "stream", "http-error", or "close"')
  if (response.kind === 'stream') {
    assertKnownKeys(response, STREAM_RESPONSE_KEYS, path)
    const parts = response.parts === undefined ? [] : response.parts
    if (!Array.isArray(parts)) fail(`${path}.parts`, 'must be an array')
    const normalized = {
      kind: 'stream',
      parts: parts.map((part, index) => normalizePart(part, `${path}.parts[${index}]`)),
      usage: response.usage === undefined ? normalizeUsage(undefined) : normalizeUsageInput(response.usage, `${path}.usage`),
    }
    if (response.finish !== undefined) {
      if (!FINISH_REASONS.has(response.finish)) fail(`${path}.finish`, `must be one of ${[...FINISH_REASONS].join(', ')}`)
      normalized.finish = response.finish
    }
    if (response.explanation !== undefined) normalized.explanation = assertString(response.explanation, `${path}.explanation`)
    return normalized
  }
  if (response.kind === 'http-error') {
    assertKnownKeys(response, HTTP_ERROR_RESPONSE_KEYS, path)
    const status = assertInteger(response.status, `${path}.status`, 400)
    if (status > 599) fail(`${path}.status`, 'must be <= 599')
    const normalized = { kind: 'http-error', status }
    if (response.errorType !== undefined) {
      normalized.errorType = assertString(response.errorType, `${path}.errorType`, { nonEmpty: true })
    }
    if (response.message !== undefined) normalized.message = assertString(response.message, `${path}.message`)
    if (response.retryAfterMs !== undefined) normalized.retryAfterMs = assertNonNegativeNumber(response.retryAfterMs, `${path}.retryAfterMs`)
    return normalized
  }
  if (response.kind === 'close') {
    assertKnownKeys(response, CLOSE_RESPONSE_KEYS, path)
    return { kind: 'close' }
  }
  fail(`${path}.kind`, 'must be "stream", "http-error", or "close"')
}

function normalizeRule(raw, path) {
  const rule = assertObject(raw, path)
  assertKnownKeys(rule, RULE_KEYS, path)
  if (rule.description !== undefined) assertString(rule.description, `${path}.description`)
  const match = rule.match === undefined ? {} : normalizeMatch(rule.match, `${path}.match`)
  if (match.purpose === undefined) match.purpose = 'chat'
  let times = Infinity
  if (rule.times !== undefined) times = assertInteger(rule.times, `${path}.times`, 1)
  if (rule.respond === undefined) fail(`${path}.respond`, 'is required')
  return { match, times, used: 0, respond: normalizeResponse(rule.respond, `${path}.respond`) }
}

/**
 * Validate and detach one scenario object.
 * @param {unknown} raw
 * @param {string} fallbackName
 * @returns {{name: string, description: string, rules: object[]}}
 */
export function normalizeScenario(raw, fallbackName = 'adhoc') {
  const scenario = assertObject(raw, 'scenario')
  assertKnownKeys(scenario, SCENARIO_KEYS, 'scenario')
  if (scenario.name !== undefined) assertString(scenario.name, 'scenario.name', { nonEmpty: true })
  if (scenario.description !== undefined) assertString(scenario.description, 'scenario.description')
  if (!Array.isArray(scenario.rules)) fail('scenario.rules', 'must be an array')
  return {
    name: scenario.name ?? fallbackName,
    description: scenario.description ?? '',
    rules: scenario.rules.map((rule, index) => normalizeRule(rule, `scenario.rules[${index}]`)),
  }
}

/** Reset per-scenario usage counters (used by `setScenario`/`reset`). */
export function resetScenarioUsage(scenario) {
  for (const rule of scenario.rules) rule.used = 0
}

function matches(match, info) {
  if (match.purpose !== info.purpose) return false
  if (match.model !== undefined && match.model !== info.model) return false
  if (match.sessionId !== undefined && match.sessionId !== info.sessionId) return false
  if (match.hasToolResult !== undefined && match.hasToolResult !== info.hasToolResult) return false
  if (match.toolResultCount !== undefined && match.toolResultCount !== info.toolResultCount) return false
  if (match.lastUserText !== undefined && match.lastUserText !== info.lastUserText) return false
  if (match.lastUserTextIncludes !== undefined && !info.lastUserText.includes(match.lastUserTextIncludes)) return false
  if (match.toolsInclude !== undefined && !info.toolNames.includes(match.toolsInclude)) return false
  if (match.purposeIndex !== undefined && match.purposeIndex !== info.purposeIndex) return false
  return true
}

/**
 * Select the first eligible rule and consume one of its uses.
 * @param {{rules: object[]}} scenario
 * @param {object} info from {@link buildRequestInfo}.
 * @returns {{ruleIndex: number, respond: object} | null}
 */
export function selectResponse(scenario, info) {
  for (let index = 0; index < scenario.rules.length; index += 1) {
    const rule = scenario.rules[index]
    if (rule.used >= rule.times) continue
    if (!matches(rule.match, info)) continue
    rule.used += 1
    return { ruleIndex: index, respond: rule.respond }
  }
  return null
}

/**
 * Built-in response for auxiliary requests that no rule matched.
 * @param {string} text
 * @returns {object}
 */
export function auxiliaryStream(text) {
  return {
    kind: 'stream',
    parts: [{ type: 'text', text }],
    usage: { ...DEFAULT_USAGE },
  }
}

