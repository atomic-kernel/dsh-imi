// /esc 层 3/4/5（design §8）。层 1/2 由 interactions 在分流前消费。
//
// cancel 时宿主同步 emit 的 agent/inbox/discarded 按入队序进入事件队列，消费端为
// 每条被丢弃的消息各发一条丢失提示；这里不需要括号或合并。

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
}

export function runEsc({ session, compact, logger }: EscDeps): void {
  let agent: Agent | null = null
  let status: string | null = null
  try {
    agent = session.currentAgent()
    status = agent?.status ?? null
  } catch (error) {
    logger.warn('[dsh-imi:input] esc status read failed: %o', error)
  }

  if (agent !== null && status === 'running') {
    // 不单独回执（input-turn-control §4.2）：被丢弃的消息各有丢失提示，
    // 回合结束时输出回合结束提示（output-flow §3.3）。
    try {
      agent.cancel({ kind: 'user' })
    } catch (error) {
      logger.warn('[dsh-imi:input] cancel failed: %o', error)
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
