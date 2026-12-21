// Slack backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback through the start context; the
// backend imports no core runtime module and no Slack SDK (Socket Mode uses
// Node's built-in WebSocket, the Web API its built-in fetch).

import type { Bubble, StageFn } from '../../../src/backends.js'
import { createSlackApi } from './api.js'
import { parseBackendConfig } from './config.js'
import { createRuntime, type Runtime, type RuntimeLogger } from './runtime.js'

export interface BackendContext {
  logger: RuntimeLogger
  /** Inbound callback (contract §2): one user bubble per call, in arrival order, after its media is in; thread replies carry no quote, so `quote` is never passed. */
  input: (bubble: Bubble, quote?: Bubble) => unknown
  /** Inbound media staging (contract §16): inbound files stream through it into a temp path. */
  stage: StageFn
}

let runtime: Runtime | null = null

export async function imi_backend_start(config: unknown, context?: Partial<BackendContext>): Promise<void> {
  const logger = context?.logger
  const input = context?.input
  const stage = context?.stage
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (typeof stage !== 'function') throw new Error('imi_backend_start: missing context.stage')
  if (runtime !== null) throw new Error('dsh-imi slack: backend already started')
  if (typeof globalThis.WebSocket !== 'function' || typeof globalThis.fetch !== 'function') {
    throw new Error('dsh-imi slack: this backend needs Node 22.4 or newer (global WebSocket and fetch)')
  }

  const parsed = parseBackendConfig(config)
  const api = createSlackApi({ botToken: parsed.botToken, appToken: parsed.appToken })
  const next = createRuntime({ config: parsed, logger, input, stage, api })
  await next.start()
  // Assigned only after a successful start. A start that throws has opened
  // no connection, and the core does not call stop after a failed start, so
  // there is nothing to clean up: send keeps returning false.
  runtime = next
}

export async function imi_backend_stop(): Promise<void> {
  const current = runtime
  runtime = null // later sends observe "not running" immediately
  await current?.stop()
}

/** One logical bubble (contract §1): the runtime sends it part by part in order, media included. */
export function imi_backend_send(bubble: Bubble): Promise<boolean> {
  if (runtime === null) return Promise.resolve(false)
  return runtime.send(bubble)
}
