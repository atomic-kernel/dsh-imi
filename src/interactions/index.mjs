// 审批/问卷交互模态：根 ctx 注册两个 waterfall answerer，单窗口 FIFO 队列。
// 零 DSH import：ctx/machine/getMainAgent/logger 全部注入（design.md，DECISIONS §7）。
//
// 接口（冻结）：
//   createInteractions({ ctx, machine, getMainAgent, logger })
//     -> { wire(), handleInput(text), isActive(), reset() }
//   - wire(): 自己注册 approval（所有 agent）与 user-questions（仅 mainAgent，其它 next）；
//     幂等，返回 disposer；foundation 构造后调用一次，shutdown 在 reset 之后调用 disposer。
//   - handleInput: 交互期为唯一输入入口；返回 true 表示已消费。
//   - reset: 静默结算当前+排队项、清队列；不调用 onInteractionEnd、不发气泡。
//   - machine 只用 onInteractionStart/isInteractionActive/onInteractionEnd/sendRealtime。
//
// 规则：一个 host 请求（审批/整批问卷）= 一个队列条目 = 一个 token；pump 是唯一提升器；
// 队列 end→start→prompt；提示 await sendRealtime 后做 token active 检查；取消用宿主可还原的
// UserQuestionError 形状（ASK_CANCELLED/ASK_ABORTED），审批 fail-closed = cancelled。

import {
  APPROVAL_ESC, APPROVAL_INVALID, QUESTION_CANCEL,
  formatApproval, formatQuestionPage, guidanceFor, questionBack,
} from './texts.mjs'
import { approvalAnswer, isEsc, parseQuestionAnswer, stripQuoteLines } from './parse.mjs'

const MACHINE_METHODS = [
  'onInteractionStart',
  'isInteractionActive',
  'onInteractionEnd',
  'sendRealtime',
]

function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 构造宿主可还原的 UserQuestionError 形状（零 DSH import）。
 * 宿主 `restoreUserQuestionError` 依赖 name='UserQuestionError' + message/code 字符串。
 * @param {'ASK_CANCELLED'|'ASK_ABORTED'} code
 * @returns {Error}
 */
function questionError(code) {
  const message = code === 'ASK_CANCELLED'
    ? 'the user cancelled ask_user_question'
    : 'ask_user_question was aborted before the user answered'
  const error = new Error(message)
  error.name = 'UserQuestionError'
  error.code = code
  return error
}

function resolveOutcome(value, confirm) {
  return confirm === undefined
    ? { kind: 'resolve', value }
    : { kind: 'resolve', value, confirm }
}

function rejectOutcome(error, confirm) {
  return confirm === undefined
    ? { kind: 'reject', error }
    : { kind: 'reject', error, confirm }
}

/**
 * 交互模态控制器。
 * @param {{ctx:object, machine:object, getMainAgent:()=>object|null, logger:object}} deps
 * @returns {{wire:()=>Function, handleInput:(text:string)=>Promise<boolean>,
 *   isActive:()=>boolean, reset:()=>void}}
 */
