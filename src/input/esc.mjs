// /esc 层 3/4/5（design §8）。层 1/2 由 interactions 在分流前消费。

import { ESC_INTERRUPTED } from './texts.mjs'

/**
 * @param {{session:object, output:object, compact:object, logger:object, reply:(text:string, options?:{raw?:boolean})=>void}} deps
 */
export function runEsc({ session, output, compact, logger, reply }) {
  let agent = null
  let status = null
  try {
    agent = session.currentAgent()
    status = agent?.status ?? null
  } catch (error) {
    logger.warn('[dsh-imi:input] esc status read failed: %o', error)
  }

  if (agent !== null && status === 'running') {
    reply(ESC_INTERRUPTED)
    // ---- 同一同步段：确认入队 → batch → cancel → end，禁止 await ----
    let batched = false
    try {
      output.beginInputLossBatch()
      batched = true
    } catch (error) {
      logger.warn('[dsh-imi:input] loss batch begin failed: %o', error)
    }
    try {
      agent.cancel({ kind: 'user' })
    } catch (error) {
      logger.warn('[dsh-imi:input] cancel failed: %o', error)
    } finally {
      if (batched) {
        try {
          output.endInputLossBatch()
        } catch (error) {
          logger.warn('[dsh-imi:input] loss batch end failed: %o', error)
        }
      }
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
