// Discord backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback via the start context; the
// backend imports no core runtime module.

import { createDiscordApi } from './api.mjs'
import { parseBackendConfig } from './config.mjs'
import { createGateway } from './gateway.mjs'
import { createRuntime } from './runtime.mjs'

let runtime = null
let starting = false
let stopped = false

export async function imi_backend_start(config, context) {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (runtime || starting) throw new Error('dsh-imi discord: backend already started')
  if (stopped) throw new Error('dsh-imi discord: backend already stopped')

  starting = true
  let next = null
  try {
    const parsed = parseBackendConfig(config)
    if (typeof globalThis.fetch !== 'function' || typeof globalThis.WebSocket !== 'function') {
      throw new Error('dsh-imi discord: Node.js >=22 with global fetch/WebSocket is required')
    }

    const api = createDiscordApi({
      token: parsed.token,
      baseUrl: parsed.apiBaseUrl,
      fetchImpl: globalThis.fetch,
    })
    const gateway = createGateway({
      token: parsed.token,
      logger,
      gatewayUrl: parsed.gatewayUrl,
      createWebSocket: (url) => new WebSocket(url),
    })
    next = createRuntime({
      config: parsed,
      logger,
      sendInput: input,
      api,
      gateway,
    })

    await next.start()
    if (stopped) throw new Error('dsh-imi discord: backend stopped during start')
    runtime = next
  } catch (error) {
    if (next) await next.stop().catch(() => {})
    throw error
  } finally {
    starting = false
  }
}

export async function imi_backend_stop() {
  // stop before start is a safe no-op; it must not forbid a later start.
  if (!runtime && !starting) return
  stopped = true
  const current = runtime
  runtime = null
  // If start is still in flight, runtime may be null here; start's post-await
  // check stops the newly-created runtime and rejects.
  if (current) await current.stop()
}

export async function imi_backend_send(text) {
  const current = runtime
  if (!current) return false
  try {
    return await current.send(text)
  } catch {
    return false
  }
}
