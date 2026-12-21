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
import { createGatewayServer, type LogEvent, type RequestRecord } from './server.js'
import { PURPOSES, normalizeScenario, type Purpose, type RawScenario, type Scenario } from './scenario.js'

/** Directory containing the shipped scenario JSON files. */
export const DEFAULT_SCENARIO_DIR = fileURLToPath(new URL('../scenarios/', import.meta.url))

/** One scenario JSON document as parsed, before validation. */
export type RawScenarioDocument = Record<string, unknown>

/**
 * Load every `*.json` scenario in a directory and validate it once.
 * Raw documents are retained so every selection produces fresh `used` counters.
 */
export function loadScenarios(directory: string | URL): Map<string, RawScenarioDocument> {
  const dir = directory instanceof URL ? fileURLToPath(directory) : resolve(String(directory))
  const map = new Map<string, RawScenarioDocument>()
  const files = readdirSync(dir)
    .filter(file => file.endsWith('.json'))
    .sort()
  for (const file of files) {
    const path = join(dir, file)
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      const failure = error as { message?: unknown }
      throw new Error(`fake-gateway: cannot load scenario ${path}: ${String(failure?.message ?? error)}`)
    }
    const normalized = normalizeScenario(raw, basename(file, '.json'))
    if (map.has(normalized.name)) throw new Error(`fake-gateway: duplicate scenario name ${JSON.stringify(normalized.name)} (${path})`)
    // normalizeScenario just asserted the document is an object.
    map.set(normalized.name, raw as RawScenarioDocument)
  }
  if (map.size === 0) throw new Error(`fake-gateway: no scenario files in ${dir}`)
  return map
}

function assertPort(port: number): void {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('fake-gateway: port must be an integer from 0 through 65535')
  }
}

export interface FakeGatewayOptions {
  /** 0 (default) picks an ephemeral loopback port. */
  port?: number
  /** Bind address; defaults to 127.0.0.1. */
  host?: string
  /** Built-in scenario name or inline scenario object. */
  scenario?: string | RawScenario
  /** Defaults to the shipped scenarios/. */
  scenarioDir?: string | URL
  /** Reply for unplanned session-title calls. */
  defaultTitleReply?: string
  /** Reply for unplanned compaction calls. */
  defaultCompactionReply?: string
  /** Request body limit (default 16 MiB). */
  maxBodyBytes?: number
  /** Optional diagnostics callback. */
  log?: (event: LogEvent) => void
}

export interface WaitOptions {
  timeoutMs?: number
}

export interface WaitForRequestsOptions extends WaitOptions {
  /** Only count requests of this purpose. */
  purpose?: Purpose
}

/** A running fake gateway; see README for the scenario DSL. */
export interface FakeGateway {
  /** `http://<host>:<port>` of the listening server. */
  readonly url: string
  readonly port: number
  readonly host: string
  /** Name of the current scenario. */
  readonly scenario: string
  /** Swap the scenario; returns the new scenario's name. */
  setScenario(input: string | RawScenario): string
  /** Abort active requests, clear gates, the request log, and rule usage. */
  reset(): void
  /** Open the named gate (later gates with that name stay open). */
  release(name: string): void
  releaseAllGates(): void
  /** Every `/v1/messages` request so far, in arrival order. */
  readonly requests: RequestRecord[]
  /** Poll `predicate(requests)` until it returns truthy; resolves with the requests. */
  waitFor(predicate: (requests: RequestRecord[]) => unknown, options?: WaitOptions): Promise<RequestRecord[]>
  /** Wait until at least `count` requests (optionally of one purpose) arrived. */
  waitForRequests(count: number, options?: WaitForRequestsOptions): Promise<RequestRecord[]>
  close(): Promise<void>
}

/**
 * Start a fake gateway.
 */
export async function createFakeGateway(options: FakeGatewayOptions = {}): Promise<FakeGateway> {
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
  const resolveScenario = (input: string | RawScenario): Scenario => {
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

  function waitFor(predicate: (requests: RequestRecord[]) => unknown, { timeoutMs = 5000 }: WaitOptions = {}): Promise<RequestRecord[]> {
    if (typeof predicate !== 'function') throw new Error('fake-gateway: waitFor predicate must be a function')
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('fake-gateway: waitFor timeoutMs must be a positive integer')
    const deadline = Date.now() + timeoutMs
    return new Promise<RequestRecord[]>((resolveWait, rejectWait) => {
      const tick = () => {
        let matched: unknown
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

  function waitForRequests(count: number, { purpose, timeoutMs = 5000 }: WaitForRequestsOptions = {}): Promise<RequestRecord[]> {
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
    url: server.url!, // listen() resolved above, so the URL is set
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
