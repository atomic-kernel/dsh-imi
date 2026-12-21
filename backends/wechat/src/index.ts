// WeChat backend: the three contract exports (docs/design/backend-contract.md §1).
//
// The core injects the inbound `input` callback and the media `stage` function
// through the start context. This module and everything it imports at load
// time is Node built-ins only: there is no SDK, and `qrcode-terminal` is used
// by the login script alone.

import type { Bubble, StageFn } from '../../../src/backends.js'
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
  /** The core's inbound callback (contract §2): one user bubble per call; `quote` is the quoted message's own bubble. */
  input: (bubble: Bubble, quote?: Bubble) => void | Promise<void>
  /** Inbound media staging (contract §16): the runtime hands the decrypted download stream to it. */
  stage: StageFn
}

let runtime: Runtime | null = null

export async function imi_backend_start(config: unknown, context?: BackendContext | null): Promise<void> {
  const logger = context?.logger
  const input = context?.input
  const stage = context?.stage
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (typeof stage !== 'function') throw new Error('imi_backend_start: missing context.stage')
  if (runtime) throw new Error('dsh-imi wechat: backend already started')

  const parsed = parseBackendConfig(config)
  // An unset or malformed variable is a setup error: fail the plugin load with a hint.
  const credentials = parseCredentials(process.env[CREDENTIALS_ENV])
  const next = createRuntime({ config: parsed, credentials, logger, input, stage, api: createIlinkApi() })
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

/** One logical bubble (contract §1 / §16); the runtime sends text as segments and uploads media part by part. */
export async function imi_backend_send(bubble: Bubble): Promise<boolean> {
  if (!runtime) return false
  return runtime.send(bubble)
}
