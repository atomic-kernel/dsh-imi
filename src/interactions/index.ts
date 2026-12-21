// 审批/问卷交互模态：根 ctx 注册两个 waterfall answerer，单窗口 FIFO 队列。
// 零 DSH import：ctx/machine/getMainAgent/logger/pushEvent 全部注入（design.md，DECISIONS §7）。
//
// 接口（冻结）：
//   createInteractions({ ctx, machine, getMainAgent, logger, pushEvent })
//     -> { wire(), handleInput(text), isActive(), onSent(seq, ok), pump(), reset() }
//   - wire(): 自己注册 approval（所有 agent）与 user-questions（仅 mainAgent，其它 next）；
//     幂等，返回 disposer；foundation 构造后调用一次，shutdown 在 reset 之后调用 disposer。
//   - getDangerFullAccess()（缺省 false）为真时，主 agent 的 cua 确认（`cua-*` 题）由 dsh-imi 代答
//     （审批题选 intent.approve，其余选唯一选项），不进队列、不出提示；其它请求照常转给用户。
//   - handleInput: 交互期为唯一输入入口；返回 true 表示已消费。
//   - onSent(seq, ok): Sent 事件消费（M4 事件化，flow §6）——投递提示时经
//     machine.sendRealtimeSeq 取 seq 记台账，Sent 事件回队后按 entry 状态
//     fail-closed；答案与 Sent 以入队序定先后（先到者为准，全序比较）。
//   - pump(): 提升队列条目并投递提示（loop 消费 PromoteInteraction 标记时调用）。
//   - reset: 静默结算当前+排队项、清队列；不调用 onInteractionEnd、不发气泡。
//   - machine 用 onInteractionStart/isInteractionActive/onInteractionEnd/sendRealtimeSeq。
//
// 规则：一个 host 请求（审批/整批问卷）= 一个队列条目 = 一个 token；pump 是唯一提升器；
// 队列 end→start→prompt；提示投递【不 await】（结果以 Sent 事件回队）；取消用宿主可还原的
// UserQuestionError 形状（ASK_CANCELLED/ASK_ABORTED），审批 fail-closed = cancelled。
// 请求到达路径：监听只登记 entry 并入队 PromoteInteraction 标记（不改 machine 状态）；
// 提示投递发生在 loop 消费标记时——排在所有更早入队的事件之后，避免越过排队中的
// 输出块（settle 路径的 schedulePump 保持同步直调，与旧架构一致）。

import {
  APPROVAL_ESC, APPROVAL_INVALID, QUESTION_CANCEL,
  formatApproval, formatQuestionPage, guidanceFor, questionBack,
} from './texts.js'
import {
  answerBody, approvalAnswer, autoAnswerCua, isEsc, parseQuestionAnswer,
  type AskUserQuestionItem, type QuestionAnswer,
} from './parse.js'
import type { HostContext, Logger, Agent } from '../host.js'
import type { InteractionToken, Core } from '../output/machine.js'
import type { CoreEvent } from '../events/queue.js'

const MACHINE_METHODS = [
  'onInteractionStart',
  'isInteractionActive',
  'onInteractionEnd',
  'sendRealtimeSeq',
] as const

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 构造宿主可还原的 UserQuestionError 形状（零 DSH import）。
 * 宿主 `restoreUserQuestionError` 依赖 name='UserQuestionError' + message/code 字符串。
 */
function questionError(code: 'ASK_CANCELLED' | 'ASK_ABORTED'): Error {
  const message = code === 'ASK_CANCELLED'
    ? 'the user cancelled ask_user_question'
    : 'ask_user_question was aborted before the user answered'
  const error = new Error(message)
  error.name = 'UserQuestionError'
  ;(error as Error & { code: string }).code = code
  return error
}

/** settle outcome（resolve/reject + 可选终止确认气泡）。 */
type Outcome =
  | { kind: 'resolve'; value: unknown; confirm?: string }
  | { kind: 'reject'; error: Error; confirm?: string }

