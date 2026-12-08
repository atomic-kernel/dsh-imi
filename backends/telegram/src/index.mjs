// Telegram backend public surface: exactly the three backend contract exports.
//
// The core port is imported by relative path:
//   backends/telegram/src -> backends/telegram -> backends -> repo root/src

import { imi_core_input } from '../../../src/port.mjs'
import { createTelegramApi } from './api.mjs'
import { parseBackendConfig } from './config.mjs'
import { createRuntime } from './runtime.mjs'
import { createStateStore } from './state.mjs'

let runtime = null
let starting = false

export async function imi_backend_start(config, context) {
  const logger = context?.logger
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (runtime || starting) throw new Error('dsh-imi telegram: backend already started')

  starting = true
  let next = null
  try {
    const parsed = parseBackendConfig(config)
    const api = createTelegramApi({ token: parsed.token, baseUrl: parsed.baseUrl })
    const state = createStateStore({ filePath: parsed.stateFile, logger })
    next = createRuntime({
      config: parsed,
      logger,
      sendInput: imi_core_input,
      api,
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
  runtime = null // stop / later sends observe "not running" immediately
  if (current) await current.stop()
}

export async function imi_backend_send(text) {
  if (!runtime) return false
  return runtime.send(text)
}
