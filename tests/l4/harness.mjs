// L4 core harness: the test process is both the backend and the model gateway.
//
// - input(text)  -> the core-injected input callback (via the manual backend),
//   the tester's user bubble
// - say(text)    -> a NORMAL user message (input + one oracle cell); commands
//   and approval/question answers use input()
// - bubbles      -> built-in recorder of every imi_backend_send logical message
// - model        -> scripted responses + request inspection (lib layer)
// - user         -> the user-side status oracle (status-flow §1.2 counting)
// - onBubble(cb) <- raw push callback (escape hatch)
// - model.onRequest(cb) <- raw push callback (escape hatch)
//
// No chat server, no accounts, no HTTP gateway. The only platform service is
// the manual backend, which the test process itself provides.
//
// Process rule: ONE ACTIVE harness per process. Sequential start/close cycles
// are fine (the guard only rejects a second harness while one is still open),
// and close() disposes the shared model controller so nothing leaks between
// cycles.

import { bindSink, getInput, isStarted } from '../../backends/manual/src/index.mjs'
import { modelController } from './model/controller.mjs'
import { createL4Profile } from './profile.mjs'
import { bootProfile } from './boot.mjs'

import { createBubbleLog } from './lib/bubbles.mjs'
import { createModelScript } from './lib/script.mjs'
import { createUserStatusOracle } from './lib/oracle.mjs'
import { waitFor } from './lib/wait.mjs'

const TAG = '[l4]'
const TAIL = 5
const LINE_LIMIT = 160

function warn(message) {
  console.warn(`${TAG} ${message}`)
}

function clip(text) {
  const oneLine = String(text).replace(/\n/g, '\\n')
  return oneLine.length > LINE_LIMIT ? `${oneLine.slice(0, LINE_LIMIT)}…` : oneLine
}

function chatRequests() {
  return modelController.requests.filter(request => request.purpose === undefined)
}

function requestAt(purpose, index) {
  const list = modelController.requests.filter(request => request.purpose === purpose)
  const request = list[index]
  if (request === undefined) {
    const label = purpose === undefined ? 'chat' : String(purpose)
    throw new Error(`L4 harness: no ${label} request #${index} (have ${list.length})`)
  }
  return request
}

function pendingRequests() {
  return modelController.requests.filter(
    request => request.chunks === undefined && !request.signal.aborted,
  )
}

let activeHarness = null

/**
 * @param {{permissionPreset?: string, toolSettleDelayMs?: number,
 *   outputIntervalSec?: number, argsLineWidth?: number,
 *   toolResultsLineWidth?: number, textResultsLineWidth?: number,
 *   separator?: string, markdown?: boolean, provider?: string,
 *   model?: string, install?: string}} [options]
 */
