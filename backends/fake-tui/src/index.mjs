// fake-tui backend public surface: exactly the three backend contract exports.
//
// The core port is imported by relative path (no package exports subpath):
//   backends/fake-tui/src -> backends/fake-tui -> backends -> repo root/src

import { imi_core_input } from '../../../src/port.mjs'
import { parseBackendConfig } from './config.mjs'
import { createChatClient } from './client.mjs'
import { createRuntime } from './runtime.mjs'

let runtime = null

export async function imi_backend_start(config, context) {
  const logger = context?.logger
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (runtime) throw new Error('dsh-imi fake-tui: backend already started')

  const parsed = parseBackendConfig(config)
  const next = createRuntime({
    config: parsed,
    logger,
    sendInput: imi_core_input,
    clientFactory: createChatClient,
  })
  try {
    await next.start()
  } catch (error) {
    await next.stop()
    throw error
  }
  runtime = next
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
