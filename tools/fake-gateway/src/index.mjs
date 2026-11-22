/**
 * Public entry point for the fake DSH model gateway.
 *
 * `createFakeGateway()` starts a loopback HTTP server that speaks the
 * DeepSeek Messages subset DSH 0.2.2-rc.5's `deepseek-official` adapter uses.
 * Point a test profile at it with `DEEPSEEK_BASE_URL=<url>`; dsh-imi itself
 * never needs to know the gateway exists.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGatewayServer } from './server.mjs'
import { PURPOSES, normalizeScenario } from './scenario.mjs'

/** Directory containing the shipped scenario JSON files. */
export const DEFAULT_SCENARIO_DIR = fileURLToPath(new URL('../scenarios/', import.meta.url))

/**
 * Load every `*.json` scenario in a directory and validate it once.
 * Raw documents are retained so every selection produces fresh `used` counters.
 * @param {string | URL} directory
 * @returns {Map<string, object>} scenario name -> raw JSON document
 */
export function loadScenarios(directory) {
  const dir = directory instanceof URL ? fileURLToPath(directory) : resolve(String(directory))
  const map = new Map()
  const files = readdirSync(dir)
    .filter(file => file.endsWith('.json'))
    .sort()
  for (const file of files) {
    const path = join(dir, file)
    let raw
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      throw new Error(`fake-gateway: cannot load scenario ${path}: ${String(error?.message ?? error)}`)
    }
    const normalized = normalizeScenario(raw, basename(file, '.json'))
    if (map.has(normalized.name)) throw new Error(`fake-gateway: duplicate scenario name ${JSON.stringify(normalized.name)} (${path})`)
    map.set(normalized.name, raw)
  }
  if (map.size === 0) throw new Error(`fake-gateway: no scenario files in ${dir}`)
  return map
}

function assertPort(port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('fake-gateway: port must be an integer from 0 through 65535')
  }
}

/**
 * Start a fake gateway.
 *
 * @param {object} [options]
 * @param {number} [options.port] - 0 (default) picks an ephemeral loopback port.
 * @param {string} [options.host] - defaults to 127.0.0.1.
 * @param {string | object} [options.scenario] - built-in name or inline scenario object.
 * @param {string | URL} [options.scenarioDir] - defaults to the shipped scenarios/.
 * @param {string} [options.defaultTitleReply] - reply for unplanned session-title calls.
 * @param {string} [options.defaultCompactionReply] - reply for unplanned compaction calls.
 * @param {number} [options.maxBodyBytes] - request body limit (default 16 MiB).
 * @param {(event: object) => void} [options.log] - optional diagnostics callback.
 * @returns {Promise<object>} gateway handle, see README.
 */
export async function createFakeGateway(options = {}) {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error('fake-gateway: options must be an object')
  }
  const host = options.host ?? '127.0.0.1'
  if (typeof host !== 'string' || host.length === 0) throw new Error('fake-gateway: host must be a non-empty string')
  const port = options.port ?? 0
  assertPort(port)
  const maxBodyBytes = options.maxBodyBytes ?? 16 * 1024 * 1024
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new Error('fake-gateway: maxBodyBytes must be a positive safe integer')
  }
  const defaultTitleReply = options.defaultTitleReply ?? '测试会话'
  const defaultCompactionReply = options.defaultCompactionReply ?? '测试压缩摘要。'
  if (typeof defaultTitleReply !== 'string') throw new Error('fake-gateway: defaultTitleReply must be a string')
  if (typeof defaultCompactionReply !== 'string') throw new Error('fake-gateway: defaultCompactionReply must be a string')

  const scenarioMap = loadScenarios(options.scenarioDir ?? DEFAULT_SCENARIO_DIR)
  const resolveScenario = input => {
    if (typeof input === 'string') {
      const raw = scenarioMap.get(input)
      if (raw === undefined) {
        throw new Error(`fake-gateway: unknown scenario ${JSON.stringify(input)}; available: ${[...scenarioMap.keys()].join(', ')}`)
      }
      return normalizeScenario(raw, input)
    }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new Error('fake-gateway: scenario must be a built-in name or a scenario object')
    }
    return normalizeScenario(input, 'adhoc')
  }

  const initialScenario = resolveScenario(options.scenario ?? 'text')
  const server = createGatewayServer({
    host,
    port,
    maxBodyBytes,
    log: options.log,
    initialScenario,
    resolveScenario,
    defaults: { titleReply: defaultTitleReply, compactionReply: defaultCompactionReply },
  })
  await server.listen()

  const requests = server.state.requests

  function waitFor(predicate, { timeoutMs = 5000 } = {}) {
    if (typeof predicate !== 'function') throw new Error('fake-gateway: waitFor predicate must be a function')
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('fake-gateway: waitFor timeoutMs must be a positive integer')
    const deadline = Date.now() + timeoutMs
    return new Promise((resolveWait, rejectWait) => {
      const tick = () => {
        let matched
        try {
          matched = predicate(requests)
        } catch (error) {
          rejectWait(error)
          return
        }
        if (matched) {
          resolveWait(requests)
          return
        }
        if (Date.now() >= deadline) {
          rejectWait(new Error(`fake-gateway: waitFor timed out after ${timeoutMs}ms (${requests.length} requests)`))
          return
        }
        setTimeout(tick, 10)
      }
      tick()
    })
  }

  function waitForRequests(count, { purpose, timeoutMs = 5000 } = {}) {
    if (!Number.isSafeInteger(count) || count < 1) throw new Error('fake-gateway: waitForRequests count must be a positive integer')
    if (purpose !== undefined && !PURPOSES.has(purpose)) {
      throw new Error('fake-gateway: waitForRequests purpose must be "chat", "compaction", or "session-title"')
    }
    return waitFor(
      all => all.filter(request => purpose === undefined || request.purpose === purpose).length >= count,
      { timeoutMs },
    )
  }

  return {
    url: server.url,
    port: server.port,
    host: server.host,
    get scenario() {
      return server.getScenario().name
    },
    setScenario(input) {
      return server.setScenario(input).name
    },
    reset() {
      server.reset()
    },
    release(name) {
      server.release(name)
    },
    releaseAllGates() {
      server.releaseAll()
    },
    requests,
    waitFor,
    waitForRequests,
    async close() {
      await server.close()
    },
  }
}
