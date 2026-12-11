// /esc 层 3/4/5（design §8）。层 1/2 由 interactions 在分流前消费。
//
// M4 事件化：丢弃括号不再直调 machine.begin/endInputLossBatch，改为入队
// BeginLoss/EndLoss marker 事件（flow §7）——括号内宿主同步 emit 的 discarded
// 事件按入队序落在两 marker 之间，消费端合并为一条 DISCARD_TEXT。括号内
// 有没有 await 都不再重要，顺序由事件队列保证。

import { ESC_INTERRUPTED } from './texts.js'
import type { CoreEvent } from '../events/queue.js'
import type { Agent, Logger } from '../host.js'

export interface EscDeps {
  session: {
    currentAgent(): Agent | null
    isRunning(): boolean
  }
  compact: {
    isActive(): boolean
    cancel(): void
  }
  logger: Logger
  pushEvent: (event: CoreEvent) => void
  reply: (text: string, options?: { raw?: boolean }) => void
}

export function runEsc({ session, compact, logger, pushEvent, reply }: EscDeps): void {
  let agent: Agent | null = null
  let status: string | null = null
  try {
    agent = session.currentAgent()
    status = agent?.status ?? null
  } catch (error) {
    logger.warn('[dsh-imi:input] esc status read failed: %o', error)
  }

  if (agent !== null && status === 'running') {
    reply(ESC_INTERRUPTED)
    // ---- 同一同步段：确认投递 → Begin marker → cancel → End marker，禁止 await ----
    pushEvent({ type: 'marker', marker: 'BeginLoss' })
    try {
      agent.cancel({ kind: 'user' })
    } catch (error) {
      logger.warn('[dsh-imi:input] cancel failed: %o', error)
    } finally {
      pushEvent({ type: 'marker', marker: 'EndLoss' })
    }
    return
  }

  if (compact.isActive()) {
    compact.cancel()
    return
  }

  // 保守 gate 与真实状态不一致（status 读失败/无 agent）时只 log，不伪造中断确认。
  try {
    if (session.isRunning()) logger.warn('[dsh-imi:input] esc: running unreadable or no active agent; no action')
  } catch {
    // isRunning 合同不抛；异常按无动作处理
  }
  // 层 5：无动作、无气泡
}
