// Telegram backend public surface: exactly the three backend contract exports.
//
// The core injects the inbound `input` callback through the start context; the
// backend imports no core runtime module and no platform SDK (the Bot API is
// plain HTTPS with Node's built-in fetch).

import type { Bubble, StageFn } from '../../../src/backends.js'
import { createBotApi, type BotApi } from './api.js'
import { parseBackendConfig, type BackendConfig } from './config.js'
import { createRuntime, type Runtime } from './runtime.js'

export interface BackendContext {
  logger: { info(message: string): void; warn(message: string): void }
  /** 入站回调（合同 §2）：一次用户气泡 = 一次调用；quote 是被引用消息的气泡，不加 `> `。 */
  input: (bubble: Bubble, quote?: Bubble) => unknown
  /** 入站媒体暂存（合同 §16）：下载流原样交给核心落盘，backend 不写磁盘。 */
  stage: StageFn
}

let runtime: Runtime | null = null

export async function imi_backend_start(config: unknown, context?: Partial<BackendContext>): Promise<void> {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (typeof context?.stage !== 'function') throw new Error('imi_backend_start: missing context.stage')
  if (runtime !== null) throw new Error('dsh-imi telegram: backend already started')

  const parsed: BackendConfig = parseBackendConfig(config)
  const api: BotApi = createBotApi({ token: parsed.token })
  const next = createRuntime({ config: parsed, logger, input, stage: context.stage, api })
  await next.start()
  runtime = next
}

export async function imi_backend_stop(): Promise<void> {
  const current = runtime
  runtime = null // later sends observe "not running" immediately
  await current?.stop()
}

/** 一次调用 = 一条逻辑气泡（合同 §1 / §16）：逐部件按序发出，媒体流式上传，失败原位占位。 */
export function imi_backend_send(bubble: Bubble): Promise<boolean> {
  if (runtime === null) return Promise.resolve(false)
  return runtime.send(bubble)
}
