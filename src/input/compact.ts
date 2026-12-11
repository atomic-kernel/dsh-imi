// 手动压缩 gate 与 /compact 转发（design §9）。唯一“启动即返回”的命令。
// input 的 gate 与 output 的零间隔原因解耦；迟到的 compaction/end 由 output 处理。

import { COMPACT_DONE, COMPACT_GATE, COMPACT_NO_SESSION, COMPACT_RUNNING, ERROR_COMMAND, ESC_COMPACT_CANCELLED } from './texts.js'
import type { HostContext, Logger } from '../host.js'

const hasText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

/** compact 执行结果（宿主 command/run 返回值的使用面）。 */
interface CompactExec {
  result?: { kind?: string; text?: unknown }
}

export interface ReplyFn {
  (text: string, options?: { raw?: boolean }): void
}

export interface CompactDeps {
  ctx: HostContext
  session: {
    isRunning(): boolean
    currentAgent(): import('../host.js').Agent | null
  }
  output: object
  reply: ReplyFn
  isClosed: () => boolean
  logger: Logger
}

export interface Compact {
  isActive(): boolean
  start(): void
  cancel(): void
  close(): void
}

interface CompactEntry {
  controller: AbortController
  cancelled: boolean
}

/**
 * 手动压缩 gate：start/cancel/close + 唯一在途 entry（身份判定防旧 entry 干扰新 gate）。
 */
export function createCompact({ ctx, session, output, reply, isClosed, logger }: CompactDeps): Compact {
  let entry: CompactEntry | null = null

  function isActive(): boolean {
    return entry !== null
  }

  function start(): void {
    if (entry !== null) {
      reply(COMPACT_GATE)
      return
    }
    if (session.isRunning()) {
      reply(COMPACT_RUNNING)
      return
    }
    const agent = session.currentAgent()
    if (agent === null) {
      reply(COMPACT_NO_SESSION)
      return
    }

    const next: CompactEntry = { controller: new AbortController(), cancelled: false }
    entry = next
    let pending: unknown
    try {
      // 同步启动：command/run 与 compaction/start 在首个 await 前 append。
      pending = ctx.commands.execute(agent, '/compact', [], next.controller.signal)
    } catch (error) {
      entry = null
      logger.warn('[dsh-imi:input] compact execute failed: %o', error)
      reply(ERROR_COMMAND)
      return
    }
    Promise.resolve(pending).then(
      exec => settle(next, exec as CompactExec | undefined, null),
      error => settle(next, undefined, error as Error),
    )
  }

  function settle(target: CompactEntry, exec: CompactExec | undefined, error: Error | null): void {
    try {
      if (entry === target) entry = null // 身份判定：旧 entry 不清新 gate
      if (target.cancelled) return // /esc 取消：静默
      if (isClosed()) return
      if (error !== null || exec === undefined) {
        reply(ERROR_COMMAND)
        return
      }
      const result = exec.result
      if (result?.kind === 'success') {
        reply(hasText(result.text) ? result.text : COMPACT_DONE, { raw: true })
        return
      }
      reply(hasText(result?.text) ? result.text : ERROR_COMMAND, { raw: true })
    } catch (error_) {
      logger.warn('[dsh-imi:input] compact settle failed: %o', error_)
    }
  }

  function cancel(): void {
    const target = entry
    if (target === null) return
    entry = null // gate 立即清，不等 compaction/end
    target.cancelled = true
    try {
      target.controller.abort()
    } catch (error) {
      logger.warn('[dsh-imi:input] compact abort failed: %o', error)
    }
    reply(ESC_COMPACT_CANCELLED)
  }

  function close(): void {
    const target = entry
    if (target === null) return
    entry = null
    target.cancelled = true
    try {
      target.controller.abort()
    } catch {
      // close 静默；不发气泡
    }
  }

  return { isActive, start, cancel, close }
}
