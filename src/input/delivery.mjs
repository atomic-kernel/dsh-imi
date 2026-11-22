// 普通消息/技能统一投递（design §5）。零 DSH import；UserMessage 是 plain object。
// 已有 agent 路径全程同步；无会话路径唯一 await 是 ensureSession。

import { randomUUID } from 'node:crypto'

/** @param {string} text */
export function makeUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

/**
 * @param {{session:object, output:object, logger:object, isClosed:()=>boolean}} deps
 * @param {string} text
 */
export async function deliverMessage({ session, output, logger, isClosed }, text) {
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
  let created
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
