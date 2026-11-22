/**
 * Loopback HTTP server implementing the DeepSeek Messages subset used by DSH.
 *
 * It owns request parsing, scenario selection state, response execution, the
 * in-memory request log, and the optional loopback control endpoints. Scenario
 * validation and frame construction live in sibling modules.
 */

import { createServer } from 'node:http'
import { auxiliaryStream, buildRequestInfo, classifyPurpose, resetScenarioUsage, selectResponse } from './scenario.mjs'
import { buildStreamPlan, sse } from './protocol.mjs'

const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024

function noop() {}

function emitLog(log, event) {
  if (typeof log !== 'function') return
  try {
    log(event)
  } catch {
    // Diagnostics must never change request handling.
  }
}

function sleep(ms, signal) {
  return new Promise(resolve => {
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

function holdUntilAbort(signal) {
  return new Promise(resolve => {
    if (signal.aborted) {
      resolve(false)
      return
    }
    const onAbort = () => resolve(false)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function defaultErrorType(status) {
  if (status === 401 || status === 403) return 'authentication_error'
  if (status === 402) return 'api_error'
  if (status === 429) return 'rate_limit_error'
  if (status === 400 || status === 413) return 'invalid_request_error'
  return 'api_error'
}

function writeJson(res, status, payload, headers = {}) {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  })
  res.end(body)
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    let failed = false
    const chunks = []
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

function parseJsonBody(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  return parsed
}

function sanitizedHeaders(headers) {
  const copy = { ...headers }
  delete copy['x-api-key']
  return copy
}

/**
 * Create (but do not listen) the gateway HTTP server.
 *
 * @param {object} options
 * @param {string} [options.host]
 * @param {number} [options.port]
 * @param {number} [options.maxBodyBytes]
 * @param {(event: object) => void} [options.log]
 * @param {object} options.initialScenario normalized scenario
 * @param {(input: string | object) => object} options.resolveScenario
 * @param {{titleReply: string, compactionReply: string}} options.defaults
 */
export function createGatewayServer(options) {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 0
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const log = options.log
  const defaults = options.defaults
  let scenario = options.initialScenario
  let server
  let actualPort = port
  let url
  let closed = false
  let closing
  const state = {
    requests: [],
    purposeCounts: new Map(),
    active: new Set(),
    gates: new Map(),
  }

  function getScenario() {
    return scenario
  }

  function clearGates() {
    for (const gate of state.gates.values()) {
      gate.released = true
      for (const waiter of [...gate.waiters]) waiter(true)
      gate.waiters.clear()
    }
    state.gates.clear()
  }

  function release(name) {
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

  function releaseAll() {
    clearGates()
  }

  function waitGate(name, signal) {
    let gate = state.gates.get(name)
    if (gate === undefined) {
      gate = { released: false, waiters: new Set() }
      state.gates.set(name, gate)
    }
    if (gate.released) return Promise.resolve(true)
    return new Promise(resolve => {
      const finish = value => {
        gate.waiters.delete(finish)
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      }
      const onAbort = () => finish(false)
      gate.waiters.add(finish)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  function abortActive(outcome, code) {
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

  function reset() {
    abortActive('aborted', 'RESET')
    clearGates()
    state.requests.length = 0
    state.purposeCounts.clear()
    resetScenarioUsage(scenario)
  }

  function setScenario(input) {
    const next = options.resolveScenario(input)
    scenario = next
    state.purposeCounts.clear()
    clearGates()
    return next
  }

  function notFound(res) {
    writeJson(res, 404, { error: { type: 'not_found_error', message: 'fake-gateway: unknown path' } })
  }

  async function handleControl(req, res, pathname) {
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
      let payload
      try {
        payload = parseJsonBody(await readBody(req, maxBodyBytes))
      } catch (error) {
        writeJson(res, error.status ?? 400, { ok: false, error: String(error.message) })
        return
      }
      if (payload === undefined) {
        writeJson(res, 400, { ok: false, error: 'fake-gateway: control body must be a JSON object' })
        return
      }
      let input = payload
      if (typeof payload.name === 'string' && payload.rules === undefined && payload.scenario === undefined) input = payload.name
      else if (payload.scenario !== undefined) input = payload.scenario
      try {
        setScenario(input)
        writeJson(res, 200, { ok: true, scenario: scenario.name })
      } catch (error) {
        writeJson(res, 400, { ok: false, error: String(error.message) })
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
      let payload
      try {
        payload = parseJsonBody(await readBody(req, maxBodyBytes))
      } catch (error) {
        writeJson(res, error.status ?? 400, { ok: false, error: String(error.message) })
        return
      }
      if (payload === undefined) {
        writeJson(res, 400, { ok: false, error: 'fake-gateway: control body must be a JSON object' })
        return
      }
      try {
        if (payload.all === true) releaseAll()
        else release(payload.name)
        writeJson(res, 200, { ok: true })
      } catch (error) {
        writeJson(res, 400, { ok: false, error: String(error.message) })
      }
      return
    }
    notFound(res)
  }

  async function respondHttpError(res, record, respond) {
    record.outcome = 'http-error'
    record.status = respond.status
    record.elapsedMs = Date.now() - record.at
    const headers = {}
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

  async function respondStream(req, res, record, respond, requestIndex) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
    const controller = new AbortController()
    const entry = { controller, res, record }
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
        record.error = { code: controller.signal.aborted ? 'ABORTED' : 'WRITE_FAILED', message: String(error?.message ?? error) }
        record.elapsedMs = Date.now() - record.at
        res.destroy()
      }
    } finally {
      state.active.delete(entry)
    }
  }

  async function handleMessages(req, res) {
    let raw
    try {
      raw = await readBody(req, maxBodyBytes)
    } catch (error) {
      writeJson(res, error.status ?? 400, { error: { type: 'invalid_request_error', message: String(error.message) } })
      return
    }
    const body = parseJsonBody(raw)
    if (body === undefined) {
      writeJson(res, 400, { error: { type: 'invalid_request_error', message: 'fake-gateway: request body must be a JSON object' } })
      return
    }
    const purpose = classifyPurpose(body, req.headers)
    const purposeIndex = state.purposeCounts.get(purpose) ?? 0
    state.purposeCounts.set(purpose, purposeIndex + 1)
    const info = buildRequestInfo({ body, headers: req.headers, purpose, purposeIndex })
    const requestIndex = state.requests.length
    const record = {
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
    let respond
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

  async function handle(req, res) {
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

  async function listen() {
    server = createServer((req, res) => {
      handle(req, res).catch(error => {
        try {
          writeJson(res, 500, { error: { type: 'api_error', message: `fake-gateway: ${String(error?.message ?? error)}` } })
        } catch {
          // The connection may already be gone.
        }
      })
    })
    await new Promise((resolve, reject) => {
      const onError = error => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })
    actualPort = server.address().port
    url = `http://${host}:${actualPort}`
    return { url, port: actualPort }
  }

  function close() {
    if (closing !== undefined) return closing
    closed = true
    abortActive('closed', 'CLOSED')
    clearGates()
    closing = new Promise(resolve => {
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

