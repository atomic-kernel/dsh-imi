// WeChat backend public surface: exactly the three backend contract exports.
//
// The core port is imported by relative path:
//   backends/wechat/src -> backends/wechat -> backends -> repo root/src

import { imi_core_input } from '../../../src/port.mjs'
import { createWeChatApi } from './api.mjs'
import { parseBackendConfig } from './config.mjs'
import { createRuntime } from './runtime.mjs'
import { createStateStore } from './state.mjs'

let runtime = null

export async function imi_backend_start(config, context) {
  const logger = context?.logger
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (runtime) throw new Error('dsh-imi wechat: backend already started')

  const parsed = parseBackendConfig(config)
  const api = createWeChatApi()
  const state = createStateStore({ filePath: parsed.stateFile, logger })
  const next = createRuntime({
    config: parsed,
    logger,
    sendInput: imi_core_input,
    api,
    state,
  })

  try {
    await next.start()
  } catch (error) {
    await next.stop().catch(() => {})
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
