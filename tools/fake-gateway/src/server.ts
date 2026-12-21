/**
 * Loopback HTTP server implementing the DeepSeek Messages subset used by DSH.
 *
 * It owns request parsing, scenario selection state, response execution, the
 * in-memory request log, and the optional loopback control endpoints. Scenario
 * validation and frame construction live in sibling modules.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  auxiliaryStream,
  buildRequestInfo,
  classifyPurpose,
  resetScenarioUsage,
  selectResponse,
  type MessagesBody,
  type Purpose,
  type RawScenario,
  type RequestHeaders,
  type Scenario,
  type ScenarioResponse,
  type StreamResponse,
  type HttpErrorResponse,
} from './scenario.js'
import { buildStreamPlan, sse } from './protocol.js'

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024

/** How a `/v1/messages` request ended. */
export type RequestOutcome = 'running' | 'completed' | 'http-error' | 'stream-error' | 'aborted' | 'closed'

/** What the gateway recorded about one `/v1/messages` request (`gateway.requests`, `/__requests`). */
export interface RequestRecord {
  index: number
  at: number
  method: string | undefined
  path: string
  purpose: Purpose
  purposeIndex: number
  model: string | undefined
  sessionId: string | string[] | undefined
  compact: boolean
  apiKeyPresent: boolean
  /** Request headers minus `x-api-key`. */
  headers: RequestHeaders
  body: MessagesBody
  matchedRule: number | null
  /** Which built-in reply answered an unmatched auxiliary request. */
  defaultReply: 'title' | 'compaction' | null
  outcome: RequestOutcome
  status?: number
  /** Failure facts for the non-happy outcomes. */
  error?: { code?: string; type?: string; message?: string }
  elapsedMs?: number
}

/** Diagnostics passed to the optional `log` callback. */
export type LogEvent =
  | { type: 'request-start'; index: number; purpose: Purpose }
  | { type: 'request-end'; index: number; outcome: RequestOutcome }

/** A thrown error that carries the HTTP status to answer with (`readBody`). */
type StatusError = Error & { status?: number }

/** A thrown value as read for its message. */
type Thrown = { message?: unknown } | undefined

interface ActiveEntry {
  controller: AbortController
  res: ServerResponse
  record: RequestRecord
}

type GateWaiter = (released: boolean) => void

interface Gate {
  released: boolean
  waiters: Set<GateWaiter>
}

export interface GatewayState {
  requests: RequestRecord[]
  purposeCounts: Map<Purpose, number>
  active: Set<ActiveEntry>
  gates: Map<string, Gate>
}

export interface GatewayServerOptions {
  host?: string
  port?: number
  maxBodyBytes?: number
  log?: (event: LogEvent) => void
  initialScenario: Scenario
  resolveScenario: (input: string | RawScenario) => Scenario
  defaults: { titleReply: string; compactionReply: string }
}

export interface GatewayServer {
  readonly state: GatewayState
  /** `http://<host>:<port>` once listening; undefined before. */
  readonly url: string | undefined
  readonly port: number
  readonly host: string
  getScenario(): Scenario
  setScenario(input: string | RawScenario): Scenario
  reset(): void
  release(name: string): void
  releaseAll(): void
  close(): Promise<void>
  listen(): Promise<{ url: string; port: number }>
}

function noop() {}

function emitLog(log: ((event: LogEvent) => void) | undefined, event: LogEvent): void {
  if (typeof log !== 'function') return
  try {
    log(event)
  } catch {
    // Diagnostics must never change request handling.
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    if (signal.aborted) {
      resolve(false)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function holdUntilAbort(signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    if (signal.aborted) {
      resolve(false)
      return
    }
    const onAbort = () => resolve(false)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function defaultErrorType(status: number): string {
  if (status === 401 || status === 403) return 'authentication_error'
  if (status === 402) return 'api_error'
  if (status === 429) return 'rate_limit_error'
  if (status === 400 || status === 413) return 'invalid_request_error'
  return 'api_error'
}

function writeJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  })
  res.end(body)
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let size = 0
    let failed = false
    const chunks: Uint8Array[] = [] // Buffer.concat takes readonly Uint8Array[]
    req.on('data', chunk => {
      if (failed) return
      size += chunk.length
      if (size > limit) {
        failed = true
        reject(Object.assign(new Error(`fail: request body exceeds ${limit} bytes`), { status: 413 }))
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', error => {
      if (!failed) reject(error)
    })
  })
}

