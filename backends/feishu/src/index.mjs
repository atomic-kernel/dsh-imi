// Feishu backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback via the start context; the
// backend imports no core runtime module.

import { parseBackendConfig } from './config.mjs'
import { createRuntime } from './runtime.mjs'
import { createStateStore } from './state.mjs'

let runtime = null
let starting = false

export async function imi_backend_start(config, context) {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (runtime || starting) throw new Error('dsh-imi feishu: backend already started')

  starting = true
  let next = null
  try {
    const parsed = parseBackendConfig(config)
    const state = createStateStore({ filePath: parsed.stateFile, logger })
    next = createRuntime({
      config: parsed,
      logger,
      sendInput: input,
      state,
    })
    await next.start()
    runtime = next
  } catch (error) {
    if (next) await next.stop().catch(() => {})
    throw error
  } finally {
    starting = false
  }
}

export async function imi_backend_stop() {
  const current = runtime
  runtime = null // later sends observe "not running" immediately
  if (current) await current.stop()
}

export async function imi_backend_send(text) {
  if (!runtime) return false
  return runtime.send(text)
}
