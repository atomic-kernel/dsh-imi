// Discord backend public surface: exactly the three backend contract exports
// (docs/design/discord.md §2, §4.5).
//
// The core injects the inbound `input` callback through the start context; the
// backend imports no core runtime module and no platform SDK. The module
// top level only loads Node built-ins and sibling files, so it can be imported
// where no SDK is installed; the global WebSocket and fetch are touched only
// inside imi_backend_start.

import { createDiscordApi, type DiscordApi } from './api.js'
import { parseBackendConfig, type BackendConfig } from './config.js'
import { createGateway, type Gateway, type WebSocketLike } from './gateway.js'
import type { Logger } from './log.js'
import { createRuntime, type Runtime } from './runtime.js'

export interface BackendContext {
  logger: Logger
  input: (text: string) => unknown
}

type WebSocketConstructor = new (url: string) => WebSocketLike

let runtime: Runtime | null = null
// Set once stop() has been called, also while start() is still in flight:
// the contract allows one start per process.
let stopped = false

export async function imi_backend_start(config: unknown, context?: Partial<BackendContext>): Promise<void> {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (runtime !== null || stopped) throw new Error('dsh-imi discord: backend already started or stopped')

  const parsed: BackendConfig = parseBackendConfig(config)
  const Socket = (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket
  if (typeof Socket !== 'function' || typeof globalThis.fetch !== 'function') {
    throw new Error('dsh-imi discord: Node.js 22.4 or newer is required (global fetch and WebSocket)')
  }
  const createWebSocket = (url: string): WebSocketLike => new Socket(url)

  const api: DiscordApi = createDiscordApi({ token: parsed.token })
  const gateway: Gateway = createGateway({ token: parsed.token, logger, createWebSocket })
  const next = createRuntime({ config: parsed, logger, input, api, gateway })
  await next.start()
  if (stopped) {
    // stop() ran while start() was awaiting: nothing may keep running.
    await next.stop()
    throw new Error('dsh-imi discord: backend stopped during start')
  }
  runtime = next
}

export async function imi_backend_stop(): Promise<void> {
  stopped = true
  const current = runtime
  runtime = null // later sends observe "not running" immediately
  await current?.stop()
}

export function imi_backend_send(text: string): Promise<boolean> {
  if (runtime === null) return Promise.resolve(false)
  try {
    return runtime.send(text).catch(() => false)
  } catch {
    return Promise.resolve(false)
  }
}
