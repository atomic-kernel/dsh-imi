// input 模块入口（design §2–§4；媒体路由 media.md §4.2）。分流、close；依赖全部注入。
// 串行化由事件循环的逐 inbound dispatch 保证（M4：tail 链删除）；异常隔离
// 上收到 loop 的逐事件 catch。零 DSH import；UserMessage 由 delivery 构造。
//
// 分流（每条入站 = 一个气泡 bubble + 可选引用 quote，两者都满足「不出现连续 text」不变量，
// 核心不检查、不合并）：
//   0) 交互模态（审批 / 问卷）：只看 bubble、无视 quote；正文为空静默丢弃；不是「恰好一个 text」→ 无效答案；媒体不入库。
//   1) 命令：bubble[0] 是 text 且命中已注册命令才算；命令无视 quote；带媒体时只有 /pending add 放行
//      （它是投递路径：admission → deliverQueued）。其它命令带附件回错误、不执行。
//   2) 投递：admitBubble（quote 的媒体一并入库，内部已 unlink 暂存文件；正文为空时引用不加 `> `、原样投递）→ deliverMessage；
//      admission 是 await，inputBegin / noteUser / 零间隔都在它之后。

import { fenced, hasVisibleParts, paragraphLines, textPart } from '../output/format.js'
import { DISCARD_TEXT } from '../output/texts.js'
import { textBubble, type Bubble } from '../backends.js'
import { createCommands } from './commands.js'
import { createCompact } from './compact.js'
import { deliverMessage, deliverQueued } from './delivery.js'
import { admitBubble, queuedMeta } from './media.js'
import { parsePendingArgs, parseSlash } from './slash.js'
import type { Stage } from './stage.js'
import { ERROR_ATTACHMENT, ERROR_COMMAND, attachmentFailed } from './texts.js'

import type { HostContext, Logger } from '../host.js'
import type { SessionController } from '../session/controller.js'
import type { Core } from '../output/machine.js'
import type { QueuedMeta } from '../output/delivery.js'
import type { Interactions } from '../interactions/index.js'
import type { CuaController } from '../cua.js'

export interface InputControllerDeps {
  ctx: HostContext
  logger: Logger
  session: SessionController
  output: Pick<Core, 'inputBegin' | 'noteDirectWake' | 'clearDirectWake'
    | 'inputDeliveryFailed' | 'sendRealtime' | 'currentCtx' | 'pendingList' | 'removePending'>
  interactions: Pick<Interactions, 'isActive' | 'handleInput'>
  presentation: { formatCtx: (used: number | undefined, window: number | undefined) => string }
  /** 入站暂存文件的删除（lifecycle 的 stage 提供）：非投递路径、命令 / 答案无视的 quote 都经此删。 */
  discardStaged: Stage['discardStaged']
  /** `/cua` 的状态与开关。 */
  cua: Pick<CuaController, 'status' | 'set'>
}

export interface InputController {
  /** 两参必填，`[]` 表示空；两者都没有可见部件是合同违规，warn + 丢弃。 */
  handleInput(bubble: Bubble, quote: Bubble): Promise<void>
  close(): void
}

/** 「恰好一个 text 部件、没有媒体」时的正文；否则 undefined（命令与交互答案的合法性判据）。 */
function singletonText(bubble: Bubble): string | undefined {
  const head = bubble[0]
  return bubble.length === 1 && head !== undefined && head.type === 'text' ? head.text : undefined
}

/** 唯一允许带附件的命令：/pending add（其它 /pending 子命令带媒体按普通命令处理，回错误）。 */
function isPendingAdd(parsed: { name: string; rawInput: string }): boolean {
  return parsed.name === 'pending' && parsePendingArgs(parsed.rawInput.trim())?.kind === 'add'
}

