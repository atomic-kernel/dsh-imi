// WeChat backend: the three contract exports (docs/design/backend-contract.md §1).
//
// The core injects the inbound `input` callback through the start context.
// This module and everything it imports at load time is Node built-ins only:
// there is no SDK, and `qrcode-terminal` is used by the login script alone.

import { createIlinkApi } from './api.js'
import { CREDENTIALS_ENV, parseBackendConfig, parseCredentials } from './config.js'
import { createRuntime } from './runtime.js'
import type { Runtime } from './runtime.js'

/** The host logger the core passes in (contract §11). */
export interface BackendLogger {
  info(message: string): void
  warn(message: string): void
}

export interface BackendContext {
  logger: BackendLogger
  /** The core's inbound callback: sync enqueue, never rejects (contract §2). */
  input: (text: string) => void | Promise<void>
}

let runtime: Runtime | null = null

export async function imi_backend_start(config: unknown, context?: BackendContext | null): Promise<void> {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (runtime) throw new Error('dsh-imi wechat: backend already started')

  const parsed = parseBackendConfig(config)
  // An unset or malformed variable is a setup error: fail the plugin load with a hint.
  const credentials = parseCredentials(process.env[CREDENTIALS_ENV])
  const next = createRuntime({ config: parsed, credentials, logger, input, api: createIlinkApi() })
  try {
    await next.start()
  } catch (error) {
    await next.stop().catch(() => {})
    throw error
  }
  runtime = next
}

export async function imi_backend_stop(): Promise<void> {
  const current = runtime
  runtime = null // later sends observe "not running" immediately
  if (current) await current.stop()
}

export async function imi_backend_send(text: string): Promise<boolean> {
  if (!runtime) return false
  return runtime.send(text)
}
