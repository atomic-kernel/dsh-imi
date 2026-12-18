// Telegram backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback through the start context; the
// backend imports no core runtime module and no platform SDK (the Bot API is
// plain HTTPS with Node's built-in fetch).

import { createBotApi, type BotApi } from './api.js'
import { parseBackendConfig, type BackendConfig } from './config.js'
import { createRuntime, type Runtime } from './runtime.js'

export interface BackendContext {
  logger: { info(message: string): void; warn(message: string): void }
  input: (text: string) => unknown
}

let runtime: Runtime | null = null

export async function imi_backend_start(config: unknown, context?: Partial<BackendContext>): Promise<void> {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (runtime !== null) throw new Error('dsh-imi telegram: backend already started')

  const parsed: BackendConfig = parseBackendConfig(config)
  const api: BotApi = createBotApi({ token: parsed.token })
  const next = createRuntime({ config: parsed, logger, input, api })
  await next.start()
  runtime = next
}

export async function imi_backend_stop(): Promise<void> {
  const current = runtime
  runtime = null // later sends observe "not running" immediately
  await current?.stop()
}

export function imi_backend_send(text: string): Promise<boolean> {
  if (runtime === null) return Promise.resolve(false)
  return runtime.send(text)
}