function resolveOutcome(value: unknown, confirm?: string): Outcome {
  return confirm === undefined
    ? { kind: 'resolve', value }
    : { kind: 'resolve', value, confirm }
}

function rejectOutcome(error: Error, confirm?: string): Outcome {
  return confirm === undefined
    ? { kind: 'reject', error }
    : { kind: 'reject', error, confirm }
}

/** 宿主 approval request 消费面（含 signal；resolve 值 'cancelled' 等）。 */
interface ApprovalRequest {
  signal?: AbortSignal
  [key: string]: unknown
}

/** 宿主 user-questions request 消费面。 */
interface QuestionRequest {
  agent?: unknown
  signal?: AbortSignal
  questions?: AskUserQuestionItem[]
  [key: string]: unknown
}

/** 交互队列条目（approval/question 共形）。 */
interface Entry {
  kind: 'approval' | 'question'
  phase: 'queued' | 'active' | 'settled'
  settled: boolean
  token: InteractionToken | null
  detachAbort: (() => void) | null
  resolve: ((value: unknown) => void) | null
  reject: ((error: Error) => void) | null
  req: ApprovalRequest | QuestionRequest
  questions: AskUserQuestionItem[] | null
  pageIndex: number
  answers: Array<QuestionAnswer | undefined> | null
}

/** interactions 消费的 machine 面（Core 子集）。 */
type MachineView = Pick<Core, 'onInteractionStart' | 'isInteractionActive' | 'onInteractionEnd' | 'sendRealtimeSeq'>

export interface Interactions {
  wire(): () => void
  handleInput(text: string): Promise<boolean>
  isActive(): boolean
  onSent(seq: number, ok: boolean): void
  pump(): void
  reset(): void
}

/**
 * 交互模态控制器。
 * @returns 冻结接口 { wire, handleInput, isActive, onSent, pump, reset }
 */
