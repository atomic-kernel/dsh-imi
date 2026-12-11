// WeCom backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback via the start context; the
// backend imports no core runtime module.

import { createWecomClient } from './client.mjs'
import { parseBackendConfig } from './config.mjs'
import { createRuntime, createRuntimeSlot } from './runtime.mjs'

let slot = null
let closed = false

export async function imi_backend_start(config, context) {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (closed) throw new Error('dsh-imi wecom: backend already stopped')

  const parsed = parseBackendConfig(config)
  if (!slot) {
    slot = createRuntimeSlot({
      createRuntime: () => createRuntime({
        config: parsed,
        logger,
        sendInput: input,
        createClient: () => createWecomClient({ config: parsed }),
      }),
    })
  }
  await slot.start()
}

export async function imi_backend_stop() {
  closed = true
  if (!slot) return
  await slot.stop()
}

export async function imi_backend_send(text) {
  if (!slot) return false
  return slot.send(text)
}
