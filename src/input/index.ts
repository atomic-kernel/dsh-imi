// input 模块入口（design §2–§4）。分流、close；依赖全部注入。
// 串行化由事件循环的逐 inbound dispatch 保证（M4：tail 链删除）；异常隔离
// 上收到 loop 的逐事件 catch。零 DSH import；UserMessage 由 delivery.mjs 构造。

import { fenced, paragraphLines } from '../output/format.js'
import { createCommands } from './commands.js'
import { createCompact } from './compact.js'
import { deliverMessage } from './delivery.js'
import { probeSkill, skillView } from './skills.js'
import { parseSlash } from './slash.js'
import { ERROR_COMMAND, skillFail } from './texts.js'

import type { HostContext, Logger } from '../host.js'
import type { SessionController } from '../session/controller.js'
import type { Core } from '../output/machine.js'
import type { Interactions } from '../interactions/index.js'

export interface InputControllerDeps {
  ctx: HostContext
  logger: Logger
  session: SessionController
  output: Pick<Core, 'inputBegin' | 'noteDirectWake' | 'clearDirectWake'
    | 'inputDeliveryFailed' | 'sendRealtime' | 'currentCtx'>
  interactions: Pick<Interactions, 'isActive' | 'handleInput'>
  presentation: { formatCtx: (used: number | undefined, window: number | undefined) => string }
}

export interface InputController {
  handleInput(text: string): Promise<void>
  close(): void
}

export function createInputController({ ctx, logger, session, output, interactions, presentation }: InputControllerDeps): InputController {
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
    ['session.setOutputInterval', session?.setOutputInterval],
    ['session.prefsSnapshot', session?.prefsSnapshot],
    ['session.setShowTools', session?.setShowTools],
    ['session.setShowToolsResult', session?.setShowToolsResult],
    ['session.setShowThinking', session?.setShowThinking],
    ['session.setShowCompactSummary', session?.setShowCompactSummary],
    ['session.setShowSubagentResult', session?.setShowSubagentResult],
    ['session.listRewind', session?.listRewind],
    ['session.rewind', session?.rewind],
    ['session.forkSession', session?.forkSession],
    ['session.treeList', session?.treeList],
    ['session.treeRewind', session?.treeRewind],
    ['output.inputBegin', output?.inputBegin],
    ['output.noteDirectWake', output?.noteDirectWake],
    ['output.clearDirectWake', output?.clearDirectWake],
    ['output.inputDeliveryFailed', output?.inputDeliveryFailed],
    ['output.sendRealtime', output?.sendRealtime],
    ['output.currentCtx', output?.currentCtx],
    ['interactions.isActive', interactions?.isActive],
    ['interactions.handleInput', interactions?.handleInput],
    ['presentation.formatCtx', presentation?.formatCtx],
  ]
  for (const [name, value] of required) {
    if (typeof value !== 'function') throw new Error(`createInputController: missing ${name}`)
  }

  let closed = false
  const closeAbort = new AbortController()

  function isMarkdown() {
    try {
      return session.prefsSnapshot()?.markdown === true
    } catch {
      return false
    }
  }

  /** raw = 原样发送；fence = markdown 下整体放进 text 代码块（/trees 树文本），plain 下与 raw 相同；
   *  其余回复在 markdown 下按空行分段（paragraphLines）。 */
  function reply(text: string, options: { raw?: boolean; fence?: boolean } = {}) {
    if (closed) return
    const value = !isMarkdown() || options.raw === true
      ? text
      : options.fence === true ? fenced(text, 'text') : paragraphLines(text)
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

  async function handleInput(text: string): Promise<void> {
    if (closed) return
    if (typeof text !== 'string') {
      logger.warn('[dsh-imi:input] non-string input ignored')
      return
    }
    if (text.trim() === '') return
    // 串行化与异常隔离由事件循环提供：loop 逐事件 await + catch（M4）。
    await handleOne(text)
  }

  async function handleOne(text: string): Promise<void> {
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