export async function startHarness(options = {}) {
  if (activeHarness !== null) {
    throw new Error(
      'L4 harness: another harness is still active in this process — await its close() first ' +
        '(one active harness per process; sequential start/close cycles are fine).',
    )
  }

  const profile = await createL4Profile(options)
  let booted
  let closed = false
  let sendHandler = null
  const handlers = new Set()

  const bubbles = createBubbleLog()
  const script = createModelScript({ warn })
  const user = createUserStatusOracle({ texts: () => bubbles.texts })

  try {
    booted = await bootProfile(profile, options)
    if (!isStarted()) throw new Error('L4 harness: manual backend did not start')

    // The script is THE responder; raw onRequest handlers should observe only.
    modelController.onRequest(script.handler)

    const unbindSink = bindSink(async (text) => {
      // The recorder and the oracle observe synchronously, in send order; the
      // raw handlers stay off the sender's synchronous stack.
      bubbles.record(text)
      user.observe(text)
      for (const handler of [...handlers]) {
        queueMicrotask(() => {
          if (!closed) handler(text)
        })
      }
      if (sendHandler === null) return true
      return (await sendHandler(text)) !== false
    })

    const model = {
      /** Script responses for ordinary chat requests, consumed in order. */
      chat(...entries) {
        script.chat(...entries)
      },

      /** Script responses for compaction model requests, consumed in order. */
      compaction(...entries) {
        script.compaction(...entries)
      },

      /** Fallback after the chat queue runs out (an entry, or hold()). */
      chatDefault(entry) {
        script.chatDefault(entry)
      },

      /** Fallback after the compaction queue runs out. */
      compactionDefault(entry) {
        script.compactionDefault(entry)
      },

      /** Ordinary chat requests, in arrival order. */
      chats() {
        return chatRequests()
      },

      /** The n-th chat request (0-based); throws a helpful error if missing. */
      chatAt(index) {
        return requestAt(undefined, index)
      },

      /** The n-th compaction request (0-based). */
      compactionAt(index) {
        return requestAt('compaction', index)
      },

      /** All model requests (chat, compaction, session-title, …). */
      get requests() {
        return modelController.requests
      },

      /** Requests that were never responded to and not aborted (held). */
      pending() {
        return pendingRequests()
      },

      /** Raw per-request push callback (escape hatch; observe, don't respond
       *  when a script is active — the script is the responder). */
      onRequest(handler) {
        return modelController.onRequest(handler)
      },
    }

    function submitInput(text) {
      if (closed) return Promise.reject(new Error('L4 harness is closed'))
      const submit = getInput()
      if (typeof submit !== 'function') {
        return Promise.reject(new Error('L4 harness: manual backend input not bound'))
      }
      return submit(text)
    }

    const harness = {
      /** Submit one user bubble (one input-callback call): commands, answers, anything. */
      input(text) {
        return submitInput(text)
      },

      /**
       * Submit one NORMAL user message (a chat message, not a command and not
       * an interaction answer); opens one user-side oracle cell.
       */
      say(text) {
        user.openUserCell()
        return submitInput(text)
      },

      /** Built-in bubble recorder (texts, find/has/filter, waitFor). */
      bubbles,

      /**
       * Wait for a general condition (anything observable: model requests,
       * flags, derived state). The timeout error dumps the recent bubbles and
       * the pending model requests, so a failed wait is debuggable from the
       * test output alone. Bubble-text matching has its own helper:
       * `h.bubbles.waitFor(...)`.
       */
      wait(predicate, { timeoutMs = 15_000, intervalMs = 10 } = {}) {
        if (typeof predicate !== 'function') {
          throw new TypeError('h.wait expects a predicate function; bubble-text matching is h.bubbles.waitFor(...)')
        }
        return waitFor(() => predicate(), {
          timeoutMs,
          intervalMs,
          describe() {
            const tail = bubbles.texts.slice(-TAIL).map(text => `  ${clip(text)}`)
            const pending = pendingRequests().map(request => request.id).join(', ') || 'none'
            return [
              `bubbles so far: ${bubbles.count}`,
              ...tail,
              `chat requests: ${chatRequests().length}; pending model requests: ${pending}`,
            ].join('\n')
          },
        })
      },

      /** User-side status oracle (count/status per status-flow §1.2). */
      user,

      /** Scripted model side. */
      model,

      /** Register one raw bubble callback; returns an idempotent unsubscribe. */
      onBubble(handler) {
        if (typeof handler !== 'function') throw new TypeError('onBubble expects a function')
        handlers.add(handler)
        return () => handlers.delete(handler)
      },

      /**
       * Control what imi_backend_send returns. The handler receives the logical
       * message and returns true/false (or a Promise of one); returning false
       * makes the core emit its fixed send-failure bubble.
       */
      setSendHandler(handler) {
        if (typeof handler !== 'function') throw new TypeError('setSendHandler expects a function')
        sendHandler = handler
        return () => {
          if (sendHandler === handler) sendHandler = null
        }
      },

      async close() {
        if (closed) return
        closed = true
        activeHarness = null
        handlers.clear()
        unbindSink()
        try {
          const held = pendingRequests()
          if (held.length > 0) {
            warn(
              `harness closed with ${held.length} pending model request(s): ` +
                `${held.map(request => request.id).join(', ')} — fine for hold() tests, a bug otherwise.`,
            )
          }
          await booted.close()
        } finally {
          // Dispose LAST: during teardown the shared controller may still see
          // aborts of in-flight requests; after this, listeners and entries
          // are gone so a sequential startHarness() begins from a clean state.
          modelController.dispose()
          await profile.cleanup()
        }
      },
    }

    activeHarness = harness
    return harness
  } catch (error) {
    // If we got far enough to register the script listener, clean it up too;
    // a retry startHarness() in this process must begin from a clean state.
    modelController.dispose()
    await booted?.close().catch(() => {})
    await profile.cleanup().catch(() => {})
    throw error
  }
}