export function createInteractions({ ctx, machine, getMainAgent, logger } = {}) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new Error('createInteractions: missing ctx.on')
  }
  if (machine === null || typeof machine !== 'object') {
    throw new Error('createInteractions: missing machine')
  }
  for (const name of MACHINE_METHODS) {
    if (typeof machine[name] !== 'function') {
      throw new Error(`createInteractions: missing machine.${name}`)
    }
  }
  if (typeof getMainAgent !== 'function') {
    throw new Error('createInteractions: missing getMainAgent')
  }
  // DSH ctx.logger 是 callable LoggerService（typeof function）且带 .warn，不能只认 object。
  if (logger === null || logger === undefined || typeof logger.warn !== 'function') {
    throw new Error('createInteractions: missing logger.warn')
  }

  const state = {
    current: null, // Entry | null
    queue: [], // Entry[]
    pumping: false,
    epoch: 0, // reset 递增；在途异步续体用它失效
    wired: null, // disposer | null
    disposed: false,
  }

  function warn(label, error) {
    try {
      logger.warn(`[dsh-imi:interactions] ${label}: ${reasonOf(error)}`)
    } catch {
      // 日志失败不影响交互状态机。
    }
  }

  function schedulePump() {
    void pump().catch(error => warn('pump failed', error))
  }

  // ------------------------------------------------------------ 结算

  /**
   * fail-closed outcome 映射：
   * - 'fail' = 提示发送失败/token 失效（问卷 ASK_CANCELLED）；
   * - 'abort' = signal abort/reset（问卷 ASK_ABORTED）；
   * - 'error' = 内部未捕获异常（问卷 ASK_ABORTED，不伪造用户取消）；
   * 审批一律 resolve cancelled。
   * @param {object} entry
   * @param {'fail'|'abort'|'error'} kind
   */
  function outcomeFor(entry, kind) {
    if (entry.kind === 'approval') return resolveOutcome('cancelled')
    return rejectOutcome(questionError(kind === 'fail' ? 'ASK_CANCELLED' : 'ASK_ABORTED'))
  }

  /**
   * 唯一结算入口；顺序见 design §6.4：
   * 清 current/queue → detach abort → onInteractionEnd → resolve/reject → 终止确认 → pump。
   * @param {object} entry
   * @param {{kind:'resolve'|'reject', value?:any, error?:Error, confirm?:string}} outcome
   * @returns {boolean}
   */
  function settleEntry(entry, outcome) {
    if (entry.settled) return false
    entry.settled = true
    entry.phase = 'settled'

    if (state.current === entry) state.current = null
    else {
      const index = state.queue.indexOf(entry)
      if (index !== -1) state.queue.splice(index, 1)
    }

    if (entry.detachAbort !== null) {
      try {
        entry.detachAbort()
      } catch (error) {
        warn('detach abort failed', error)
      }
      entry.detachAbort = null
    }

    if (entry.token !== null) {
      const token = entry.token
      entry.token = null
      try {
        machine.onInteractionEnd(token)
      } catch (error) {
        warn('onInteractionEnd failed', error)
      }
    }

    if (outcome.kind === 'reject') entry.reject(outcome.error)
    else entry.resolve(outcome.value)

    if (outcome.confirm !== undefined) trySendTerminal(outcome.confirm)
    schedulePump()
    return true
  }

  /** 终止确认：settle 后直接入发送链；不 await、不 active 检查、失败不影响交互结果。 */
  function trySendTerminal(text) {
    try {
      const result = machine.sendRealtime(text)
      if (result !== null && typeof result === 'object' && typeof result.catch === 'function') {
        result.catch(() => {})
      }
    } catch (error) {
      warn('terminal send failed', error)
    }
  }

  // ------------------------------------------------------------ 出站

  /**
   * 非终止提示统一发送：await + gen + token active 检查；失效/竞态/失败按 design §5 处理。
   * @returns {Promise<'ok'|'settled'|'stale'|'failed'>}
   */
  async function sendBubble(entry, text) {
    const gen = ++entry.gen
    const epoch = state.epoch
    let ok = false
    try {
      ok = (await machine.sendRealtime(text)) === true
    } catch (error) {
      warn('sendRealtime threw', error)
    }

    if (entry.settled || epoch !== state.epoch) return 'settled'
    if (gen !== entry.gen) return 'stale'
    if (entry.token === null || !machine.isInteractionActive(entry.token)) {
      // entry 未结算但 token 已失效：交互不可继续，fail-closed，避免悬挂。
      warn('interaction token inactive before settle', new Error('inactive token'))
      settleEntry(entry, outcomeFor(entry, 'fail'))
      return 'failed'
    }
    if (!ok) {
      settleEntry(entry, outcomeFor(entry, 'fail'))
      return 'failed'
    }
    return 'ok'
  }

  // ------------------------------------------------------------ 队列

  function enqueue(entry) {
    const promise = new Promise((resolve, reject) => {
      entry.resolve = resolve
      entry.reject = reject
    })

    if (entry.req?.signal?.aborted) {
      entry.settled = true
      entry.phase = 'settled'
      if (entry.kind === 'approval') entry.resolve('cancelled')
      else entry.reject(questionError('ASK_ABORTED'))
      return promise
    }

    attachAbort(entry)
    state.queue.push(entry)
    schedulePump()
    return promise
  }

  function attachAbort(entry) {
    const signal = entry.req?.signal
    if (signal === undefined || signal === null) return
    const onAbort = () => settleEntry(entry, outcomeFor(entry, 'abort'))
    signal.addEventListener('abort', onAbort, { once: true })
    entry.detachAbort = () => signal.removeEventListener('abort', onAbort)
  }

  function makeApprovalEntry(request) {
    return {
      kind: 'approval',
      phase: 'queued',
      settled: false,
      token: null,
      gen: 0,
      detachAbort: null,
      resolve: null,
      reject: null,
      req: request,
      questions: null,
      pageIndex: 0,
      answers: null,
    }
  }

  function makeQuestionEntry(request, questions) {
    return {
      kind: 'question',
      phase: 'queued',
      settled: false,
      token: null,
      gen: 0,
      detachAbort: null,
      resolve: null,
      reject: null,
      req: request,
      questions,
      pageIndex: 0,
      answers: Array(questions.length).fill(undefined),
    }
  }

  /** pump：唯一提升器；current===null 时按 FIFO 提升一项并发送首个提示。 */
  async function pump() {
    if (state.pumping) return
    state.pumping = true
    try {
      while (state.current === null && state.queue.length > 0) {
        const entry = state.queue.shift()
        if (entry.settled) continue
        try {
          if (state.disposed) {
            settleEntry(entry, outcomeFor(entry, 'abort'))
            continue
          }
          state.current = entry
          entry.phase = 'active'
          entry.token = machine.onInteractionStart() // 先 token：开始会 flush FIFO 并进 0
          await sendBubble(entry, promptOf(entry))
          if (entry.settled) continue // 结算过：current 已清，推进下一项
          if (state.current !== entry) continue // 身份防御
          return // 等待答案；发送失败/失效已在 sendBubble 内结算
        } catch (error) {
          // onInteractionStart/promptOf/isInteractionActive 等异常也不悬挂 host promise。
          warn('pump item failed', error)
          if (!entry.settled) settleEntry(entry, outcomeFor(entry, 'error'))
        }
      }
    } finally {
      state.pumping = false
    }
  }

  function promptOf(entry) {
    return entry.kind === 'approval'
      ? formatApproval(entry.req)
      : formatQuestionPage(
        entry.questions[entry.pageIndex],
        entry.pageIndex,
        entry.questions.length,
      )
  }

  // ------------------------------------------------------------ 输入

  async function handleInput(text) {
    const entry = state.current
    if (entry === null || entry.settled) return false
    try {
      const body = stripQuoteLines(text)
      if (entry.kind === 'approval') return await onApprovalInput(entry, body)
      return await onQuestionInput(entry, body)
    } catch (error) {
      // 防御：已消费该输入，避免答案漏成普通消息；当前项按 fail-closed 结算。
      warn('input handling failed', error)
      if (!entry.settled) settleEntry(entry, outcomeFor(entry, 'error'))
      return true
    }
  }

  async function onApprovalInput(entry, body) {
    if (isEsc(body)) {
      settleEntry(entry, resolveOutcome('rejected', APPROVAL_ESC))
      return true
    }
    const value = approvalAnswer(body)
    if (value !== null) {
      settleEntry(entry, resolveOutcome(value))
      return true
    }
    if (await sendBubble(entry, APPROVAL_INVALID) !== 'ok') return true
    await sendBubble(entry, formatApproval(entry.req))
    return true
  }

  async function onQuestionInput(entry, body) {
    if (body === '') return invalidQuestion(entry)
    if (isEsc(body)) return escapeQuestion(entry)

    const question = entry.questions[entry.pageIndex]
    const parsed = parseQuestionAnswer(body, question)
    if (parsed === null) return invalidQuestion(entry)

    entry.answers[entry.pageIndex] = parsed.kind === 'index'
      ? { id: question.id, selected: parsed.labels.slice() }
      : { id: question.id, selected: [], custom: parsed.custom }

    if (entry.pageIndex + 1 < entry.questions.length) {
      entry.pageIndex += 1
      await sendBubble(entry, promptOf(entry))
      return true
    }

    if (entry.answers.some(answer => answer === undefined)) {
      warn('final answers have holes', new Error('missing answer'))
      settleEntry(entry, rejectOutcome(questionError('ASK_ABORTED')))
      return true
    }
    settleEntry(entry, resolveOutcome({ answers: entry.answers.slice() }))
    return true
  }

  async function invalidQuestion(entry) {
    await sendBubble(entry, guidanceFor(entry.questions[entry.pageIndex], entry.pageIndex === 0))
    return true
  }

  async function escapeQuestion(entry) {
    if (entry.pageIndex === 0) {
      settleEntry(entry, rejectOutcome(questionError('ASK_CANCELLED'), QUESTION_CANCEL))
      return true
    }
    entry.pageIndex -= 1
    entry.answers[entry.pageIndex] = undefined // 清空上一页原答案
    if (await sendBubble(entry, questionBack(entry.pageIndex + 1)) !== 'ok') return true
    await sendBubble(entry, promptOf(entry))
    return true
  }

  // ------------------------------------------------------------ host waterfall

  function safeMainAgent() {
    try {
      return getMainAgent() ?? null
    } catch (error) {
      warn('getMainAgent failed', error)
      return null
    }
  }

  function onApprovalRequest(request) {
    if (state.disposed) return Promise.resolve('cancelled')
    try {
      if (request?.signal?.aborted) return Promise.resolve('cancelled')
      return enqueue(makeApprovalEntry(request))
    } catch (error) {
      warn('approval request failed', error)
      return Promise.resolve('cancelled')
    }
  }

  function onQuestionRequest(request, next) {
    if (state.disposed) return Promise.reject(questionError('ASK_ABORTED'))
    const mainAgent = safeMainAgent()
    if (mainAgent === null || request?.agent !== mainAgent) return next()
    try {
      if (request?.signal?.aborted) return Promise.reject(questionError('ASK_ABORTED'))
      const questions = Array.isArray(request?.questions) ? request.questions : []
      if (questions.length === 0) return Promise.reject(questionError('ASK_ABORTED'))
      return enqueue(makeQuestionEntry(request, questions))
    } catch (error) {
      warn('question request failed', error)
      return Promise.reject(questionError('ASK_ABORTED'))
    }
  }

  // ------------------------------------------------------------ wire / reset

  function wire() {
    if (state.wired !== null) return state.wired
    state.disposed = false
    const disposeApproval = ctx.on('approval/request', onApprovalRequest)
    let disposeQuestions
    try {
      disposeQuestions = ctx.on('user-questions/request', onQuestionRequest)
    } catch (error) {
      try {
        disposeApproval()
      } catch (cleanupError) {
        warn('first disposer failed', cleanupError)
      }
      state.wired = null
      throw error
    }

    const disposer = () => {
      if (state.wired === null) return
      state.wired = null
      state.disposed = true
      try {
        disposeApproval()
      } catch (error) {
        warn('approval disposer failed', error)
      }
      try {
        disposeQuestions()
      } catch (error) {
        warn('question disposer failed', error)
      }
    }
    state.wired = disposer
    return disposer
  }

  /** reset：静默结算当前+排队项、清队列；不 end token、不发气泡、不启动下一项。 */
  function reset() {
    state.epoch += 1
    const entries = []
    if (state.current !== null) entries.push(state.current)
    for (const entry of state.queue) entries.push(entry)
    state.current = null
    state.queue.length = 0

    for (const entry of entries) {
      if (entry.settled) continue
      entry.settled = true
      entry.phase = 'settled'
      if (entry.detachAbort !== null) {
        try {
          entry.detachAbort()
        } catch (error) {
          warn('detach abort failed', error)
        }
        entry.detachAbort = null
      }
      entry.token = null // output 已 reset/close 清 token；这里不调用 onInteractionEnd
      if (entry.kind === 'approval') entry.resolve('cancelled')
      else entry.reject(questionError('ASK_ABORTED'))
    }
  }

  function isActive() {
    return state.current !== null || state.queue.length > 0
  }

  return { wire, handleInput, isActive, reset }
}
