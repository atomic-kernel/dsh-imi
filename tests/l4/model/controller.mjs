// Shared request/response controller for the manual model adapter.
//
// The adapter plugin and the L4 harness both import this module, so they share
// one singleton in the test process. The controller is transport-free: it does
// not know about HTTP, SSE, or the chat layer.

import { compileResponse } from './parts.mjs'

let sequence = 0

function createRequest(options, notify) {
  const external = options?.signal
  const abortController = new AbortController()
  let settled = false
  let finished = false
  let resolveReady
  let resolveDone
  let rejectDone
  const ready = new Promise(resolve => { resolveReady = resolve })
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })

  const onExternalAbort = () => request.abort()
  if (external?.aborted === true) abortController.abort()
  else external?.addEventListener?.('abort', onExternalAbort, { once: true })

  const request = {
    id: `manual-request-${++sequence}`,
    options,
    messages: options?.messages ?? [],
    tools: options?.tools,
    purpose: options?.purpose,
    model: options?.model,
    sessionId: options?.sessionId,
    signal: abortController.signal,
    ready,
    chunks: undefined,

    respond(response) {
      if (settled) throw new Error('manual-model: request already settled')
      if (abortController.signal.aborted) throw new Error('manual-model: request aborted')
      settled = true
      request.chunks = compileResponse(response, { signal: abortController.signal })
      resolveReady({ aborted: false, response })
      return done
    },

    abort() {
      if (!abortController.signal.aborted) abortController.abort()
      if (!settled) {
        settled = true
        resolveReady({ aborted: true })
      }
      settleDone()
      return done
    },

    /** Internal to the adapter: settle the test-facing respond() promise. */
    finish(error) {
      settleDone(error)
    },
  }

  function settleDone(error) {
    if (finished) return
    finished = true
    external?.removeEventListener?.('abort', onExternalAbort)
    if (error !== undefined) rejectDone(error)
    else resolveDone()
  }

  if (external?.aborted === true) request.abort()
  notify?.(request)
  return request
}

function createModelController() {
  const entries = []
  const listeners = new Set()

  function find(entry) {
    if (entry !== null && typeof entry === 'object' && typeof entry.respond === 'function') {
      return entry
    }
    const id = typeof entry === 'string' ? entry : entry?.id
    const found = entries.find(request => request.id === id)
    if (found === undefined) throw new Error(`manual-model: unknown request ${JSON.stringify(id)}`)
    return found
  }

  function enqueue(options) {
    const request = createRequest(options, (created) => {
      entries.push(created)
      for (const listener of listeners) {
        try {
          listener(created)
        } catch {
          created.abort()
        }
      }
    })
    return request
  }

  function onRequest(handler) {
    if (typeof handler !== 'function') throw new Error('manual-model: onRequest expects a function')
    listeners.add(handler)
    return function off() {
      listeners.delete(handler)
    }
  }

  function respond(entry, response) {
    return find(entry).respond(response)
  }

  function abort(entry) {
    return find(entry).abort()
  }

  function dispose() {
    listeners.clear()
    entries.length = 0
  }

  return {
    onRequest,
    get requests() {
      return Object.freeze([...entries])
    },
    enqueue,
    respond,
    abort,
    dispose,
  }
}

/** Process-wide singleton shared by the adapter plugin and the L4 harness. */
export const modelController = createModelController()

export { createModelController }
