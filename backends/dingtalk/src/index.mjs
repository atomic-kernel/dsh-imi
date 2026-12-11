// DingTalk backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback via the start context; the
// backend imports no core runtime module.

import { createDingtalkApi } from './api.mjs'
import { parseBackendConfig } from './config.mjs'
import { createRuntime } from './runtime.mjs'
import { createStreamClient } from './stream.mjs'

let runtime = null
let starting = false

export async function imi_backend_start(config, context) {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (runtime || starting) throw new Error('dsh-imi dingtalk: backend already started')

  starting = true
  let next = null
  try {
    const parsed = parseBackendConfig(config)
    const api = createDingtalkApi({
      clientId: parsed.clientId,
      clientSecret: parsed.clientSecret,
      apiBaseUrl: parsed.apiBaseUrl,
    })
    next = createRuntime({
      config: parsed,
      logger,
      sendInput: input,
      api,
      streamFactory: createStreamClient,
    })
    // Publish before start() so an inbound callback arriving during the
    // startup handshake can reach a runtime instead of failing on null.
    runtime = next
    await next.start()
  } catch (error) {
    if (runtime === next) runtime = null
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
