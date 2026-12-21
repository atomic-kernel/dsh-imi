// Shared request/response controller for the manual model adapter.
//
// The adapter plugin and the L4 harness both import this module, so they share
// one singleton in the test process. The controller is transport-free: it does
// not know about HTTP, SSE, or the chat layer.

import { compileResponse, type ModelResponse, type StreamChunk } from './parts.js'

// — Request shapes as the harness reads them. DSH hands the adapter its full
// `GenerateOptions`; only the fields below are inspected, so they are declared
// structurally (the L4 layer never imports DSH types). —

/**
 * A request content block. `type`/`text` are the fields the harness reads;
 * every other DSH block field is opaque here.
 */
export interface RequestContentBlock {
  type: string
  text?: string
  [key: string]: unknown
}

/** A text block: the only block kind whose text the harness reads. */
export type RequestTextBlock = {
  type: 'text'
  text: string
  [key: string]: unknown
}

/**
 * A request message. `role`/`content` plus the tool-result fields
 * (`toolCallId`, `isError`) are read by the harness; every other DSH message
 * field is opaque here.
 */
export interface RequestMessage {
  role: string
  content?: RequestContentBlock[]
  toolCallId?: string
  isError?: boolean
  [key: string]: unknown
}

/** The `GenerateOptions` subset the manual model reads. */
export interface ModelRequestOptions {
  messages?: RequestMessage[]
  tools?: ReadonlyArray<{ name?: string }>
  purpose?: string
  model?: string
  sessionId?: string
  signal?: AbortSignal
}

/** What `request.ready` settles with: the response, or the fact of an abort. */
export type ReadyOutcome = { aborted: false; response: ModelResponse } | { aborted: true }

/** One model request as the adapter enqueued it: the test-facing handle. */
export interface ModelRequest {
  id: string
  options: ModelRequestOptions
  messages: RequestMessage[]
  tools: ReadonlyArray<{ name?: string }> | undefined
  purpose: string | undefined
  model: string | undefined
  sessionId: string | undefined
  signal: AbortSignal
  ready: Promise<ReadyOutcome>
  /** The compiled chunk stream; undefined until respond() compiles the response. */
  chunks: AsyncGenerator<StreamChunk> | undefined

  respond(response: ModelResponse): Promise<void>

  abort(): Promise<void>

  /** Internal to the adapter: settle the test-facing respond() promise. */
  finish(error?: unknown): void
}

/** Controller methods address a request either directly or by its id. */
export type ModelRequestRef = ModelRequest | string

export interface ModelController {
  onRequest(handler: (request: ModelRequest) => void): () => void
  readonly requests: readonly ModelRequest[]
  enqueue(options: ModelRequestOptions): ModelRequest
  respond(entry: ModelRequestRef, response: ModelResponse): Promise<void>
  abort(entry: ModelRequestRef): Promise<void>
  dispose(): void
}

let sequence = 0

function createRequest(options: ModelRequestOptions, notify: ((request: ModelRequest) => void) | undefined): ModelRequest {
  const external = options?.signal
  const abortController = new AbortController()
  let settled = false
  let finished = false
  // Each resolver is assigned synchronously by its Promise constructor below.
  let resolveReady!: (outcome: ReadyOutcome) => void
  let resolveDone!: () => void
  let rejectDone!: (error: unknown) => void
  const ready = new Promise<ReadyOutcome>(resolve => { resolveReady = resolve })
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })

  const onExternalAbort = () => request.abort()
  if (external?.aborted === true) abortController.abort()
  else external?.addEventListener?.('abort', onExternalAbort, { once: true })

  const request: ModelRequest = {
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

  function settleDone(error?: unknown): void {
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

function createModelController(): ModelController {
  const entries: ModelRequest[] = []
  const listeners = new Set<(request: ModelRequest) => void>()

  function find(entry: ModelRequestRef): ModelRequest {
    if (entry !== null && typeof entry === 'object' && typeof entry.respond === 'function') {
      return entry
    }
    const id = typeof entry === 'string' ? entry : entry?.id
    const found = entries.find(request => request.id === id)
    if (found === undefined) throw new Error(`manual-model: unknown request ${JSON.stringify(id)}`)
    return found
  }

  function enqueue(options: ModelRequestOptions): ModelRequest {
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

  function onRequest(handler: (request: ModelRequest) => void): () => void {
    if (typeof handler !== 'function') throw new Error('manual-model: onRequest expects a function')
    listeners.add(handler)
    return function off() {
      listeners.delete(handler)
    }
  }

  function respond(entry: ModelRequestRef, response: ModelResponse): Promise<void> {
    return find(entry).respond(response)
  }

  function abort(entry: ModelRequestRef): Promise<void> {
    return find(entry).abort()
  }

  function dispose(): void {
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
