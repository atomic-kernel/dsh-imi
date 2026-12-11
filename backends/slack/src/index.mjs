// Slack backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback via the start context; the
// backend imports no core runtime module.
//
// start only validates local config/credentials and launches the runtime's
// background connection loop; network/authentication failures are handled by
// the loop and never reject plugin load.

import { createSlackApi } from './api.mjs'
import { parseBackendConfig } from './config.mjs'
import { createRuntime } from './runtime.mjs'

let runtime = null
let starting = false

export async function imi_backend_start(config, context) {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (runtime || starting) throw new Error('dsh-imi slack: backend already started')

  starting = true
  let next = null
  try {
    const parsed = parseBackendConfig(config)
    const api = createSlackApi({
      botToken: parsed.botToken,
      appToken: parsed.appToken,
      apiBaseUrl: parsed.apiBaseUrl,
      fetchImpl: fetch,
    })
    next = createRuntime({
      config: parsed,
      logger,
      sendInput: input,
      api,
    })

    // Assign before awaiting start: stop() can then cancel a start that has
    // not completed yet (N6).
    runtime = next
    await next.start()
  } catch (error) {
    if (runtime === next) {
      runtime = null
      if (next) await next.stop().catch(() => {})
      throw error
    }
    // stop() took over while start was in flight; do not surface the
    // cancellation as a plugin-load failure.
    if (next) await next.stop().catch(() => {})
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
