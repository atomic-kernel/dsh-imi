// 普通消息/技能统一投递（design §5）。零 DSH import；UserMessage 是 plain object。
// 已有 agent 路径全程同步；无会话路径唯一 await 是 ensureSession。

import { randomUUID } from 'node:crypto'
import type { Logger } from '../host.js'

/** 投递给宿主的 UserMessage 形状（plain object；agent.steer/followup 消费）。 */
export interface UserMessage {
  id: string
  role: 'user'
  content: Array<{ type: 'text'; text: string }>
  source: { kind: 'user' }
}

/** 宿主 agent 的投递面（host.Agent 的 steer/followup 投递子集）。
 *  方法缺失时与 .mjs 版同路径：直调抛 TypeError → 调用处 catch → warn + 投递失败。 */
export interface DeliveryAgent {
  status: string
  steer(message: UserMessage): void
  followup(message: UserMessage): void
}

export interface DeliveryDeps {
  session: {
    currentAgent(): (DeliveryAgent & { status: string }) | null
    ensureSession(): Promise<DeliveryAgent & { status: string }>
  }
  output: {
    inputBegin(id: string, options?: { steer?: boolean }): boolean
    noteDirectWake(id: string): void
    clearDirectWake(id: string): void
    inputDeliveryFailed(id: string, reason: string): void
  }
  logger: Logger
  isClosed: () => boolean
}

export function makeUserMessage(text: string): UserMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

export async function deliverMessage({ session, output, logger, isClosed }: DeliveryDeps, text: string): Promise<void> {
  const agent = session.currentAgent()
  const message = makeUserMessage(text)

  if (agent !== null) {
    const steer = agent.status === 'running'
    if (!output.inputBegin(message.id, { steer })) return
    // ---- 同一同步段：从这里到投递结束禁止 await ----
    if (steer) {
      try {
        agent.steer(message)
      } catch (error) {
        logger.warn('[dsh-imi:input] steer failed: %o', error)
        output.inputDeliveryFailed(message.id, '投递失败')
      }
    } else {
      output.noteDirectWake(message.id)
      try {
        agent.followup(message)
      } catch (error) {
        logger.warn('[dsh-imi:input] followup failed: %o', error)
        output.inputDeliveryFailed(message.id, '会话不可用')
      }
      if (agent.status === 'idle') output.clearDirectWake(message.id)
    }
    return
  }

  if (!output.inputBegin(message.id, { steer: false })) return
  let created: DeliveryAgent
  try {
    created = await session.ensureSession()
  } catch (error) {
    logger.warn('[dsh-imi:input] ensureSession failed: %o', error)
    output.inputDeliveryFailed(message.id, '会话不可用')
    return
  }
  if (isClosed()) return
  // ---- 同一同步段：从这里到投递结束禁止 await ----
  output.noteDirectWake(message.id)
  try {
    created.followup(message)
  } catch (error) {
    logger.warn('[dsh-imi:input] followup failed: %o', error)
    output.inputDeliveryFailed(message.id, '会话不可用')
  }
  if (created.status === 'idle') output.clearDirectWake(message.id)
}
