// L4 core harness: the test process is both the backend and the model gateway.
//
// - input(text)  -> the core-injected input callback (via the manual backend),
//   the tester's user bubble
// - onBubble(cb) <- imi_backend_send(text), asynchronous push
// - model       -> the shared LlmAdapter controller; onRequest/respond
//
// No chat server, no accounts, no HTTP gateway. The only platform service is
// the manual backend, which the test process itself provides.

import { bindSink, getInput, isStarted } from '../../backends/manual/src/index.mjs'
import { modelController } from './model/controller.mjs'
import { createL4Profile } from './profile.mjs'
import { bootProfile } from './boot.mjs'

/**
 * @param {{permissionPreset?: string, toolSettleDelayMs?: number,
 *   outputIntervalSec?: number, provider?: string, model?: string,
 *   install?: string}} [options]
 */
export async function startHarness(options = {}) {
  const profile = await createL4Profile(options)
  let booted
  let closed = false
  let sendHandler = null
  const handlers = new Set()

  try {
    booted = await bootProfile(profile, options)
    if (!isStarted()) throw new Error('L4 harness: manual backend did not start')

    const unbindSink = bindSink(async (text) => {
      for (const handler of [...handlers]) {
        // A backend send is asynchronous relative to the input call; keep the
        // callback out of the sender's synchronous stack.
        queueMicrotask(() => {
          if (!closed) handler(text)
        })
      }
      if (sendHandler === null) return true
      return (await sendHandler(text)) !== false
    })

    return {
      /** Submit one user bubble (one input-callback call). */
      input(text) {
        if (closed) return Promise.reject(new Error('L4 harness is closed'))
        const submit = getInput()
        if (typeof submit !== 'function') {
          return Promise.reject(new Error('L4 harness: manual backend input not bound'))
        }
        return submit(text)
      },

      /** Register one bubble callback; returns an idempotent unsubscribe. */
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

      /** Shared LlmAdapter request controller. */
      model: modelController,

      async close() {
        if (closed) return
        closed = true
        handlers.clear()
        unbindSink()
        try {
          await booted.close()
        } finally {
          await profile.cleanup()
        }
      },
    }
  } catch (error) {
    await booted?.close().catch(() => {})
    await profile.cleanup().catch(() => {})
    throw error
  }
}