function parseJsonBody(text: string): Record<string, unknown> | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  return parsed as Record<string, unknown>
}

function sanitizedHeaders(headers: RequestHeaders): RequestHeaders {
  const copy = { ...headers }
  delete copy['x-api-key']
  return copy
}

/**
 * Create (but do not listen) the gateway HTTP server.
 *
 * `initialScenario` is a normalized scenario; `resolveScenario` validates a
 * later `setScenario` input; `defaults` are the replies for unmatched
 * session-title and compaction requests.
 */
export function createGatewayServer(options: GatewayServerOptions): GatewayServer {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const log = options.log
  const defaults = options.defaults
  let scenario = options.initialScenario
  let server: Server | undefined
  let actualPort = port
  let url: string | undefined
  let closed = false
  let closing: Promise<void> | undefined
  const state: GatewayState = {
    requests: [],
    purposeCounts: new Map(),
    active: new Set(),
    gates: new Map(),
  }

  function getScenario(): Scenario {
    return scenario
  }

  function clearGates(): void {
    for (const gate of state.gates.values()) {
      gate.released = true
      for (const waiter of [...gate.waiters]) waiter(true)
      gate.waiters.clear()
    }
    state.gates.clear()
  }

  function release(name: string): void {
    if (typeof name !== 'string' || name.length === 0) throw new Error('fake-gateway: release name must be a non-empty string')
    const existing = state.gates.get(name)
    if (existing === undefined) {
      state.gates.set(name, { released: true, waiters: new Set() })
      return
    }
    existing.released = true
    for (const waiter of [...existing.waiters]) waiter(true)
    existing.waiters.clear()
  }

  function releaseAll(): void {
    clearGates()
  }

  function waitGate(name: string, signal: AbortSignal): Promise<boolean> {
    let gate = state.gates.get(name)
    if (gate === undefined) {
      gate = { released: false, waiters: new Set() }
      state.gates.set(name, gate)
    }
    if (gate.released) return Promise.resolve(true)
    return new Promise<boolean>(resolve => {
      // `gate` is settled (defined) before this closure can run.
      const finish: GateWaiter = value => {
        gate!.waiters.delete(finish)
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onAbort = () => finish(false)
      gate!.waiters.add(finish)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  function abortActive(outcome: RequestOutcome, code: string): void {
    for (const entry of state.active) {
      if (entry.record.outcome === 'running') {
        entry.record.outcome = outcome
        entry.record.error = { code }
        entry.record.elapsedMs = Date.now() - entry.record.at
      }
      entry.controller.abort()
      entry.res.destroy()
    }
    state.active.clear()
  }

  function reset(): void {
    abortActive('aborted', 'RESET')
    clearGates()
    state.requests.length = 0
    state.purposeCounts.clear()
    resetScenarioUsage(scenario)
  }

  function setScenario(input: string | RawScenario): Scenario {
    const next = options.resolveScenario(input)
    scenario = next
    state.purposeCounts.clear()
    clearGates()
    return next
  }

  function notFound(res: ServerResponse): void {
    writeJson(res, 404, { error: { type: 'not_found_error', message: 'fake-gateway: unknown path' } })
  }

  async function handleControl(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    if (pathname === '/__health') {
      if (req.method !== 'GET') return notFound(res)
      writeJson(res, 200, { ok: true, scenario: scenario.name, requests: state.requests.length })
      return
    }
    if (pathname === '/__requests') {
      if (req.method !== 'GET') return notFound(res)
      writeJson(res, 200, state.requests)
      return
    }
    if (pathname === '/__scenario') {
      if (req.method !== 'POST') return notFound(res)
      let payload: Record<string, unknown> | undefined
      try {
        payload = parseJsonBody(await readBody(req, maxBodyBytes))
      } catch (error) {
        const failure = error as StatusError
        writeJson(res, failure.status ?? 400, { ok: false, error: String(failure.message) })
        return
      }
      if (payload === undefined) {
        writeJson(res, 400, { ok: false, error: 'fake-gateway: control body must be a JSON object' })
        return
      }
      let input: unknown = payload
      if (typeof payload.name === 'string' && payload.rules === undefined && payload.scenario === undefined) input = payload.name
      else if (payload.scenario !== undefined) input = payload.scenario
      try {
        // Control payloads are unvalidated JSON; resolveScenario validates them.
        setScenario(input as string | RawScenario)
        writeJson(res, 200, { ok: true, scenario: scenario.name })
      } catch (error) {
        const failure = error as StatusError
        writeJson(res, 400, { ok: false, error: String(failure.message) })
      }
      return
    }
    if (pathname === '/__reset') {
      if (req.method !== 'POST') return notFound(res)
      reset()
      writeJson(res, 200, { ok: true })
      return
    }
    if (pathname === '/__release') {
      if (req.method !== 'POST') return notFound(res)
      let payload: Record<string, unknown> | undefined
      try {
        payload = parseJsonBody(await readBody(req, maxBodyBytes))
      } catch (error) {
        const failure = error as StatusError
        writeJson(res, failure.status ?? 400, { ok: false, error: String(failure.message) })
        return
      }
      if (payload === undefined) {
        writeJson(res, 400, { ok: false, error: 'fake-gateway: control body must be a JSON object' })
        return
      }
      try {
        if (payload.all === true) releaseAll()
        else release(payload.name as string) // release() validates the name
        writeJson(res, 200, { ok: true })
      } catch (error) {
        const failure = error as StatusError
        writeJson(res, 400, { ok: false, error: String(failure.message) })
      }
      return
    }
    notFound(res)
  }

  async function respondHttpError(res: ServerResponse, record: RequestRecord, respond: HttpErrorResponse): Promise<void> {
    record.outcome = 'http-error'
    record.status = respond.status
    record.elapsedMs = Date.now() - record.at
    const headers: Record<string, string> = {}
    if (respond.retryAfterMs !== undefined && respond.retryAfterMs > 0) {
      headers['retry-after'] = String(respond.retryAfterMs / 1000)
    }
    writeJson(res, respond.status, {
      error: {
        type: respond.errorType ?? defaultErrorType(respond.status),
        message: respond.message ?? `fake-gateway HTTP ${respond.status}`,
      },
    }, headers)
  }

  async function respondStream(req: IncomingMessage, res: ServerResponse, record: RequestRecord, respond: StreamResponse, requestIndex: number): Promise<void> {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
    const controller = new AbortController()
    const entry: ActiveEntry = { controller, res, record }
    state.active.add(entry)
    let settled = false
    res.on('close', () => {
      if (settled) return
      controller.abort()
      if (record.outcome === 'running') {
        record.outcome = 'aborted'
        record.error = { code: 'ABORTED' }
        record.elapsedMs = Date.now() - record.at
      }
    })
    const plan = buildStreamPlan({
      requestIndex,
      model: record.model,
      parts: respond.parts,
      usage: respond.usage,
      finish: respond.finish,
      explanation: respond.explanation,
    })
    try {
      for (const item of plan) {
        if (controller.signal.aborted) return
        if (item.kind === 'frame') {
          res.write(sse(item.event))
        } else if (item.kind === 'delay') {
          if (!(await sleep(item.ms, controller.signal))) return
        } else if (item.kind === 'hold') {
          await holdUntilAbort(controller.signal)
          return
        } else if (item.kind === 'gate') {
          if (!(await waitGate(item.name, controller.signal))) return
        } else if (item.kind === 'error') {
          res.write(sse(item.event))
          settled = true
          record.outcome = 'stream-error'
          record.error = item.event.error
          record.elapsedMs = Date.now() - record.at
          res.end()
          return
        } else if (item.kind === 'close') {
          settled = true
          record.outcome = 'closed'
          record.error = { code: 'CLOSED' }
          record.elapsedMs = Date.now() - record.at
          res.destroy()
          return
        }
      }
      settled = true
      record.outcome = 'completed'
      record.elapsedMs = Date.now() - record.at
      res.end()
    } catch (error) {
      if (!settled) {
        record.outcome = controller.signal.aborted ? 'aborted' : 'stream-error'
        record.error = { code: controller.signal.aborted ? 'ABORTED' : 'WRITE_FAILED', message: String((error as Thrown)?.message ?? error) }
        record.elapsedMs = Date.now() - record.at
        res.destroy()
      }
    } finally {
      state.active.delete(entry)
    }
  }

  async function handleMessages(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw: string
    try {
      raw = await readBody(req, maxBodyBytes)
    } catch (error) {
      const failure = error as StatusError
      writeJson(res, failure.status ?? 400, { error: { type: 'invalid_request_error', message: String(failure.message) } })
      return
    }
    // A JSON object; the scenario layer reads the Messages fields structurally.
    const body = parseJsonBody(raw) as MessagesBody | undefined
    if (body === undefined) {
      writeJson(res, 400, { error: { type: 'invalid_request_error', message: 'fake-gateway: request body must be a JSON object' } })
      return
    }
    const purpose = classifyPurpose(body, req.headers)
    const purposeIndex = state.purposeCounts.get(purpose) ?? 0
    state.purposeCounts.set(purpose, purposeIndex + 1)
    const info = buildRequestInfo({ body, headers: req.headers, purpose, purposeIndex })
    const requestIndex = state.requests.length
    const record: RequestRecord = {
      index: requestIndex,
      at: Date.now(),
      method: req.method,
      path: '/v1/messages',
      purpose,
      purposeIndex,
      model: info.model,
      sessionId: info.sessionId,
      compact: purpose === 'compaction',
      apiKeyPresent: Boolean(req.headers['x-api-key']),
      headers: sanitizedHeaders(req.headers),
      body,
      matchedRule: null,
      defaultReply: null,
      outcome: 'running',
    }
    state.requests.push(record)
    emitLog(log, { type: 'request-start', index: requestIndex, purpose })

    const selected = selectResponse(scenario, info)
    let respond: ScenarioResponse
    if (selected !== null) {
      record.matchedRule = selected.ruleIndex
      respond = selected.respond
    } else if (purpose === 'session-title') {
      record.defaultReply = 'title'
      respond = auxiliaryStream(defaults.titleReply)
    } else if (purpose === 'compaction') {
      record.defaultReply = 'compaction'
      respond = auxiliaryStream(defaults.compactionReply)
    } else {
      record.outcome = 'http-error'
      record.status = 400
      record.error = { type: 'invalid_request_error', message: 'fake-gateway: no scenario rule matched' }
      record.elapsedMs = Date.now() - record.at
      writeJson(res, 400, {
        error: {
          type: 'invalid_request_error',
          message: `fake-gateway: no scenario rule matched (scenario="${scenario.name}", purpose="chat", purposeIndex=${purposeIndex})`,
        },
      })
      emitLog(log, { type: 'request-end', index: requestIndex, outcome: record.outcome })
      return
    }

    if (respond.kind === 'close') {
      record.outcome = 'closed'
      record.error = { code: 'CLOSED' }
      record.elapsedMs = Date.now() - record.at
      res.destroy()
    } else if (respond.kind === 'http-error') {
      await respondHttpError(res, record, respond)
    } else {
      await respondStream(req, res, record, respond, requestIndex)
    }
    emitLog(log, { type: 'request-end', index: requestIndex, outcome: record.outcome })
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (closed) {
      writeJson(res, 503, { error: { type: 'api_error', message: 'fake-gateway: closed' } })
      return
    }
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (pathname.startsWith('/__')) {
      await handleControl(req, res, pathname)
      return
    }
    if (pathname !== '/v1/messages') {
      notFound(res)
      return
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: { type: 'invalid_request_error', message: 'fake-gateway: POST required' } })
      return
    }
    await handleMessages(req, res)
  }

  async function listen(): Promise<{ url: string; port: number }> {
    server = createServer((req, res) => {
      handle(req, res).catch(error => {
        try {
          writeJson(res, 500, { error: { type: 'api_error', message: `fake-gateway: ${String((error as Thrown)?.message ?? error)}` } })
        } catch {
          // The connection may already be gone.
        }
      })
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server!.off('listening', onListening) // assigned just above
        reject(error)
      }
      const onListening = () => {
        server!.off('error', onError)
        resolve()
      }
      server!.once('error', onError)
      server!.once('listening', onListening)
      server!.listen(port, host)
    })
    const address = server.address() as AddressInfo // listening just resolved
    actualPort = address.port
    url = `http://${host}:${actualPort}`
    return { url, port: actualPort }
  }

  function close(): Promise<void> {
    if (closing !== undefined) return closing
    closed = true
    abortActive('closed', 'CLOSED')
    clearGates()
    closing = new Promise<void>(resolve => {
      if (server === undefined || !server.listening) {
        resolve()
        return
      }
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
    return closing
  }

  return {
    state,
    get url() { return url },
    get port() { return actualPort },
    get host() { return host },
    getScenario,
    setScenario,
    reset,
    release,
    releaseAll,
    close,
    listen,
  }
}
