// 手动压缩 gate 与 /compact 转发（design §9）。唯一“启动即返回”的命令。
// input 的 gate 与 output 的零间隔原因解耦；迟到的 compaction/end 由 output 处理。

import { COMPACT_DONE, COMPACT_GATE, COMPACT_NO_SESSION, COMPACT_RUNNING, ERROR_COMMAND, ESC_COMPACT_CANCELLED } from './texts.mjs'

const hasText = value => typeof value === 'string' && value.trim() !== ''

/**
 * @param {{ctx:object, session:object, output:object, reply:(text:string, options?:{raw?:boolean})=>void,
 *   isClosed:()=>boolean, logger:object}} deps
 */
export function createCompact({ ctx, session, output, reply, isClosed, logger }) {
  let entry = null

  function isActive() {
    return entry !== null
  }

  function start() {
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

    const next = { controller: new AbortController(), cancelled: false }
    entry = next
    let pending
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
      exec => settle(next, exec, null),
      error => settle(next, null, error),
    )
  }

  function settle(target, exec, error) {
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

  function cancel() {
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

  function close() {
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