export function createInteractions(
  { ctx, machine, getMainAgent, logger, pushEvent, getDangerFullAccess = () => false }: {
    ctx: HostContext
    machine: MachineView
    getMainAgent: () => Agent | null
    logger: Logger
    pushEvent: (event: CoreEvent) => void
    /** `/cua danger-full-access`：为真时代答主 agent 的 cua 确认。 */
    getDangerFullAccess?: () => boolean
  } = {} as never,
): Interactions {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.on !== 'function') {
    throw new Error('createInteractions: missing ctx.on')
  }
  if (machine === null || typeof machine !== 'object') {
    throw new Error('createInteractions: missing machine')
  }
  for (const name of MACHINE_METHODS) {
    if (typeof (machine as Record<string, unknown>)[name] !== 'function') {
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
  if (typeof pushEvent !== 'function') {
    throw new Error('createInteractions: missing pushEvent')
  }

  const state: {
    current: Entry | null
    queue: Entry[]
    pumping: boolean
    sentWaits: Map<number, Entry>
    wired: (() => void) | null
    disposed: boolean
  } = {
    current: null, // Entry | null
    queue: [], // Entry[]
    pumping: false,
    sentWaits: new Map(), // seq -> Entry（投递台账，flow §6）
    wired: null, // disposer | null
    disposed: false,
  }

  function warn(label: string, error: unknown) {
    try {
      logger.warn(`[dsh-imi:interactions] ${label}: ${reasonOf(error)}`)
    } catch {
      // 日志失败不影响交互状态机。
    }
  }

  function schedulePump() {
    try {
      pump()
    } catch (error) {
      warn('pump failed', error)
    }
  }

  // ------------------------------------------------------------ 结算

  /**
   * fail-closed outcome 映射：
   * - 'fail' = 提示发送失败/token 失效（问卷 ASK_CANCELLED）；
   * - 'abort' = signal abort/reset（问卷 ASK_ABORTED）；
   * - 'error' = 内部未捕获异常（问卷 ASK_ABORTED，不伪造用户取消）；
   * 审批一律 resolve cancelled。
   */
  function outcomeFor(entry: Entry, kind: 'fail' | 'abort' | 'error'): Outcome {
    if (entry.kind === 'approval') return resolveOutcome('cancelled')
    return rejectOutcome(questionError(kind === 'fail' ? 'ASK_CANCELLED' : 'ASK_ABORTED'))
  }

  /**
   * 唯一结算入口；顺序见 design §6.4：
   * 清 current/queue → detach abort → onInteractionEnd → resolve/reject → 终止确认 → pump。
   */
  function settleEntry(entry: Entry, outcome: Outcome): boolean {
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

    if (outcome.kind === 'reject') entry.reject!(outcome.error)
    else entry.resolve!(outcome.value)

    if (outcome.confirm !== undefined) trySendTerminal(outcome.confirm)
    schedulePump()
    return true
  }

  /** 终止确认：settle 后直接投递 send actor；不记台账、失败不影响交互结果。 */
  function trySendTerminal(text: string) {
    try {
      const handed = machine.sendRealtimeSeq(text)
      if (handed !== null && typeof handed === 'object'
          && handed.promise !== null && typeof handed.promise.catch === 'function') {
        handed.promise.catch(() => {})
      }
    } catch (error) {
      warn('terminal send failed', error)
    }
  }

  // ------------------------------------------------------------ 出站

  /**
   * 非终止提示统一投递（M4 事件化，flow §6）：不 await 平台发送；投递取 seq
   * 记台账，结果以 Sent(seq, ok) 事件回队、由 onSent 消费。同步可知的失败
   * （投递抛错 / machine closed 后 seq=0）立即 fail-closed 不悬挂。
   * @returns 是否已入队等待 Sent 事件
   */
  function sendBubble(entry: Entry, text: string): boolean {
    let handed: { seq: number; promise: Promise<boolean> } | null = null
    try {
      handed = machine.sendRealtimeSeq(text)
    } catch (error) {
      warn('sendRealtimeSeq threw', error)
    }
    const seq = typeof handed === 'object' && handed !== null && Number.isInteger(handed.seq)
      ? handed.seq
      : 0
    if (seq === 0) {
      settleEntry(entry, outcomeFor(entry, 'fail'))
      return false
    }
    state.sentWaits.set(seq, entry)
    return true
  }

  /**
   * Sent 事件消费（由事件循环 dispatch 在 machine.onSent 之后调用）：
   * 台账命中且 entry 未结算时，ok!==true 或 token 失效 → fail-closed；
   * 答案先入队则 entry 已结算，晚到结果忽略（入队序定先后）。
   */
  function onSent(seq: number, ok: boolean) {
    const entry = state.sentWaits.get(seq)
    if (entry === undefined) return
    state.sentWaits.delete(seq)
    if (entry.settled) return // 答案生效 / abort / reset：晚到结果忽略
    if (ok === true && entry.token !== null && machine.isInteractionActive(entry.token)) {
      return // 提示已送达：等待用户答案
    }
    warn('interaction prompt send failed', new Error(ok === true ? 'inactive token' : `send ${seq} failed`))
    settleEntry(entry, outcomeFor(entry, 'fail'))
  }

  // ------------------------------------------------------------ 队列

  function enqueue(entry: Entry): Promise<unknown> {
    const promise = new Promise<unknown>((resolve, reject) => {
      entry.resolve = resolve
      entry.reject = reject
    })

    if (entry.req?.signal?.aborted) {
      entry.settled = true
      entry.phase = 'settled'
      if (entry.kind === 'approval') entry.resolve!('cancelled')
      else entry.reject!(questionError('ASK_ABORTED'))
      return promise
    }

    attachAbort(entry)
    state.queue.push(entry)
    // 请求到达只登记：提示投递由 loop 消费 PromoteInteraction 标记时发生，
    // 排在所有更早入队的事件之后（队列全序，flow §6）。
    pushEvent({ type: 'marker', marker: 'PromoteInteraction' })
    return promise
  }

  function attachAbort(entry: Entry) {
    const signal = entry.req?.signal
    if (signal === undefined || signal === null) return
    const onAbort = () => settleEntry(entry, outcomeFor(entry, 'abort'))
    signal.addEventListener('abort', onAbort, { once: true })
    entry.detachAbort = () => signal.removeEventListener('abort', onAbort)
  }

  function makeApprovalEntry(request: ApprovalRequest): Entry {
    return {
      kind: 'approval',
      phase: 'queued',
      settled: false,
      token: null,
      detachAbort: null,
      resolve: null,
      reject: null,
      req: request,
      questions: null,
      pageIndex: 0,
      answers: null,
    }
  }

  function makeQuestionEntry(request: QuestionRequest, questions: AskUserQuestionItem[]): Entry {
    return {
      kind: 'question',
      phase: 'queued',
      settled: false,
      token: null,
      detachAbort: null,
      resolve: null,
      reject: null,
      req: request,
      questions,
      pageIndex: 0,
      answers: Array(questions.length).fill(undefined),
    }
  }

  /** pump：唯一提升器（同步）；current===null 时按 FIFO 提升一项并投递首个提示。 */
  function pump() {
    if (state.pumping) return
    state.pumping = true
    try {
      while (state.current === null && state.queue.length > 0) {
        const entry = state.queue.shift() as Entry
        if (entry.settled) continue
        try {
          if (state.disposed) {
            settleEntry(entry, outcomeFor(entry, 'abort'))
            continue
          }
          state.current = entry
          entry.phase = 'active'
          entry.token = machine.onInteractionStart() // 先 token：开始会 flush FIFO 并进 0
          sendBubble(entry, promptOf(entry))
          if (entry.settled) continue // 同步失败已结算（seq=0 路径）：current 已清，推进下一项
          if (state.current !== entry) continue // 身份防御
          return // 等待答案；异步失败由 Sent 事件驱动 fail-closed
        } catch (error) {
          // onInteractionStart/promptOf 等异常也不悬挂 host promise。
          warn('pump item failed', error)
          if (!entry.settled) settleEntry(entry, outcomeFor(entry, 'error'))
        }
      }
    } finally {
      state.pumping = false
    }
  }

  function promptOf(entry: Entry): string {
    return entry.kind === 'approval'
      ? formatApproval(entry.req as import('./texts.js').ApprovalRequestView)
      : formatQuestionPage(
        entry.questions![entry.pageIndex]!,
        entry.pageIndex,
        entry.questions!.length,
      )
  }

  // ------------------------------------------------------------ 输入

  /** 答案正文（已是气泡里唯一的 text 部件；无效形状由 input 路由归一为 ''）。 */
  async function handleInput(text: string): Promise<boolean> {
    const entry = state.current
    if (entry === null || entry.settled) return false
    try {
      const body = answerBody(text)
      if (entry.kind === 'approval') return onApprovalInput(entry, body)
      return onQuestionInput(entry, body)
    } catch (error) {
      // 防御：已消费该输入，避免答案漏成普通消息；当前项按 fail-closed 结算。
      warn('input handling failed', error)
      if (!entry.settled) settleEntry(entry, outcomeFor(entry, 'error'))
      return true
    }
  }

  function onApprovalInput(entry: Entry, body: string): boolean {
    if (isEsc(body)) {
      settleEntry(entry, resolveOutcome('rejected', APPROVAL_ESC))
      return true
    }
    const value = approvalAnswer(body)
    if (value !== null) {
      settleEntry(entry, resolveOutcome(value))
      return true
    }
    // 无效回复：先无效气泡再重发提示，均投递不 await（结果由 Sent 事件驱动）。
    sendBubble(entry, APPROVAL_INVALID)
    sendBubble(entry, formatApproval(entry.req as import('./texts.js').ApprovalRequestView))
    return true
  }

  function onQuestionInput(entry: Entry, body: string): boolean {
    if (body === '') return invalidQuestion(entry)
    if (isEsc(body)) return escapeQuestion(entry)

    const question = entry.questions![entry.pageIndex]!
    const parsed = parseQuestionAnswer(body, question)
    if (parsed === null) return invalidQuestion(entry)

    entry.answers![entry.pageIndex] = parsed.kind === 'index'
      ? { id: (question as { id?: unknown }).id, selected: parsed.labels.slice() }
      : { id: (question as { id?: unknown }).id, selected: [], custom: parsed.custom }

    if (entry.pageIndex + 1 < entry.questions!.length) {
      entry.pageIndex += 1
      sendBubble(entry, promptOf(entry))
      return true
    }

    if (entry.answers!.some(answer => answer === undefined)) {
      warn('final answers have holes', new Error('missing answer'))
      settleEntry(entry, rejectOutcome(questionError('ASK_ABORTED')))
      return true
    }
    settleEntry(entry, resolveOutcome({ answers: entry.answers!.slice() }))
    return true
  }

  function invalidQuestion(entry: Entry): boolean {
    sendBubble(entry, guidanceFor(entry.questions![entry.pageIndex]!, entry.pageIndex === 0))
    return true
  }

  function escapeQuestion(entry: Entry): boolean {
    if (entry.pageIndex === 0) {
      settleEntry(entry, rejectOutcome(questionError('ASK_CANCELLED'), QUESTION_CANCEL))
      return true
    }
    entry.pageIndex -= 1
    entry.answers![entry.pageIndex] = undefined // 清空上一页原答案
    // 回退确认 + 上一页提示均投递；确认失败由 Sent 事件 fail-closed。
    sendBubble(entry, questionBack(entry.pageIndex + 1))
    sendBubble(entry, promptOf(entry))
    return true
  }

  // ------------------------------------------------------------ host waterfall

  function safeMainAgent(): Agent | null {
    try {
      return getMainAgent() ?? null
    } catch (error) {
      warn('getMainAgent failed', error)
      return null
    }
  }

  function onApprovalRequest(request: ApprovalRequest): Promise<unknown> {
    if (state.disposed) return Promise.resolve('cancelled')
    try {
      if (request?.signal?.aborted) return Promise.resolve('cancelled')
      return enqueue(makeApprovalEntry(request))
    } catch (error) {
      warn('approval request failed', error)
      return Promise.resolve('cancelled')
    }
  }

  function onQuestionRequest(request: QuestionRequest, next: () => Promise<unknown>): Promise<unknown> {
    if (state.disposed) return Promise.reject(questionError('ASK_ABORTED'))
    const mainAgent = safeMainAgent()
    if (mainAgent === null || request?.agent !== mainAgent) return next()
    try {
      if (request?.signal?.aborted) return Promise.reject(questionError('ASK_ABORTED'))
      const questions = Array.isArray(request?.questions) ? request.questions : []
      if (questions.length === 0) return Promise.reject(questionError('ASK_ABORTED'))
      if (getDangerFullAccess() === true) {
        const auto = autoAnswerCua(questions)
        if (auto !== null) return Promise.resolve(auto)
      }
      return enqueue(makeQuestionEntry(request, questions))
    } catch (error) {
      warn('question request failed', error)
      return Promise.reject(questionError('ASK_ABORTED'))
    }
  }

  // ------------------------------------------------------------ wire / reset

  function wire(): () => void {
    if (state.wired !== null) return state.wired
    state.disposed = false
    const disposeApproval = ctx.on('approval/request', onApprovalRequest as (...args: unknown[]) => unknown)
    let disposeQuestions: () => void
    try {
      disposeQuestions = ctx.on('user-questions/request', onQuestionRequest as (...args: unknown[]) => unknown)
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

  /** reset：静默结算当前+排队项、清队列与台账；不 end token、不发气泡、不启动下一项。 */
  function reset() {
    const entries: Entry[] = []
    if (state.current !== null) entries.push(state.current)
    for (const entry of state.queue) entries.push(entry)
    state.current = null
    state.queue.length = 0
    state.sentWaits.clear() // 晚到 Sent 命不中台账，直接忽略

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
      if (entry.kind === 'approval') entry.resolve!('cancelled')
      else entry.reject!(questionError('ASK_ABORTED'))
    }
  }

  function isActive(): boolean {
    return state.current !== null || state.queue.length > 0
  }

  return { wire, handleInput, isActive, onSent, pump, reset }
}
