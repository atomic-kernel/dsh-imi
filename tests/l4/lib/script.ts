// Model script engine for L4 black-box tests.
//
// Installs one listener on the model controller and answers requests from
// per-purpose queues, in order:
//
//   h.model.chat(text('hi'), toolCall('bash', {...}), { parts: [...], usage }) // in order
//   h.model.chat(hold())                    // leave the next request pending
//   h.model.chatDefault(text('ok'))         // after the queue runs out
//
// Built-in defaults when a queue runs out and no fallback is set:
//   chat        -> hold + warn (the most likely tester mistake)
//   compaction  -> a fixed short summary so surprise auto-compactions complete
//   anything else (session-title, …) -> empty response
//
// The handler never throws: the controller turns listener exceptions into
// request aborts, which would surface as bizarre turn errors.

import { HOLD, normalizeEntry, type Held, type ModelResponse, type ScriptEntry } from './parts.js'
import type { ModelRequest } from '../model/controller.js'

/** A validated, queued entry: a compiled response or a deliberate hold. */
type QueuedEntry = ModelResponse | Held

interface Queue {
  entries: QueuedEntry[]
  fallback: QueuedEntry | undefined
}

export interface ModelScriptOptions {
  /** Receives the script's warnings (exhausted queue, failed response). */
  warn?: (message: string) => void
}

/** Test/debug view of one purpose's queue. */
export interface ScriptStats {
  remaining: number
  fallback: boolean
  seen: number
}

export interface ModelScript {
  /** The controller listener that answers requests. */
  handler(request: ModelRequest): void

  /** Script responses for ordinary chat requests, consumed in order. */
  chat(...entries: ScriptEntry[]): void

  /** Script responses for compaction model requests, consumed in order. */
  compaction(...entries: ScriptEntry[]): void

  /** Fallback after the chat queue runs out (entry, or hold()). */
  chatDefault(entry: ScriptEntry): void

  /** Fallback after the compaction queue runs out. */
  compactionDefault(entry: ScriptEntry): void

  /** Test/debug view: per-purpose { remaining, fallback, seen }. */
  readonly stats: Record<string, ScriptStats>
}

const DEFAULT_COMPACTION_SUMMARY = '（自动压缩摘要）'

function keyOf(request: ModelRequest): string {
  return request.purpose ?? 'chat'
}

export function createModelScript({ warn = message => console.warn(message) }: ModelScriptOptions = {}): ModelScript {
  const queues = new Map<string, Queue>()
  const seen = new Map<string, number>()

  function queueFor(key: string): Queue {
    let queue = queues.get(key)
    if (queue === undefined) {
      queue = { entries: [], fallback: undefined }
      queues.set(key, queue)
    }
    return queue
  }

  function seenCount(key: string): number {
    return seen.get(key) ?? 0
  }

  function addEntries(key: string, entries: ScriptEntry[]): void {
    if (entries.length === 0) {
      throw new TypeError('model script: pass at least one entry (a response, part, array, or hold())')
    }
    const queue = queueFor(key)
    for (const entry of entries) {
      if (entry === HOLD) {
        queue.entries.push(HOLD)
        continue
      }
      queue.entries.push(normalizeEntry(entry))
    }
  }

  function builtinDefault(key: string): ModelResponse | undefined {
    if (key === 'chat') return undefined // hold + warn
    if (key === 'compaction') {
      return { parts: [{ type: 'text', text: DEFAULT_COMPACTION_SUMMARY }] }
    }
    return { parts: [] }
  }

  function handler(request: ModelRequest): void {
    try {
      // Someone else (a raw onRequest handler) already settled this request.
      if (request.chunks !== undefined || request.signal.aborted) return

      const key = keyOf(request)
      seen.set(key, seenCount(key) + 1)
      const queue = queueFor(key)

      let entry: QueuedEntry | undefined
      if (queue.entries.length > 0) {
        entry = queue.entries.shift()! // non-empty, checked just above
      } else if (queue.fallback !== undefined) {
        entry = queue.fallback
      } else {
        entry = builtinDefault(key)
        if (entry === undefined) {
          warn(
            `[l4] model script exhausted: ${key} request #${seenCount(key)} (${request.id}) has no response. ` +
              'THIS request is held pending — answer it via h.model.pending() if it should proceed, ' +
              'or fix the test. For later requests script more entries (h.model.chat(...)) or set h.model.chatDefault(...).',
          )
          return
        }
      }

      if (entry === HOLD) return // deliberate hold; find it via h.model.pending()
      request.respond(entry)
    } catch (error) {
      // A thrown value is reported by its message when it has one.
      const failure = error as { message?: unknown }
      warn(`[l4] model script failed on ${request.id}: ${failure?.message ?? error}`)
    }
  }

  return {
    handler,

    /** Script responses for ordinary chat requests, consumed in order. */
    chat(...entries) {
      addEntries('chat', entries)
    },

    /** Script responses for compaction model requests, consumed in order. */
    compaction(...entries) {
      addEntries('compaction', entries)
    },

    /** Fallback after the chat queue runs out (entry, or hold()). */
    chatDefault(entry) {
      queueFor('chat').fallback = entry === undefined ? undefined : normalizeEntry(entry)
    },

    /** Fallback after the compaction queue runs out. */
    compactionDefault(entry) {
      queueFor('compaction').fallback = entry === undefined ? undefined : normalizeEntry(entry)
    },

    /** Test/debug view: per-purpose { remaining, fallback, seen }. */
    get stats(): Record<string, ScriptStats> {
      const out: Record<string, ScriptStats> = {}
      for (const key of [...queues.keys()]) {
        out[key] = {
          remaining: queues.get(key)!.entries.length,
          fallback: queues.get(key)!.fallback !== undefined,
          seen: seenCount(key),
        }
      }
      return out
    },
  }
}
