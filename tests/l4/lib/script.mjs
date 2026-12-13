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

import { HOLD, normalizeEntry } from './parts.mjs'

const DEFAULT_COMPACTION_SUMMARY = '（自动压缩摘要）'

function keyOf(request) {
  return request.purpose ?? 'chat'
}

export function createModelScript({ warn = message => console.warn(message) } = {}) {
  const queues = new Map()
  const seen = new Map()

  function queueFor(key) {
    let queue = queues.get(key)
    if (queue === undefined) {
      queue = { entries: [], fallback: undefined }
      queues.set(key, queue)
    }
    return queue
  }

  function seenCount(key) {
    return seen.get(key) ?? 0
  }

  function addEntries(key, entries) {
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

  function builtinDefault(key) {
    if (key === 'chat') return undefined // hold + warn
    if (key === 'compaction') {
      return { parts: [{ type: 'text', text: DEFAULT_COMPACTION_SUMMARY }] }
    }
    return { parts: [] }
  }

  function handler(request) {
    try {
      // Someone else (a raw onRequest handler) already settled this request.
      if (request.chunks !== undefined || request.signal.aborted) return

      const key = keyOf(request)
      seen.set(key, seenCount(key) + 1)
      const queue = queueFor(key)

      let entry
      if (queue.entries.length > 0) {
        entry = queue.entries.shift()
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
      warn(`[l4] model script failed on ${request.id}: ${error?.message ?? error}`)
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
    get stats() {
      const out = {}
      for (const key of [...queues.keys()]) {
        out[key] = {
          remaining: queues.get(key).entries.length,
          fallback: queues.get(key).fallback !== undefined,
          seen: seenCount(key),
        }
      }
      return out
    },
  }
}
