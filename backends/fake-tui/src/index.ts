// fake-tui backend public surface: exactly the three backend contract exports.
// The core injects the inbound `input` callback through the start context; the
// backend imports no core runtime module and has no platform SDK. Importing this
// module performs no I/O: the connection is opened by imi_backend_start.

import type { Bubble, StageFn } from '../../../src/backends.js'
import { bubbleToText } from '../../shared/src/bubble.js'
import type { Logger } from './client.js'
import { parseConfig } from './config.js'
import { createRuntime, type Runtime } from './runtime.js'

export interface BackendContext {
  logger: Logger
  /** 入站回调（合同 §2）：一次用户气泡 = 一次调用；quote 是被引用消息的气泡，不加 `> `。 */
  input: (bubble: Bubble, quote?: Bubble) => unknown
  /** 入站媒体暂存（合同 §16）；本 backend 尚未接入媒体，但合同要求注入。 */
  stage: StageFn
}

let runtime: Runtime | null = null

export async function imi_backend_start(config: unknown, context?: Partial<BackendContext>): Promise<void> {
  const logger = context?.logger
  const input = context?.input
  if (!logger) throw new Error('imi_backend_start: missing context.logger')
  if (typeof input !== 'function') throw new Error('imi_backend_start: missing context.input')
  if (typeof context?.stage !== 'function') throw new Error('imi_backend_start: missing context.stage')
  if (runtime !== null) throw new Error('dsh-imi fake-tui: backend already started')

  const parsed = parseConfig(config)
  const next = createRuntime({ config: parsed, logger, input })
  await next.start()
  runtime = next
}

export async function imi_backend_stop(): Promise<void> {
  const current = runtime
  runtime = null // later sends observe "not running" immediately
  await current?.stop()
}

/** 媒体上传尚未实现（backend 阶段）：媒体部件降级为占位文本，照常当一条文本发（backends/README §5）。 */
export async function imi_backend_send(bubble: Bubble): Promise<boolean> {
  if (runtime === null) return false
  return runtime.send(bubbleToText(bubble))
}