export function createInputController({ ctx, logger, session, output, interactions, presentation, discardStaged, cua }: InputControllerDeps): InputController {
  const required = [
    ['ctx.commands.execute', ctx?.commands?.execute],
    ['ctx.skills.list', ctx?.skills?.list],
    ['ctx.attachments.saveImage', ctx?.attachments?.saveImage],
    ['ctx.attachments.saveFileStream', ctx?.attachments?.saveFileStream],
    ['ctx.attachments.imageHostPath', ctx?.attachments?.imageHostPath],
    ['logger.warn', logger?.warn],
    ['session.currentAgent', session?.currentAgent],
    ['session.isRunning', session?.isRunning],
    ['session.inTurn', session?.inTurn],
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
    ['output.pendingList', output?.pendingList],
    ['output.removePending', output?.removePending],
    ['interactions.isActive', interactions?.isActive],
    ['interactions.handleInput', interactions?.handleInput],
    ['presentation.formatCtx', presentation?.formatCtx],
    ['discardStaged', discardStaged],
    ['cua.status', cua?.status],
    ['cua.set', cua?.set],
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
   *  其余回复在 markdown 下按空行分段（paragraphLines）。气泡（/pending list 出图）只对每个 text 部件分段。
   *  lead = 字符串正文前的固定引导行（输入框编辑气泡）：markdown 下与正文空行分隔（渲染成两段）、
   *  plain 单换行；不改变正文成形（raw 原样、不进代码块）。 */
  function reply(text: string | Bubble, options: { raw?: boolean; fence?: boolean; lead?: string } = {}) {
    if (closed) return
    const markdown = isMarkdown() && options.raw !== true
    const lead = options.lead === undefined ? '' : `${options.lead}${isMarkdown() ? '\n\n' : '\n'}`
    const bubble = typeof text === 'string'
      ? textBubble(`${lead}${!markdown ? text : options.fence === true ? fenced(text, 'text') : paragraphLines(text)}`)
      : markdown ? text.map(part => (part.type === 'text' ? textPart(paragraphLines(part.text)) : part)) : text
    try {
      void Promise.resolve(output.sendRealtime(bubble)).catch(() => {})
    } catch (error) {
      logger.warn('[dsh-imi:input] sendRealtime failed: %o', error)
    }
  }

  // 普通投递与 /pending 排队投递共用同一份依赖（同一 closed 视图）。
  const deliveryDeps = { session, output, logger, isClosed: () => closed }
  const compact = createCompact({ ctx, session, output, reply, isClosed: () => closed, logger })
  const commands = createCommands({
    ctx,
    session,
    output,
    compact,
    presentation,
    closeSignal: closeAbort.signal,
    deliverQueued: async (bubble, text) => {
      // /pending add 带附件（media.md §4.5）：正文 = 命令里的文字，非 text 部件是排队消息的媒体，一起入库
      // （不取 bubble.slice(1)：交错平台上媒体之后可能还有 text 部件，那不是正文）。
      const admitted = await admitBubble(ctx.attachments, [], [{ type: 'text', text }, ...bubble.filter(part => part.type !== 'text')], logger)
      if (closed) return false
      // 门禁在 admission 前检查过，这里不复查；agent 没了按同步投递失败处理（machine 不会发 [INFO]，这里回）。
      if (session.currentAgent() === null) {
        reply(DISCARD_TEXT)
        return false
      }
      const meta: QueuedMeta = queuedMeta(ctx.attachments, text, admitted.content)
      const ok = deliverQueued(deliveryDeps, admitted.content, meta)
      if (admitted.failed > 0) reply(attachmentFailed(admitted.failed))
      return ok
    },
    reply,
    isClosed: () => closed,
    logger,
    cua,
  })

  async function handleInput(bubble: Bubble, quote: Bubble): Promise<void> {
    if (closed) return
    // 正文没有可见部件（只 @bot + 引用）时规范化为 []：下游只用 bubble.length === 0 判定「正文为空」
    // （admitBubble 据此不给引用加 `> `）。此时 bubble 里只有空白 text，没有暂存文件可丢。
    const body = hasVisibleParts(bubble) ? bubble : []
    // 合同违规：正文与引用都没有可见部件。warn 后丢弃，暂存文件一并删掉。
    if (body.length === 0 && !hasVisibleParts(quote)) {
      logger.warn('[dsh-imi:input] empty bubble and quote; ignored')
      discardStaged(bubble, quote)
      return
    }
    // 串行化与异常隔离由事件循环提供：loop 逐事件 await + catch（M4）。
    await handleOne(body, quote)
  }

  async function handleOne(bubble: Bubble, quote: Bubble): Promise<void> {
    // 0) 交互模态（含排队项）优先；返回 false 也只 log 且停止分流。
    if (interactions.isActive()) {
      // 只看 bubble、无视 quote；带媒体或多段文字 → 无效答案（''，审批重发提示 / 问卷回指导）；两个气泡的媒体都不入库。
      discardStaged(bubble, quote)
      // 正文为空（只 @bot + 引用）没有答案可言：静默丢弃，不当无效答案。
      if (bubble.length === 0) return
      const answer = singletonText(bubble) ?? ''
      let consumed = false
      try {
        consumed = await interactions.handleInput(answer)
      } catch (error) {
        logger.warn('[dsh-imi:input] interaction failed: %o', error)
        reply(ERROR_COMMAND)
        return
      }
      if (consumed !== true) logger.warn('[dsh-imi:input] interaction active but input not consumed')
      return
    }

    // 1) 命令：只有 bubble[0] 是 text 且命中已注册命令才算（[{image},{text:'/status'}] 是普通消息）。
    const head = bubble[0]
    const parsed = head !== undefined && head.type === 'text' ? parseSlash(head.text) : null
    if (parsed !== null && commands.has(parsed.name)) {
      const plain = singletonText(bubble) !== undefined
      if (!plain && !isPendingAdd(parsed)) {
        discardStaged(bubble, quote)
        reply(ERROR_ATTACHMENT)
        return
      }
      discardStaged(quote) // 命令无视 quote：引用的暂存文件删
      // run 返回 true = 气泡已交接（/pending add 的媒体已入库）；门禁 / 用法拒绝返回 undefined → 附件丢弃，handler 已回自己的文案。
      const handed = await commands.run(parsed, bubble)
      if (!plain && handed !== true) discardStaged(bubble)
      return
    }

    // 2) 投递：admitBubble 内部已 unlink 每个 path 部件；failed > 0 另回一条提示（实时、无 footer）。
    const admitted = await admitBubble(ctx.attachments, quote, bubble, logger)
    await deliverMessage(deliveryDeps, admitted.content)
    if (admitted.failed > 0) reply(attachmentFailed(admitted.failed))
  }

  function close() {
    if (closed) return
    closed = true
    compact.close()
    closeAbort.abort()
  }

  return { handleInput, close }
}
