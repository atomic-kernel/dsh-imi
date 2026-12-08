// input 模块入口（design §2–§4）。串行 FIFO、分流、close；依赖全部注入。
// 零 DSH import；UserMessage 由 delivery.mjs 用 plain object 构造。

import { paragraphLines } from '../output/format.mjs'
import { createCommands } from './commands.mjs'
import { createCompact } from './compact.mjs'
import { deliverMessage } from './delivery.mjs'
import { probeSkill, skillView } from './skills.mjs'
import { parseSlash } from './slash.mjs'
import { ERROR_COMMAND, skillFail } from './texts.mjs'

/**
 * @param {{ctx:object, logger:object, session:object, output:object,
 *   interactions:object, presentation:{formatCtx:Function}}} deps
 * @returns {{handleInput:(text:string)=>Promise<void>, close:()=>void}}
 */
export function createInputController({ ctx, logger, session, output, interactions, presentation }) {
  const required = [
    ['ctx.commands.execute', ctx?.commands?.execute],
    ['ctx.skills.list', ctx?.skills?.list],
    ['ctx.skills.get', ctx?.skills?.get],
    ['logger.warn', logger?.warn],
    ['session.currentAgent', session?.currentAgent],
    ['session.isRunning', session?.isRunning],
    ['session.ensureSession', session?.ensureSession],
    ['session.statusFields', session?.statusFields],
    ['session.prepareNew', session?.prepareNew],
    ['session.resume', session?.resume],
    ['session.listSessions', session?.listSessions],
    ['session.setModel', session?.setModel],
    ['session.setReasoning', session?.setReasoning],
    ['session.setPermission', session?.setPermission],
    ['session.prefsSnapshot', session?.prefsSnapshot],
    ['session.setShowTools', session?.setShowTools],
    ['session.setShowToolsResult', session?.setShowToolsResult],
    ['session.setShowThinking', session?.setShowThinking],
    ['session.setShowCompact', session?.setShowCompact],
    ['session.setShowSubagentResult', session?.setShowSubagentResult],
    ['output.inputBegin', output?.inputBegin],
    ['output.noteDirectWake', output?.noteDirectWake],
    ['output.clearDirectWake', output?.clearDirectWake],
    ['output.inputDeliveryFailed', output?.inputDeliveryFailed],
    ['output.beginInputLossBatch', output?.beginInputLossBatch],
    ['output.endInputLossBatch', output?.endInputLossBatch],
    ['output.sendRealtime', output?.sendRealtime],
    ['output.currentCtx', output?.currentCtx],
    ['output.setOutputInterval', output?.setOutputInterval],
    ['interactions.isActive', interactions?.isActive],
    ['interactions.handleInput', interactions?.handleInput],
    ['presentation.formatCtx', presentation?.formatCtx],
  ]
  for (const [name, value] of required) {
    if (typeof value !== 'function') throw new Error(`createInputController: missing ${name}`)
  }

  let closed = false
  let tail = Promise.resolve()
  const closeAbort = new AbortController()

  function isMarkdown() {
    try {
      return session.prefsSnapshot()?.markdown === true
    } catch {
      return false
    }
  }

  function reply(text, options = {}) {
    if (closed) return
    const value = options.raw === true || !isMarkdown() ? text : paragraphLines(text)
    try {
      void Promise.resolve(output.sendRealtime(value)).catch(() => {})
    } catch (error) {
      logger.warn('[dsh-imi:input] sendRealtime failed: %o', error)
    }
  }

  const compact = createCompact({ ctx, session, output, reply, isClosed: () => closed, logger })
  const commands = createCommands({
    ctx,
    session,
    output,
    compact,
    presentation,
    closeSignal: closeAbort.signal,
    reply,
    isClosed: () => closed,
    logger,
  })

  function handleInput(text) {
    if (closed) return Promise.resolve()
    if (typeof text !== 'string') {
      logger.warn('[dsh-imi:input] non-string input ignored')
      return Promise.resolve()
    }
    if (text.trim() === '') return Promise.resolve()
    const safe = tail
      .then(() => handleOne(text))
      .catch((error) => {
        // 单条异常隔离：不中断后续 FIFO；UB 兜底最多一条提示。
        logger.warn('[dsh-imi:input] unexpected failure: %o', error)
        reply(ERROR_COMMAND)
      })
    tail = safe
    return safe
  }

  async function handleOne(text) {
    if (closed) return

    // 0) 交互模态（含排队项）优先；返回 false 也只 log 且停止分流。
    if (interactions.isActive()) {
      let consumed = false
      try {
        consumed = await interactions.handleInput(text)
      } catch (error) {
        logger.warn('[dsh-imi:input] interaction failed: %o', error)
        reply(ERROR_COMMAND)
        return
      }
      if (consumed !== true) logger.warn('[dsh-imi:input] interaction active but input not consumed')
      return
    }

    const parsed = parseSlash(text)
    if (parsed !== null && commands.has(parsed.name)) {
      await commands.run(parsed)
      return
    }

    if (parsed !== null) {
      // skill 预检错误必须在 inputBegin 之前发出；list 失败按未命中继续普通投递。
      const probe = await probeSkill({ ctx, logger }, parsed.name, skillView(session))
      if (closed) return
      if (probe.kind === 'error') {
        reply(skillFail(probe.reason))
        return
      }
    }

    await deliverMessage({ session, output, logger, isClosed: () => closed }, text)
  }

  function close() {
    if (closed) return
    closed = true
    compact.close()
    closeAbort.abort()
  }

  return { handleInput, close }
}
